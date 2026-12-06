import { SYSTEM } from "../domain.ts";
import { runStream } from "../engine.ts";
import { leaseStreamOf } from "../fanout.ts";
import { agentAttempts, TERMINAL } from "../state.ts";
import { close, finish } from "./close.ts";
import { awhile, type DispatchContext, kick } from "./context.ts";
import { current, live, withdrawalCheck } from "./lease.ts";
import { slotOf } from "./matching.ts";
import { retryRevocations } from "./revocations.ts";

/** The holder core's lease takes while the sweep records an attempt's stall. */
const SWEEPER = "coordinator-sweep";

/**
 * Reclaims attempts whose lease ran out, and revokes the access of every lease that is no
 * longer live. `skip`: leases a worker in this process is still running (it learns of a lost
 * lease from its own renewal). Returns whether it recorded anything.
 */
export async function sweep(
  context: DispatchContext,
  opts: { skip?(leaseId: string): boolean } = {},
): Promise<boolean> {
  const { engine, core, records, ttl, heartbeatMs, mono, granting, reporting } = context;
  const authority = await core.authority();
  if (authority.state !== "coordinator") return false;
  /** The one deadline the sweep's waits share: a heartbeat from its start (M1). */
  const deadline = mono() + heartbeatMs;
  let did = false;
  /** The adapters' work of every close and retry, waited for once, at most until `deadline`. */
  const adapters: Promise<unknown>[] = [];
  for (const runId of await engine.active()) {
    const v = await engine.view(runId);
    if (!v || TERMINAL.has(v.status)) continue;
    // The run's attempt, and each fanout branch's, under its own lease key.
    for (const cur of agentAttempts(v)) {
      if (cur.phase !== "leased" || !cur.lease || opts.skip?.(cur.lease.leaseId)) continue;
      const stream = runStream(runId);
      const leaseStream = leaseStreamOf(runId, cur.stage);
      const claimed = await core.leases.claim(
        leaseStream,
        SWEEPER,
        ttl,
        withdrawalCheck(context, leaseStream),
      );
      if (!claimed.ok) continue;
      const { lease } = claimed;
      const stalled = await engine.handle({
        key: `stall:${cur.lease.leaseId}`,
        stream,
        actor: SYSTEM.scheduler,
        body: { type: "lease_expired", stage: cur.stage, leaseId: cur.lease.leaseId },
      });
      await core.leases.release({
        stream: leaseStream,
        holder: lease.holder,
        epoch: lease.epoch,
        generation: lease.generation,
      });
      if (stalled.ok) did = true;
      const old = await records.get(cur.lease.leaseId);
      if (old && !old.closed) await close(context, old, "expired", { into: adapters });
    }
  }
  // Within one heartbeat of a lease's expiry, and at startup before the data plane opens. A
  // live lease is checked against the run too (H7): one whose attempt is no longer the run's (a
  // cancel) loses its access now, even if its worker has stopped renewing.
  for (const rec of await records.open()) {
    if (
      opts.skip?.(rec.leaseId) ||
      granting.has(slotOf(rec.runId, rec.stage)) ||
      reporting.has(rec.leaseId)
    )
      continue;
    if (!(await live(context, rec.fence)).live) {
      await close(context, rec, "expired", { into: adapters });
      continue;
    }
    if (current(await engine.view(rec.runId), rec)) continue;
    await close(context, rec, "canceled", { live: true, release: true, into: adapters });
  }
  adapters.push(...(await retryRevocations(context, finish)));
  await awhile(context, Promise.all(adapters), deadline);
  if (did) kick(context);
  return did;
}
