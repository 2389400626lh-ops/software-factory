import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  type Labels,
  noCapabilities,
  type Sandbox,
  SandboxError,
  type SandboxProvider,
  type SandboxRef,
  type SandboxSpec,
} from "@agentrail/sandbox";
import type {
  NativeBackend,
  NativeClaimRequest,
  NativeInspection,
  NativeOptions,
  NativeOS,
  NativePlacement,
  NativePolicy,
  NativeSession,
} from "./driver.ts";
import { duration, makeSandbox } from "./session.ts";

export type NativeReservation = {
  create(spec: SandboxSpec): Promise<Sandbox>;
  /** Release an unused reservation. Once create is called, teardown owns release. */
  release(): Promise<void>;
};

export interface NativeProvider extends SandboxProvider {
  readonly placement: NativePlacement;
  /** Before consuming work. Throws unless the host is able and authorized to claim the request. */
  reserve(request: NativeClaimRequest): Promise<NativeReservation>;
  inspect(): Promise<NativeInspection>;
}

function unavailable(): never {
  throw new SandboxError("unavailable", "Native driver did not verify effective isolation");
}

export function checkInspection(policy: NativePolicy, inspection: NativeInspection) {
  if (
    !isDeepStrictEqual(inspection?.policy, policy) ||
    inspection.gatewayOnlyEgress !== true ||
    (policy.backend === "dedicated_account" && inspection.perUidEgressDenied !== true) ||
    !inspection.versions ||
    !Object.values(inspection.versions).some(
      (version) => typeof version === "string" && version.length > 0,
    )
  )
    unavailable();
  return inspection;
}

function validateSpec(spec: SandboxSpec) {
  duration(spec.ttlMs);
  if (
    spec.ports?.length ||
    spec.volumes?.length ||
    spec.secretBindings?.length ||
    spec.snapshot ||
    spec.resources?.gpu
  ) {
    throw new SandboxError("unsupported", "Native sandbox does not support the requested features");
  }
  for (const quota of Object.values(spec.resources ?? {})) {
    if (typeof quota !== "number" || !Number.isSafeInteger(quota) || quota < 1)
      throw new SandboxError("invalid", "Invalid native sandbox quota");
  }
}

export function nativeProvider(
  os: NativeOS,
  options: NativeOptions,
  config: NativePolicy | undefined,
  isolation: NativeBackend = config?.backend ?? "dedicated_account",
): NativeProvider {
  if (
    (options.arch !== "arm64" && options.arch !== "x64") ||
    !Number.isSafeInteger(options.capacity) ||
    options.capacity < 1
  ) {
    throw new SandboxError("invalid", "Invalid native worker placement");
  }
  const policy = config && Object.freeze(config);
  const placement: NativePlacement = Object.freeze({
    os,
    arch: options.arch,
    isolation,
    capacity: options.capacity,
  });
  const driver = options.driver;
  const allowEnv = [...(options.allowEnv ?? ["CI", "LANG", "LC_ALL", "TERM", "TZ"])];
  const instances = new Map<string, SandboxRef>();
  let reserved = 0;

  async function inspect() {
    if (!policy) throw new SandboxError("unsupported", "Native isolation tier is disabled");
    if (isolation === "wsl2" && (!driver.lockHostAccount || !driver.shutdownWsl)) unavailable();
    return checkInspection(policy, await driver.inspect(policy));
  }

  async function shutdownWsl() {
    if (isolation === "wsl2" && (await driver.shutdownWsl?.(["wsl.exe", "--shutdown"])) !== true) {
      throw new SandboxError("unavailable", "WSL2 utility VM shutdown could not be verified");
    }
  }

  async function reserve(request: NativeClaimRequest): Promise<NativeReservation> {
    const claim = Object.freeze({ ...request });
    if (
      !policy ||
      claim.os !== os ||
      claim.arch !== placement.arch ||
      claim.isolation !== isolation ||
      typeof claim.tenantId !== "string" ||
      !claim.tenantId.trim() ||
      (claim.tenancy !== "trusted-single-tenant" && claim.tenancy !== "hosted-multi-tenant") ||
      (isolation === "dedicated_account" && claim.tenancy !== "trusted-single-tenant")
    )
      throw new SandboxError("unsupported", "Native isolation cannot admit this claim");

    await inspect();
    if (reserved >= placement.capacity)
      throw new SandboxError("limit", "Native sandbox capacity is reserved");
    reserved++;
    let unlock: (() => Promise<void>) | undefined;
    try {
      if (isolation === "wsl2") {
        unlock = await driver.lockHostAccount?.();
        if (!unlock) unavailable();
      }
    } catch {
      reserved--;
      throw new SandboxError("unavailable", "Windows host account is unavailable");
    }

    let state: "unused" | "creating" | "releasing" = "unused";
    let capacityRelease: Promise<void> | undefined;
    function releaseCapacity() {
      capacityRelease ??= (async () => {
        await unlock?.();
        reserved--;
      })().catch((error) => {
        capacityRelease = undefined;
        throw error;
      });
      return capacityRelease;
    }

    try {
      await shutdownWsl();
    } catch (error) {
      await releaseCapacity();
      throw error;
    }

    return {
      async release() {
        if (state === "creating") return;
        state = "releasing";
        await releaseCapacity();
      },
      async create(spec) {
        if (state !== "unused")
          throw new SandboxError("closed", "Native reservation is already consumed");
        state = "creating";
        const id = randomUUID();
        let session: NativeSession | undefined;
        let resetRequired = false;
        try {
          validateSpec(spec);
          const launch = {
            id,
            policy,
            placement,
            claim,
            ttlMs: spec.ttlMs,
            labels: Object.freeze({ ...spec.labels }),
            network: structuredClone(spec.network ?? ({ mode: "deny-all" } as const)),
            ...(spec.image !== undefined && { image: spec.image }),
            ...(spec.devcontainer !== undefined && { devcontainer: spec.devcontainer }),
            ...(spec.resources !== undefined && { resources: { ...spec.resources } }),
          };
          const env = { ...spec.env };
          resetRequired = true;
          session = await driver.start(launch);
          const teardown = async () => {
            await shutdownWsl();
            await releaseCapacity();
            instances.delete(id);
          };
          checkInspection(policy, await session.inspect());
          const ref: SandboxRef = {
            id,
            labels: launch.labels,
            state: "running",
            isolation: isolation === "dedicated_account" ? "direct" : "vm-per-run",
          };
          instances.set(id, ref);
          return makeSandbox({
            id,
            session,
            allowEnv,
            env,
            ttlMs: launch.ttlMs,
            onStop: () => {
              ref.state = "stopped";
            },
            onDestroy: teardown,
          });
        } catch (error) {
          try {
            await session?.destroy();
            if (resetRequired) await shutdownWsl();
            await releaseCapacity();
          } catch {
            throw new SandboxError(
              "unavailable",
              "Native provisioning cleanup failed; capacity remains quarantined",
            );
          }
          throw error;
        }
      },
    };
  }

  return {
    id: `native-${os}-${isolation}`,
    placement,
    capabilities: () => ({ ...noCapabilities, egressControl: true }),
    reserve,
    inspect,
    async create(spec) {
      if (isolation === "wsl2" || isolation === "dedicated_account") {
        throw new SandboxError(
          "unsupported",
          "This native tier requires tenant-scoped reservation",
        );
      }
      const permit = await reserve({
        ...placement,
        tenantId: "unscoped",
        tenancy: "hosted-multi-tenant",
      });
      return permit.create(spec);
    },
    async list(labels: Labels = {}) {
      return [...instances.values()]
        .filter((box) => Object.entries(labels).every(([key, value]) => box.labels[key] === value))
        .map((box) => ({ ...box }));
    },
  };
}
