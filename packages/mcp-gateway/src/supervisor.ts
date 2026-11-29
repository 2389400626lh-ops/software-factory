import { randomBytes } from "node:crypto";
import { isAbsolute } from "node:path";
import { setTimeout } from "node:timers/promises";
import {
  GATEWAY_CONFIG_PATH,
  GATEWAY_SIGNING_KEY_PATH,
  type GatewayDeployment,
  type GatewayResult,
  gatewayCaPath,
  generateGatewayConfig,
  lintGatewayConfig,
} from "./config.ts";

/** ADR-0006 requires the spike's checks on every gateway version bump. */
export const PINNED_GATEWAY_IMAGE =
  "cr.agentgateway.dev/agentgateway:v1.7.0@sha256:60216aafb03d37f94e952ff3d51d2f630a65b10ecaebdc0a864882f92610c45b";

const MAX_RESTARTS = 3;
const RESTART_DELAY_MS = 250;
const DOCKER_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

export type GatewayHostPin = { readonly hostname: string; readonly address: string };

export interface DockerGatewayLaunch {
  readonly image: typeof PINNED_GATEWAY_IMAGE;
  readonly name: string;
  readonly network: string;
  readonly hostPins?: readonly GatewayHostPin[];
  readonly command: readonly ["-f", typeof GATEWAY_CONFIG_PATH];
  readonly publish: {
    readonly host: "127.0.0.1";
    readonly port: number;
    readonly containerPort: number;
  };
  readonly config: {
    readonly contents: string;
    readonly target: typeof GATEWAY_CONFIG_PATH;
    readonly readOnly: true;
  };
  readonly signingKey: {
    readonly source: string;
    readonly target: typeof GATEWAY_SIGNING_KEY_PATH;
    readonly readOnly: true;
  };
  /** Stage each bundle as a read-only mount at its target before starting the container. */
  readonly caBundles?: readonly {
    readonly contents: string;
    readonly target: string;
    readonly readOnly: true;
  }[];
  /** Pass through a private channel. Do not echo this object in diagnostics. */
  readonly env: { readonly SESSION_KEY: string };
  readonly readOnly: true;
  readonly capDrop: readonly ["ALL"];
  readonly securityOpt: readonly ["no-new-privileges:true"];
}

export interface GatewayDockerRunner {
  /**
   * Return the immutable container ID. If startup fails, clean up any partial launch.
   * Throw RetryableGatewayStartError to use the supervisor's restart budget.
   */
  start(launch: DockerGatewayLaunch): Promise<string>;
  /** Resolve when the container exits, for any exit status. Honor cancellation of the wait. */
  wait(id: string, signal: AbortSignal): Promise<void>;
  /** Force-remove by ID and clean up the staged config and environment. Idempotent. */
  remove(id: string): Promise<void>;
}

export class RetryableGatewayStartError extends Error {}

export interface GatewaySupervisorOptions {
  readonly deployment: GatewayDeployment;
  readonly name: string;
  readonly network: string;
  readonly hostPins?: readonly GatewayHostPin[];
  /** Host path to the gateway client's broker signing key, provided by the coordinator. */
  readonly signingKeyFile: string;
  /** Fixed loopback port shared by every supervised launch. */
  readonly hostPort: number;
  /** Defaults to the ADR-0006 pin. Any other reference is rejected. */
  readonly image?: string;
}

type RuntimeCode = "unpinned_image" | "invalid_session_key";

export function lintGatewayRuntime(runtime: {
  readonly image: string;
  readonly env: Readonly<Record<string, unknown>>;
}): GatewayResult<undefined, RuntimeCode> {
  if (runtime.image !== PINNED_GATEWAY_IMAGE) {
    return { ok: false, error: { code: "unpinned_image" } };
  }
  const { SESSION_KEY: key } = runtime.env;
  if (
    Object.keys(runtime.env).length !== 1 ||
    !Object.hasOwn(runtime.env, "SESSION_KEY") ||
    typeof key !== "string" ||
    !/^[a-fA-F0-9]{64}$/.test(key)
  ) {
    return { ok: false, error: { code: "invalid_session_key" } };
  }
  return { ok: true, value: undefined };
}

type SupervisorCode =
  | RuntimeCode
  | "invalid_deployment"
  | "invalid_yaml"
  | "unsafe_config"
  | "invalid_launch"
  | "start_failed"
  | "wait_failed"
  | "remove_failed"
  | "restart_limit";

/** Stay up until cancelled or the restart budget is exhausted. Own each container until removal. */
export async function superviseGateway(
  options: GatewaySupervisorOptions,
  docker: GatewayDockerRunner,
  signal: AbortSignal,
  now = () => performance.now(),
): Promise<GatewayResult<undefined, SupervisorCode>> {
  const image = options.image ?? PINNED_GATEWAY_IMAGE;
  // Keep one session key for this configuration across supervised restarts.
  const env = { SESSION_KEY: randomBytes(32).toString("hex") };
  const runtime = lintGatewayRuntime({ image, env });
  if (!runtime.ok) return runtime;

  const hostPort = options.hostPort;
  if (
    !DOCKER_NAME.test(options.name) ||
    !DOCKER_NAME.test(options.network) ||
    !isAbsolute(options.signingKeyFile) ||
    /[\0\r\n]/.test(options.signingKeyFile) ||
    !Number.isInteger(hostPort) ||
    hostPort < 1 ||
    hostPort > 65535
  ) {
    return { ok: false, error: { code: "invalid_launch" } };
  }
  const generated = generateGatewayConfig(options.deployment);
  if (!generated.ok) return generated;
  const lint = lintGatewayConfig(generated.value, options.deployment);
  if (!lint.ok) return lint;

  const granted = new Set(options.deployment.grants.map(({ server }) => server));
  const caBundles = options.deployment.upstreams.flatMap(({ server, caBundlePem }) =>
    caBundlePem === undefined || !granted.has(server)
      ? []
      : [{ contents: caBundlePem, target: gatewayCaPath(server), readOnly: true as const }],
  );
  const launch: DockerGatewayLaunch = {
    ...(caBundles.length ? { caBundles } : {}),
    image: PINNED_GATEWAY_IMAGE,
    name: options.name,
    network: options.network,
    ...(options.hostPins && { hostPins: options.hostPins }),
    command: ["-f", GATEWAY_CONFIG_PATH],
    publish: { host: "127.0.0.1", port: hostPort, containerPort: options.deployment.port },
    config: { contents: generated.value, target: GATEWAY_CONFIG_PATH, readOnly: true },
    signingKey: {
      source: options.signingKeyFile,
      target: GATEWAY_SIGNING_KEY_PATH,
      readOnly: true,
    },
    env,
    readOnly: true,
    capDrop: ["ALL"],
    securityOpt: ["no-new-privileges:true"],
  };

  for (let restarts = 0; restarts <= MAX_RESTARTS && !signal.aborted; restarts += 1) {
    if (restarts > 0) {
      try {
        await setTimeout(RESTART_DELAY_MS, undefined, { signal });
      } catch {
        // Cancellation during the restart delay leaves no container to remove.
        break;
      }
    }

    let id: string;
    try {
      id = await docker.start(launch);
    } catch (error) {
      if (error instanceof RetryableGatewayStartError) continue;
      return { ok: false, error: { code: "start_failed" } };
    }

    const started = now();
    let waitFailed = false;
    try {
      if (!signal.aborted) await docker.wait(id, signal);
    } catch {
      waitFailed = !signal.aborted;
    }
    if (now() - started >= 60_000) restarts = 0;
    try {
      await docker.remove(id);
    } catch {
      return { ok: false, error: { code: "remove_failed" } };
    }
    if (waitFailed) return { ok: false, error: { code: "wait_failed" } };
  }
  return signal.aborted
    ? { ok: true, value: undefined }
    : { ok: false, error: { code: "restart_limit" } };
}
