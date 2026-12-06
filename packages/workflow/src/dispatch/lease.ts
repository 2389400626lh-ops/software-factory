import type { NodeId, Sha256, StageInstance } from "@agentrail/contracts";
import type { Command, Fence, Json } from "@agentrail/core";
import type { StoreTransaction } from "@agentrail/store";
import type { LeaseId, Result, WorkerRefusal } from "../contract.ts";
import {
  type AccessRecord,
  accessIn,
  leaseState,
  sameFence,
  updateIn,
} from "../dispatch-records.ts";
import { runIdOfStream, runStream } from "../engine.ts";
import { isBranchLease, runStreamOfLease } from "../fanout.ts";
import { iterationPath } from "../loop.ts";
import { agentAttempt, type RunView, sameStageInstance } from "../state.ts";
import type { DispatchContext } from "./context.ts";
import { ok, refuse } from "./refusals.ts";

/** What core's lease renewal and confirmation check in their transaction (`LeaseCheck` in core). */
type LeaseCheck = (tx: StoreTransaction) => Promise<string | undefined>;

/**
 * `<runId>:<stage id>:<attempt>:g<generation>e<epoch>`. A fanout branch's names its branch in the
 * stage part (`<fanout id>.b<n>`), since each branch's lease counts its own epochs.
 */
export const leaseIdOf = (runId: string, stage: StageInstance, fence: Fence): LeaseId =>
  `${runId}:${stage.branch === undefined ? iterationPath(stage) : `${iterationPath(stage)}.${stage.branch}`}:${stage.attempt}:g${fence.generation}e${fence.epoch}`;

const same = sameStageInstance;

/**
 * The bounds core's lease takes, each an absolute time applied in the transaction that renews
 * or confirms the fence, on the clock that transaction reads, and kept in the lease's row:
 *
 * - the hard cap (P2-F38), a deadline. None while a claim's request is still being prepared
 *   (`Infinity`: the cap isn't known yet).
 * - `paths` (P2-F81): the deadline the lease's path reservation is confirmed for, the lease's
 *   limit. Undefined for a lease that holds no paths, and for a caller that has nothing newer
 *   to say: core keeps the latest limit it was given, and holds every renewal to it.
 */
const within = (cap: number, paths?: number) => {
  const until = Number.isFinite(cap) ? { until: cap } : undefined;
  if (paths === undefined) return until;
  // A deadline that isn't a time core can take counts as passed.
  const limit = Number.isSafeInteger(Math.floor(paths)) ? Math.max(0, Math.floor(paths)) : 0;
  return { ...until, limit };
};

export function withdrawalCheck(
  context: DispatchContext,
  stream: string,
  check?: LeaseCheck,
): LeaseCheck | undefined {
  const withdrawal = context.engine.options.modelWithdrawal;
  if (!withdrawal) return check;
  const id = runIdOfStream(runStreamOfLease(stream));
  return async (tx) =>
    id && (await withdrawal.authority.allows(tx, id)) ? check?.(tx) : "model_withdrawn";
}

/**
 * Renews a lease by the TTL, never past its hard cap (ADR-0018, P2-F38) or the deadline its
 * paths are confirmed for (`paths`, P2-F81): core cuts the expiry to each in the renewal's own
 * transaction, so a renewal that waited for the store can't move the lease past either, and at
 * one the lease is over (`stale-fence`). `check` runs in that transaction.
 */
export const renewCapped = (
  context: DispatchContext,
  fence: Fence,
  cap: number,
  check?: LeaseCheck,
  paths?: number,
) =>
  context.core.leases.renew(
    fence,
    context.ttl,
    withdrawalCheck(context, fence.stream, check),
    within(cap, paths),
  );

/** Reads a lease without renewing it, its bounds applied as `renewCapped` applies them. */
export const confirmCapped = (
  context: DispatchContext,
  fence: Fence,
  cap: number,
  check?: LeaseCheck,
  paths?: number,
) =>
  context.core.leases.confirm(
    fence,
    withdrawalCheck(context, fence.stream, check),
    within(cap, paths),
  );

/**
 * Keeps the deadline a lease's paths are confirmed for in its record (`reservationUntil`),
 * inside the transaction that names it to core as the lease's limit: later only, as core keeps
 * it.
 */
export const keptUntil =
  (leaseId: string, paths: number): LeaseCheck =>
  async (tx) => {
    const r = await accessIn(tx, leaseId);
    if (r && (r.reservationUntil ?? -1) < paths)
      await updateIn(tx, leaseId, (x) => ({ ...x, reservationUntil: paths }));
    return undefined;
  };

/** A lease that ended or was renewed needs its assignment reply no more. */
export const forgetReply = (context: DispatchContext, record: AccessRecord) => {
  const { replies } = context;
  replies.delete(JSON.stringify([record.worker, record.claimId]));
};

/**
 * Whether `fence` is the stream's current lease, without renewing it: core's lease row, read
 * as core's `permits` reads it (`packages/core/src/leases.ts`).
 */
export function live(
  context: DispatchContext,
  fence: Fence,
): Promise<{ live: boolean; expires: number }> {
  const { store, clock } = context;
  return store.transaction((tx) => leaseState(tx, fence, clock()));
}

/**
 * Records an attempt's outcome under its lease, admitted in the transaction that records it.
 * The run's own lease admits it in core. A fanout branch's lease has its own key (P2-37), which
 * core takes for the run's stream through the run domain's `fencedBy` (P2-R3d H3): the branch
 * lease's exact fence and its current expiry, read in that transaction, and the run's branch
 * still naming the lease there. A report that no longer holds its lease gets no receipt, so its
 * pending head is dropped, never accepted.
 */
export async function recordOutcome(
  context: DispatchContext,
  command: Command<Json>,
  fence: Fence,
  request?: { digest: Sha256 },
) {
  const { engine } = context;
  if (!isBranchLease(fence.stream)) return engine.handle(command, fence, request);
  return engine.handleBranch(command, fence, request);
}

/** Whether the run still holds the lease's attempt under that lease (a branch's included). */
export function current(v: RunView | null, record: AccessRecord) {
  const cur = agentAttempt(v, record.stage);
  return !!cur && same(cur.stage, record.stage) && cur.lease?.leaseId === record.leaseId;
}

/**
 * Renews a lease this dispatcher granted, for its worker, which takes its assignment up: the
 * `renewed` marker is written in the transaction that renews core's lease (P2-20 blocker 1), so
 * a replayed claim's cleanup, which checks the marker in a transaction of its own, sees either
 * the renewal or none of it. A lease closed or being handed back is refused (`refused`), and
 * left to whoever is closing it. Never past the attempt's hard cap (`renewCapped`).
 *
 * `pathsUntil`: the deadline the lease's path reservation is confirmed for (P2-F77, M2). It is
 * named to core as the lease's limit (P2-F81): an absolute time, applied in the renewal's own
 * transaction on the clock that transaction reads, and kept in core's row, so the lease gets
 * the TTL or the time to that deadline, whichever is less, however late the store runs the
 * renewal; and the deadline is kept in the lease's record in the same transaction. A lease is
 * never moved past paths nothing confirmed it holds. `lapsed`: that deadline has passed, and
 * nothing is renewed; a renewal the store runs after it finds the lease over (`stale-fence`).
 *
 * `expires`: the deadline the worker is given, core's own, which is within its reservation's.
 * `granted`: the time to it, the TTL or less (near the cap, or with a reservation confirmed
 * for less), which the renewal's answer names so the worker's own deadline stays within it.
 */
export async function takeUp(context: DispatchContext, rec: AccessRecord, pathsUntil?: number) {
  const { clock, ttl } = context;
  if (pathsUntil !== undefined && pathsUntil <= clock())
    return { ok: false, error: "lapsed" } as const;
  const renewed = await renewCapped(
    context,
    rec.fence,
    rec.cap,
    async (tx) => {
      const r = await accessIn(tx, rec.leaseId);
      if (!r) return undefined;
      if (r.closed || r.handingBack) return "ended";
      // Later only, as core keeps the limit: a slower caller's older deadline moves nothing.
      const kept = pathsUntil === undefined || (r.reservationUntil ?? -1) >= pathsUntil;
      if (!r.renewed || !kept)
        await updateIn(tx, rec.leaseId, (x) => ({
          ...x,
          renewed: true,
          ...(kept ? {} : { reservationUntil: pathsUntil }),
        }));
      return undefined;
    },
    pathsUntil,
  );
  if (!renewed.ok) return renewed;
  const expires = renewed.lease.expires;
  const granted = Math.max(0, Math.min(ttl, expires - clock()));
  return { ...renewed, expires, granted };
}

/**
 * A replayed claim's cleanup, made conditional on the assignment still being unclaimed (P2-20
 * blocker 1): in one transaction under writer authority and the fence, the lease's record is
 * checked open and never renewed (`takeUp` writes that marker with its renewal), and marked
 * `handingBack`, which refuses every renewal and report from then on. `ours`: the cleanup may go
 * on; `taken`: a heartbeat or a report took the assignment up first, and nothing is touched;
 * `closed`: someone else is closing it; `stale`: the fence is gone; `not-authority`: this node
 * may not write the store.
 */
export async function takeBack(
  context: DispatchContext,
  record: AccessRecord,
): Promise<"ours" | "taken" | "closed" | "stale" | "not-authority"> {
  const { clock } = context;
  const r = await confirmCapped(context, record.fence, record.cap, async (tx) => {
    const x = await accessIn(tx, record.leaseId);
    if (!x || x.closed) return "closed";
    if (x.renewed) return "taken";
    if (!x.handingBack)
      await updateIn(tx, record.leaseId, (y) => ({ ...y, handingBack: { at: clock() } }));
    return undefined;
  });
  if (r.ok) return "ours";
  if (r.error === "refused") return r.reason === "taken" ? "taken" : "closed";
  return r.error === "not-authority" ? "not-authority" : "stale";
}

/** The run's view as core's projection row holds it, inside the caller's transaction. */
export async function runIn(tx: StoreTransaction, runId: string): Promise<RunView | null> {
  // The row `engine.view` reads: core keys a per-stream projection `[name, stream]`, and this
  // domain's `run` projection is per run stream (`runDomain`).
  const raw = await tx.get("projection", JSON.stringify(["run", runStream(runId)]));
  return raw === undefined ? null : (JSON.parse(raw) as RunView | null);
}

/**
 * The lease `fence` names, when it is `worker`'s (H1): the caller is the fence's holder, and the
 * record matches every field of the fence and names the caller. Undefined: no lease this
 * dispatcher granted (or another worker's lease under the same epoch, which is never touched).
 */
export async function own(
  context: DispatchContext,
  worker: NodeId,
  fence: Fence,
): Promise<Result<AccessRecord | undefined, WorkerRefusal>> {
  const { records } = context;
  if (fence.holder !== worker) return refuse("not_allowed", "That lease is another worker's.");
  const rec = await records.byFence(fence);
  if (rec && (rec.worker !== worker || !sameFence(rec.fence, fence)))
    return refuse("not_allowed", "That lease is another worker's.");
  return ok(rec);
}
