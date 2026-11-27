import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { isIP, isIPv4 } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  type GatewayDockerRunner,
  type GatewayHostPin,
  RetryableGatewayStartError,
} from "../../mcp-gateway/src/index.ts";
import { allowedOutboundUrl } from "../../net/src/outbound.ts";
import { emptyProxyEnvironment } from "../../sandbox/src/gateway.ts";

const exec = promisify(execFile);

export type McpGatewayRuntime = {
  name: string;
  network: string;
  /** Address the gateway container uses to reach the broker. */
  brokerHost: string;
  /** Host interface the broker is actually listening on. Defaults to loopback. */
  brokerBindHost?: string;
  docker: GatewayDockerRunner;
  close?(): Promise<void>;
};

async function docker(args: string[], options: { signal?: AbortSignal; sessionKey?: string } = {}) {
  const { signal, sessionKey } = options;
  try {
    const { stdout } = await exec("docker", args, {
      ...(signal ? { signal } : { timeout: 30_000 }),
      ...(sessionKey === undefined ? {} : { env: { ...process.env, SESSION_KEY: sessionKey } }),
    });
    return stdout.trim();
  } catch {
    throw new Error("MCP Docker command failed");
  }
}

/** What the gateway's container and network are named after (tests pass their own, P2-35). */
export const MCP_GATEWAY_PREFIX = "agentrail-mcp";

const COORDINATOR_LABEL = "agentrail.coordinator";
const STATE_LABEL = "agentrail.mcp-state";

export type GatewayLookup = (hostname: string) => Promise<readonly { address: string }[]>;

/** Keep the URL's hostname for TLS and make Docker's hosts file pin it to a verified peer. */
export async function pinGatewayHosts(
  endpoints: readonly string[],
  resolve: GatewayLookup = (hostname) => lookup(hostname, { all: true }),
): Promise<GatewayHostPin[]> {
  const hosts = new Set(endpoints.map((endpoint) => new URL(endpoint).hostname));
  const pins = await Promise.all(
    [...hosts].map(async (hostname) => {
      if (isIP(hostname) || hostname.startsWith("[")) return undefined;
      let answers: Awaited<ReturnType<GatewayLookup>>;
      try {
        answers = await resolve(hostname);
      } catch {
        // Defer the retry until all returned answers have passed the safety checks.
        return null;
      }
      const first = answers[0];
      if (
        !first ||
        answers.some(({ address }) => {
          const family = isIP(address);
          if (!family || address.includes("%")) return true;
          const literal = family === 6 ? `[${address}]` : address;
          return !allowedOutboundUrl(new URL(`https://${literal}`));
        })
      )
        throw new Error("MCP upstream DNS refused");
      return { hostname, address: first.address };
    }),
  );
  if (pins.includes(null)) throw new RetryableGatewayStartError("MCP upstream DNS lookup failed");
  return pins.filter((pin) => pin !== undefined && pin !== null);
}

/** The broker is reachable only via a host interface on the gateway's path. */
export async function openMcpDockerRuntime(
  directory: string,
  prefix: string = MCP_GATEWAY_PREFIX,
  owner?: { coordinatorId: string; stateId: string },
): Promise<McpGatewayRuntime> {
  if (!/^[a-z0-9][a-z0-9_.-]{0,40}$/.test(prefix)) throw new Error("Invalid MCP gateway prefix");
  const labels = owner
    ? [`${COORDINATOR_LABEL}=${owner.coordinatorId}`, `${STATE_LABEL}=${owner.stateId}`]
    : [];
  if (owner) {
    // State-directory scope also isolates independent stores whose coordinators share a name.
    const filter = `--filter=label=${STATE_LABEL}=${owner.stateId}`;
    const containers = await docker(["ps", "--all", "--quiet", filter]);
    if (containers) await docker(["rm", "--force", ...containers.split(/\s+/)]);
    const networks = await docker(["network", "ls", "--quiet", filter]);
    if (networks) await docker(["network", "rm", ...networks.split(/\s+/)]);
  }
  const labelArgs = labels.map((label) => `--label=${label}`);
  const name = `${prefix}-${randomUUID()}`;
  const network = `${name}-net`;
  const networkId = await docker([
    "network",
    "create",
    "--driver",
    "bridge",
    ...labelArgs,
    network,
  ]);
  const close = async () => {
    await docker(["network", "rm", networkId]);
  };

  try {
    const desktop = process.platform === "darwin";
    // Docker Desktop maps host.docker.internal to the host's loopback. Linux
    // uses the address of the dedicated bridge, without publishing the broker.
    const brokerBindHost = desktop
      ? "127.0.0.1"
      : await docker([
          "network",
          "inspect",
          "--format",
          "{{(index .IPAM.Config 0).Gateway}}",
          networkId,
        ]);
    if (!isIPv4(brokerBindHost)) throw new Error("MCP Docker network has no IPv4 gateway");
    const stages = new Map<string, string>();
    return {
      name,
      network,
      brokerHost: desktop ? "host.docker.internal" : brokerBindHost,
      brokerBindHost,
      close,
      docker: {
        async start(launch) {
          const stage = await mkdtemp(join(directory, "gateway-"));
          let id: string | undefined;
          try {
            const config = join(stage, "config.yaml");
            await writeFile(config, launch.config.contents, { mode: 0o600, flag: "wx" });
            const { host, port, containerPort } = launch.publish;
            id = await docker(
              [
                "create",
                "--pull=never",
                "--name",
                launch.name,
                ...labelArgs,
                ...(launch.hostPins ?? []).map(
                  ({ hostname, address }) => `--add-host=${hostname}:${address}`,
                ),
                "--network",
                launch.network,
                "--publish",
                `${host}:${port}:${containerPort}`,
                "--user",
                `${process.getuid?.() ?? 65532}:${process.getgid?.() ?? 65532}`,
                "--read-only",
                "--cap-drop=ALL",
                "--security-opt=no-new-privileges:true",
                "--ulimit",
                "core=0",
                ...emptyProxyEnvironment,
                "--env",
                "SESSION_KEY",
                "--mount",
                `type=bind,src=${config},dst=${launch.config.target},readonly`,
                "--mount",
                `type=bind,src=${launch.signingKey.source},dst=${launch.signingKey.target},readonly`,
                launch.image,
                ...launch.command,
              ],
              { sessionKey: launch.env.SESSION_KEY },
            );
            await docker(["start", id]);
            stages.set(id, stage);
            return id;
          } catch (error) {
            if (id) await docker(["rm", "--force", id]).catch(() => undefined);
            await rm(stage, { recursive: true, force: true });
            throw error;
          }
        },
        async wait(id, signal) {
          await docker(["wait", id], { signal });
        },
        async remove(id) {
          const stage = stages.get(id);
          if (!stage) return;
          await docker(["rm", "--force", id]);
          await rm(stage, { recursive: true, force: true });
          stages.delete(id);
        },
      },
    };
  } catch (error) {
    await close().catch(() => undefined);
    throw error;
  }
}
