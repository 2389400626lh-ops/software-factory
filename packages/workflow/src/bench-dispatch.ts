import type { BenchPlacement } from "@agentrail/gates";
import type { CompiledWorkflow } from "./compile.ts";
import type { ArtifactPassRequest, GatePassRequest, GatePassRunner } from "./contract.ts";
import { passRunner } from "./fanout.ts";

export async function dispatchGatePass(
  config: CompiledWorkflow,
  gates: GatePassRunner,
  placement: BenchPlacement | undefined,
  request: GatePassRequest | ArtifactPassRequest,
  signal: AbortSignal,
): ReturnType<GatePassRunner["run"]> {
  const run = (req: GatePassRequest | ArtifactPassRequest, signal: AbortSignal) => {
    if (req.change) return gates.run(req, signal);
    return (
      gates.runArtifact?.(req, signal) ?? {
        ok: false as const,
        error: { code: "unsupported_gate_subject", message: "No gate runner for this artifact." },
      }
    );
  };
  if (passRunner(config, request.stage) !== "bench") return run(request, signal);
  const spec = config.runners.bench;
  const unavailable = (message: string) => ({
    ok: false as const,
    error: { code: "bench_unavailable", message },
  });
  if (
    !placement ||
    !spec?.exclusive ||
    !spec.pool ||
    spec.cpu_pinning !== true ||
    !spec.cpu_governor ||
    !spec.lifetime?.idle_timeout
  )
    return unavailable(
      "Bench verification requires a pinned exclusive pool, CPU controls and an idle timeout.",
    );
  const claim = await placement.acquire(
    {
      runner: "bench",
      runId: request.runId,
      passId: request.passId,
      pool: spec.pool,
      cpuPinning: true,
      cpuGovernor: spec.cpu_governor,
      idleTimeout: spec.lifetime.idle_timeout,
    },
    signal,
  );
  if (!claim.ok) return unavailable(claim.reason);
  const lease = claim.lease;
  try {
    if (
      lease.passId !== request.passId ||
      lease.pool !== spec.pool ||
      lease.exclusive !== true ||
      lease.runner !== "bench" ||
      !(Date.parse(lease.expiresAt) > Date.now())
    )
      return unavailable("Invalid or expired bench lease.");
    const expiry = Date.parse(lease.expiresAt);
    const deadline = AbortSignal.timeout(Math.min(2147483647, Math.max(0, expiry - Date.now())));
    const result = await run(
      { ...request, benchLease: lease },
      AbortSignal.any([signal, deadline]),
    );
    return Date.now() >= expiry ? unavailable("Bench lease expired during the pass.") : result;
  } finally {
    await lease.release();
  }
}
