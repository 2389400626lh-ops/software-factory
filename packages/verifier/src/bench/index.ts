import { createPublicKey, type KeyObject } from "node:crypto";
import { type BenchEnvironment, validateRef } from "@agentrail/contracts";
import {
  type BenchLease,
  type BenchPlacement,
  type Change,
  canonicalJson,
  parseDuration,
  type VerifierProvider,
  type VerifierWorkspace,
} from "@agentrail/gates";
import { type BenchInputs, benchManifest, signManifest, verifyBenchProof } from "./proof.ts";

export { type BenchInputs, verifyBenchProof } from "./proof.ts";

type PhysicalClaim = {
  /** An external placement authority can supply the active reservation identity. */
  reservation?: Pick<BenchLease, "leaseId" | "passId" | "hostId" | "expiresAt">;
  release(): Promise<void>;
};

export interface BenchHost {
  readonly pool: string;
  readonly hostId: string;
  readonly cores: readonly number[];
  claim(request: Request): Promise<PhysicalClaim | undefined>;
  observe(): Promise<BenchEnvironment>;
}

export interface BenchRunnerOptions {
  host: BenchHost;
  ttlMs: number;
  pollMs?: number;
  now?: () => number;
  keyId: string;
  signingKey: KeyObject;
  /** The trusted launcher stages this change in the leased host's pinned cgroup.
   * Inputs come from approved state. measurement() consumes the launcher's fresh
   * observations for the command just completed (undefined for setup commands). */
  open(
    change: Change,
    lease: BenchLease,
    signal: AbortSignal,
  ): Promise<{
    workspace: VerifierWorkspace;
    inputs: BenchInputs;
    measurement(): Promise<BenchInputs | undefined>;
  }>;
}

type Request = Parameters<BenchPlacement["acquire"]>[0];

export interface BenchRunner {
  placement: BenchPlacement;
  provider: VerifierProvider;
  verify(proof: unknown, lease: BenchLease, inputs: BenchInputs): boolean;
}

function boundedTimer(ms: number) {
  return Number.isSafeInteger(ms) && ms > 0 && ms <= 2_147_483_647;
}

function benchWorkspace(
  options: BenchRunnerOptions,
  context: Awaited<ReturnType<BenchRunnerOptions["open"]>>,
  active: AbortSignal,
  lease: BenchLease,
  environment: BenchEnvironment,
  use: <T>(work: () => Promise<T>, monitor?: boolean) => Promise<T>,
): VerifierWorkspace {
  const writeFile = context.workspace.writeFile?.bind(context.workspace);
  const result: VerifierWorkspace = {
    async exec(rev, command, commandSignal) {
      delete result.benchProof;
      const { outcome, proof } = await use(async () => {
        const combined = commandSignal ? AbortSignal.any([active, commandSignal]) : active;
        combined.throwIfAborted();
        const outcome = await context.workspace.exec(rev, command, combined);
        combined.throwIfAborted();
        const observed = await context.measurement();
        if (observed && outcome.reason === "exit" && outcome.code === 0) {
          if (canonicalJson(observed) !== canonicalJson(context.inputs))
            throw new Error("Bench measurement bindings changed");
          return {
            outcome,
            proof: signManifest(
              benchManifest(lease, environment, observed),
              options.keyId,
              options.signingKey,
            ),
          };
        }
        return { outcome };
      }, true);
      if (proof) result.benchProof = proof;
      if (outcome.reason !== "exit" || outcome.code !== 0) await lease.release();
      return outcome;
    },
    readFile: (rev, path) => use(() => context.workspace.readFile(rev, path)),
    ...(writeFile
      ? {
          writeFile: (rev, path, data) => use(() => writeFile(rev, path, data)),
        }
      : {}),
    dispose: lease.release,
  };
  return result;
}

async function reserve(
  options: BenchRunnerOptions,
  request: Request,
  signal: AbortSignal,
  physical: PhysicalClaim,
  idleMs: number,
  cores: number[],
  freed: () => void,
) {
  const { host } = options;
  const now = options.now ?? Date.now;
  const pollMs = options.pollMs ?? 100;
  const controller = new AbortController();
  const life = AbortSignal.any([signal, controller.signal]);
  const reservation = physical.reservation;
  const expires = Math.min(
    now() + options.ttlMs,
    reservation ? Date.parse(reservation.expiresAt) : Infinity,
  );
  let idleUntil = now() + idleMs;
  let timer: ReturnType<typeof setTimeout>;
  let closing: Promise<void> | undefined;
  let pending: Promise<unknown> | undefined;
  let workspace: VerifierWorkspace | undefined;
  let environment: BenchEnvironment;
  function release() {
    if (!closing) {
      closing = Promise.resolve().then(async () => {
        await pending?.catch(() => {});
        await workspace?.dispose();
        await physical.release();
        freed();
      });
      life.removeEventListener("abort", stop);
      controller.abort();
      clearTimeout(timer);
    }
    return closing;
  }
  // Failed cleanup quarantines the host. An explicit release observes its error.
  function stop() {
    void release().catch(() => {});
  }
  function arm(deadline: number) {
    clearTimeout(timer);
    timer = setTimeout(stop, Math.max(0, deadline - now()));
  }
  function checkTime(deadline: number) {
    life.throwIfAborted();
    if (!(now() < deadline)) throw new Error("Bench lease expired");
  }
  async function checkEnvironment() {
    const snapshot = structuredClone(await host.observe());
    if (
      !validateRef("domain.schema.json#/$defs/BenchEnvironment", snapshot).ok ||
      snapshot.governor !== request.cpuGovernor ||
      canonicalJson(snapshot.cores.sort((a, b) => a - b)) !== canonicalJson(cores) ||
      (environment && canonicalJson(snapshot) !== canonicalJson(environment))
    )
      throw new Error("Bench environment drift or unavailable controls");
    return snapshot;
  }
  // Fence reuse until any in-flight launcher, probe and command have all settled.
  async function use<T>(work: () => Promise<T>, monitor = false): Promise<T> {
    if (pending) throw new Error("Bench host busy");
    const operation = Promise.resolve().then(async () => {
      checkTime(Math.min(idleUntil, expires));
      arm(expires);
      await checkEnvironment();
      checkTime(expires);
      let probing: Promise<void> | undefined;
      let probeFailure: unknown;
      const observer = monitor
        ? setInterval(() => {
            if (probing || life.aborted) return;
            probing = checkEnvironment()
              .then(() => {})
              .catch((error) => {
                probeFailure = error;
                stop();
              })
              .finally(() => {
                probing = undefined;
              });
          }, pollMs)
        : undefined;
      let result: T;
      try {
        result = await work();
        await checkEnvironment();
      } catch (error) {
        throw probeFailure ?? error;
      } finally {
        clearInterval(observer);
        await probing;
      }
      if (probeFailure) throw probeFailure;
      checkTime(expires);
      return result;
    });
    pending = operation;
    try {
      const result = await operation;
      idleUntil = now() + idleMs;
      arm(Math.min(idleUntil, expires));
      return result;
    } catch (error) {
      await release();
      throw error;
    } finally {
      pending = undefined;
    }
  }
  life.addEventListener("abort", stop, { once: true });
  try {
    if (
      reservation &&
      (!reservation.leaseId ||
        reservation.passId !== request.passId ||
        reservation.hostId !== host.hostId ||
        !Number.isFinite(expires))
    )
      throw Error("Invalid external bench reservation");
    arm(Math.min(idleUntil, expires));
    const initial = checkEnvironment();
    pending = initial;
    environment = await initial;
    pending = undefined;
    checkTime(Math.min(idleUntil, expires));
    const lease: BenchLease = Object.freeze({
      runner: "bench",
      exclusive: true,
      pool: host.pool,
      hostId: host.hostId,
      leaseId: reservation?.leaseId ?? crypto.randomUUID(),
      passId: request.passId,
      expiresAt: new Date(expires).toISOString(),
      release,
    });
    let opened = false;
    const open: VerifierProvider = async (change, pass) => {
      if (opened) throw new Error("Bench lease already in use");
      opened = true;
      const active = AbortSignal.any([life, pass.signal]);
      active.addEventListener("abort", stop, { once: true });
      const context = await use(async () => {
        active.throwIfAborted();
        const mounted = await options.open(change, lease, active);
        workspace = mounted.workspace;
        active.throwIfAborted();
        return { ...mounted, inputs: structuredClone(mounted.inputs) };
      });
      return benchWorkspace(options, context, active, lease, environment, use);
    };
    return {
      lease,
      open,
      environment,
      live: () => !life.aborted && now() < (pending ? expires : Math.min(idleUntil, expires)),
    };
  } catch {
    await release();
    return undefined;
  }
}

export function createBenchRunner(options: BenchRunnerOptions): BenchRunner {
  const { host, ttlMs } = options;
  const pollMs = options.pollMs ?? 100;
  const now = options.now ?? Date.now;
  if (!boundedTimer(ttlMs) || !boundedTimer(pollMs)) throw new Error("Invalid bench timer");
  const cores = [...host.cores].sort((a, b) => a - b);
  let claimed = false;
  if (
    options.signingKey.type !== "private" ||
    options.signingKey.asymmetricKeyType !== "ed25519" ||
    !options.keyId
  )
    throw new Error("Invalid bench signing key");
  const keys = new Map([[options.keyId, createPublicKey(options.signingKey)]]);
  let current: Awaited<ReturnType<typeof reserve>>;

  const matches = (active: BenchLease, offered?: BenchLease) =>
    active.leaseId === offered?.leaseId &&
    active.passId === offered.passId &&
    active.hostId === offered.hostId;

  const placement: BenchPlacement = {
    async acquire(request, signal) {
      const idleMs = parseDuration(request.idleTimeout);
      if (
        request.runner !== "bench" ||
        request.cpuPinning !== true ||
        host.pool !== request.pool ||
        !idleMs ||
        !boundedTimer(idleMs) ||
        !request.runId ||
        !request.passId
      )
        return { ok: false, reason: "unsupported" };
      if (claimed || signal.aborted) return { ok: false, reason: "unavailable" };
      claimed = true;
      let lock: Awaited<ReturnType<BenchHost["claim"]>>;
      try {
        lock = await host.claim(request);
      } catch {
        claimed = false;
        return { ok: false, reason: "unavailable" };
      }
      if (!lock) {
        claimed = false;
        return { ok: false, reason: "unavailable" };
      }
      const session = await reserve(options, { ...request }, signal, lock, idleMs, cores, () => {
        current = undefined;
        claimed = false;
      });
      if (!session) return { ok: false, reason: "unavailable" };
      current = session;
      return { ok: true, lease: session.lease };
    },
  };
  return {
    placement,
    verify(proof, lease, inputs) {
      return (
        !!current &&
        matches(current.lease, lease) &&
        current.live() &&
        verifyBenchProof(proof, {
          environment: current.environment,
          lease: current.lease,
          inputs,
          keys,
          now: now(),
        })
      );
    },
    async provider(change, pass) {
      if (
        pass.runner !== "bench" ||
        !current ||
        !matches(current.lease, pass.benchLease) ||
        !current.live()
      )
        throw new Error("No matching exclusive bench lease");
      return current.open(change, pass);
    },
  };
}
