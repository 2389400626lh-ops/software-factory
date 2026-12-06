import type { NodeId } from "@agentrail/contracts";
import type { Fence } from "@agentrail/core";
import type { LeaseId, LeaseRenewal, Result, WorkerRefusal } from "../contract.ts";
import { extendAccess } from "./access.ts";
import { close } from "./close.ts";
import type { DispatchContext } from "./context.ts";
import { current, forgetReply, own, renewCapped, takeUp } from "./lease.ts";
import { notTheRuns, ok, refuse, stale } from "./refusals.ts";
import { pathsUntil } from "./reservations.ts";
import { guidanceFor } from "./sessions.ts";

export async function renew(
  context: DispatchContext,
  worker: NodeId,
  fence: Fence,
): Promise<Result<LeaseRenewal, WorkerRefusal>> {
  const { engine, records, ttl, heartbeatMs, reporting } = context;
  const owned = await own(context, worker, fence);
  if (!owned.ok) return owned;
  const rec = owned.value;
  // A closed lease's access is gone or going, and one being handed back is no longer the
  // worker's: neither is renewed (a cancel or a replayed claim's hand-back in progress).
  if (rec?.closed || rec?.handingBack) return stale(context, rec, "The lease has ended.");
  if (!rec) {
    // A lease this dispatcher never granted (one from before Phase 2): renewed, nothing more.
    const renewed = await renewCapped(context, fence, Infinity);
    if (!renewed.ok) {
      if (renewed.error === "not-authority")
        return refuse("not_coordinator", "This node no longer renews leases.");
      return stale(context, rec, "The lease has ended.");
    }
    return ok({
      leaseId: `${fence.stream}:g${fence.generation}e${fence.epoch}` as LeaseId,
      expiresAt: renewed.lease.expires,
      ttlMs: ttl,
    });
  }
  // Its paths first (P2-F77, M2): the lease gets no time past the deadline its reservation
  // is confirmed for, so a context service that can't be reached lets the lease run out with
  // the reservation, never past it.
  const held = await pathsUntil(context, rec);
  // The renewal and the `renewed` marker in one transaction (P2-20 blocker 1), never past
  // the attempt's hard cap.
  const renewed = await takeUp(context, rec, held);
  if (!renewed.ok) {
    if (renewed.error === "not-authority")
      return refuse("not_coordinator", "This node no longer renews leases.");
    // Its reservation lapsed, with nothing confirming it since: the paths may be another
    // holder's by now, so the lease is over where an expired one is, whatever core's lease has
    // left. Core's lease is given up with the record's close; the sweep records the stall
    // (`lease.expired`), and the attempt is offered again, to take its paths afresh.
    if (renewed.error === "lapsed") {
      // A report being recorded holds the lease for its own checks, as it does from the
      // sweep: the attempt's work is over, and the report's close frees the paths.
      if (reporting.has(rec.leaseId))
        return refuse(
          "unavailable",
          "The lease's paths aren't confirmed, and its report is being recorded.",
          { retryAfterMs: heartbeatMs },
        );
      if ((await close(context, rec, "expired", { release: true })) === "not-authority")
        return refuse("not_coordinator", "This node no longer renews leases.");
      return stale(
        context,
        (await records.get(rec.leaseId)) ?? rec,
        "The lease ended with its path reservation, which nothing confirmed in time.",
      );
    }
    // Closed or being handed back meanwhile: whoever is doing it owns the cleanup.
    if (renewed.error === "refused")
      return stale(context, (await records.get(rec.leaseId)) ?? rec, "The lease has ended.");
    await close(context, rec, "expired");
    return stale(context, rec, "The lease has ended.");
  }
  if (!rec.renewed) forgetReply(context, rec);
  // The attempt isn't the run's any more (a cancel, a timeout): stop it, and its access goes.
  const v = await engine.view(rec.runId);
  if (!current(v, rec)) {
    await close(context, rec, "canceled", { live: true, release: true });
    return notTheRuns();
  }
  // Core's expiry, which its limit holds within the deadline the paths are confirmed for
  // (P2-F81): no grant is moved past them.
  const hold = v?.control;
  const suspended =
    hold?.leaseId === rec.leaseId &&
    (hold.state === "held" ||
      hold.state === "closing" ||
      (hold.state === "closed" &&
        (!hold.restored ||
          hold.disposition !== "resume" ||
          hold.reason === "failed" ||
          hold.reason === "lease_lost")));
  if (suspended) {
    if (rec.git)
      await context.access.git?.proxy.extend?.(
        rec.git.sessionId,
        Math.min(rec.cap, renewed.lease.expires + ttl),
      );
  } else await extendAccess(context, rec, renewed.lease.expires);
  const guidance = suspended ? [] : await guidanceFor(context, v, rec);
  const renewal: LeaseRenewal = {
    leaseId: rec.leaseId,
    // The lease's deadline: its reservation's when that is sooner (P2-F77, M2).
    expiresAt: renewed.expires,
    // The time this renewal gave: the TTL, or less near the hard cap or the deadline its paths
    // are confirmed for, so the worker's own deadline never passes either.
    ttlMs: renewed.granted,
    // What people sent this attempt and no report has said delivered (ADR-0020 §5).
    ...(guidance.length > 0 ? { guidance } : {}),
  };
  return ok(renewal);
}
