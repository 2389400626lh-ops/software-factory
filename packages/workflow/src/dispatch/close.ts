import type { NodeId } from "@agentrail/contracts";
import type { Fence } from "@agentrail/core";
import type { LeaseId, ReleaseAccepted, Result, WorkerRefusal } from "../contract.ts";
import { type AccessRecord, type GrantKind, updateIn } from "../dispatch-records.ts";
import { SYSTEM } from "../domain.ts";
import { runStream } from "../engine.ts";
import { awhile, type DispatchContext, kick } from "./context.ts";
import { forgetReply, live, own } from "./lease.ts";
import { takeHead } from "./push-evidence.ts";
import { ok, refuse, stale, unrecorded, writer } from "./refusals.ts";
import { releasePaths } from "./reservations.ts";
import {
  flying,
  GRANT_KINDS,
  holds,
  land,
  retryRevocations,
  revokeEach,
  take,
} from "./revocations.ts";

/**
 * The rest of a live lease's close, after its record was marked closed with the step owed
 * (`closing`, P2-20 blockers 3 and 7): its head, under the live fence (`takeHead`); then core's
 * lease released, when the close releases it; then the step cleared, and only then the session
 * revoked. A head that can't be read yet leaves the step owed, while the fence is live, for the
 * next sweep; once the lease has ended the head can't be accepted any more, and the rest goes on
 * without it. One at a time per lease in this process, except that a step still in flight (a
 * stalled freeze) is waited for only while the fence is live. Callers wait for it at most one
 * heartbeat (`awhile`).
 */
export function finish(
  context: DispatchContext,
  rec: AccessRecord,
): Promise<"closed" | "not-authority"> {
  const { finishing } = context;
  const running = finishing.get(rec.leaseId);
  if (running)
    return live(context, rec.fence).then((state) =>
      state.live ? running : finishAgain(context, rec.leaseId),
    );
  return finishAgain(context, rec.leaseId);
}

function finishAgain(
  context: DispatchContext,
  leaseId: string,
): Promise<"closed" | "not-authority"> {
  const { onError, finishing } = context;
  const run: Promise<"closed" | "not-authority"> = finishClose(context, leaseId)
    .catch((error: unknown) => {
      onError(error);
      return "closed" as const;
    })
    .finally(() => {
      if (finishing.get(leaseId) === run) finishing.delete(leaseId);
    });
  finishing.set(leaseId, run);
  return run;
}

async function finishClose(
  context: DispatchContext,
  leaseId: string,
): Promise<"closed" | "not-authority"> {
  const { core, records } = context;
  const rec = await records.get(leaseId);
  const step = rec?.closing;
  if (!rec || !step) return "closed";
  if ((await live(context, rec.fence)).live) {
    const head = await takeHead(context, rec);
    if (head === "not-authority") return "not-authority";
    if (head === "retry") return "closed";
  }
  if (step.release) {
    const given = await core.leases.release(rec.fence);
    if (!given.ok && given.error === "not-authority") return "not-authority";
    if (given.ok) kick(context);
  }
  const done = await core.leases.under((tx) =>
    updateIn(tx, leaseId, ({ closing: _done, ...r }) => r),
  );
  if (!done.ok) return "not-authority";
  const now = done.value;
  if (now?.unrevoked?.includes("git") && !flying(context, leaseId, "git"))
    await revokeEach(context, now, ["git"]);
  return "closed";
}

/**
 * How a lease is closed. `live`: it was live, so its head is taken before its session goes
 * (`finish`); an ended lease's pushes never count. `release`: core's lease is released too
 * (after the head), so the attempt is offered again. `freed`: runs once the record is closed,
 * before any adapter is asked (a claim's pool slot). `into`: the adapters' work goes there
 * instead of being waited for (the sweep waits for all of its own at once).
 */
type Closing = {
  live?: boolean;
  release?: boolean;
  freed?: () => void;
  into?: Promise<unknown>[];
};

/**
 * Closes a lease's access (principle 3, P2-F27). The record is marked closed first, owing every
 * grant it holds, under writer authority, before any adapter is asked: a pool's count, a
 * reservation and the sweep never wait on one. A live lease with a session to push to is marked
 * owing its head too (`closing`, P2-20 blocker 3), in that transaction, so a restart can't lose
 * it: the head, then core's lease (`release`), then the session go in `finish`, which the next
 * sweep resumes. Each other grant's revocation goes at once (and, with no head owed, core's lease
 * is released at once), each settling its own debt as its adapter answers. This waits at most
 * one heartbeat for all of it, a stalled freeze included (blocker 7), and the sweep retries what
 * is left owed. Closed once, its first reason kept: closing it again revokes what it still owes,
 * and resumes a head still owed. `not-authority`: this node may not write the store, and touched
 * nothing (a release it may not make leaves the revocations to the node that may).
 */
export async function close(
  context: DispatchContext,
  record: AccessRecord,
  why: NonNullable<AccessRecord["closed"]>["why"],
  how: Closing = {},
): Promise<"closed" | "not-authority"> {
  const { options, core, clock, handedOut } = context;
  const { leaseId } = record;
  // Counted in flight before the record names them, so the sweep never revokes one between the
  // mark and its revocation here; those another close is revoking are left to it.
  const busy = GRANT_KINDS.filter((kind) => flying(context, leaseId, kind));
  for (const kind of GRANT_KINDS) take(context, leaseId, kind);
  let held: GrantKind[] = [...GRANT_KINDS];
  const drop = (kinds: readonly GrantKind[]) => {
    for (const kind of kinds) if (held.includes(kind)) land(context, leaseId, kind);
    held = held.filter((kind) => !kinds.includes(kind));
  };
  let first = false;
  try {
    const marked = await core.leases.under((tx) =>
      updateIn(tx, leaseId, (r) => {
        if (r.closed) return r;
        first = true;
        const debt = [...new Set([...(r.unrevoked ?? []), ...holds(context, r)])];
        const head = how.live === true && r.git !== undefined && r.request.pushRef !== undefined;
        return {
          ...r,
          ...(debt.length > 0 ? { unrevoked: debt } : {}),
          closed: { at: clock(), why },
          ...(head ? { closing: { release: how.release === true } } : {}),
        };
      }),
    );
    if (!marked.ok) return "not-authority";
    forgetReply(context, record);
    handedOut.delete(leaseId);
    // The lease is over, however it ended: so is its live stream (ADR-0020 §5).
    options.sessions?.end(leaseId);
    how.freed?.();
    const rec = marked.value;
    const owed = (rec?.unrevoked ?? []).filter((kind) => !busy.includes(kind));
    drop(GRANT_KINDS.filter((kind) => !owed.includes(kind)));
    const work: Promise<unknown>[] = [];
    let finished: "closed" | "not-authority" | undefined;
    // Its paths are free with the lease (P2-40b): once, by the close that ended it.
    if (first && rec?.reservation) work.push(releasePaths(context, rec.reservation, why));
    // The session waits for the head (in `finish`); the others go at once.
    const now = rec?.closing ? owed.filter((kind) => kind !== "git") : owed;
    if (rec?.closing) drop(["git"]);
    if (rec && now.length > 0) {
      // Each lands as its own revocation settles.
      held = held.filter((kind) => !now.includes(kind));
      work.push(revokeEach(context, rec, now, true));
    }
    if (rec?.closing)
      work.push(
        finish(context, rec).then((outcome) => {
          finished = outcome;
        }),
      );
    else if (how.release) {
      const given = await core.leases.release(record.fence);
      if (!given.ok && given.error === "not-authority") return "not-authority";
      kick(context);
    }
    const adapters = Promise.all(work).then(() => undefined);
    if (how.into) how.into.push(adapters);
    else await awhile(context, adapters);
    return finished === "not-authority" ? "not-authority" : "closed";
  } finally {
    drop(held);
  }
}

/**
 * A lease handed back at shutdown. Writer authority first (R1c): a node that may not write
 * the log closes nothing and says so. Then, while the lease is live: the release is recorded
 * (a refusal is passed on to the worker, with nothing touched), its head is taken
 * (`finish`: core's lease still holds the attempt, so no other lease can push), its access
 * goes (each grant not confirmed revoked is kept for the sweep), and core's lease is
 * released, which offers the attempt again. The answer waits at most one heartbeat: a head
 * still being taken (a stalled freeze) is left to the sweep, with core's lease and the
 * session after it (P2-20 blocker 7).
 */
export async function release(
  context: DispatchContext,
  worker: NodeId,
  fence: Fence,
  reason: "shutdown",
): Promise<Result<ReleaseAccepted, WorkerRefusal>> {
  const { engine, core } = context;
  if (reason !== "shutdown")
    return refuse("not_allowed", "A lease is handed back only at shutdown.");
  const owned = await own(context, worker, fence);
  if (!owned.ok) return owned;
  const rec = owned.value;
  const gate = await writer(
    context,
    "This node may not write the log; the lease isn't handed back here, and runs out on its own.",
  );
  if (gate) return gate;
  if (!(await live(context, fence)).live) return stale(context, rec, "The lease has ended.");
  const leaseId =
    rec?.leaseId ?? (`${fence.stream}:g${fence.generation}e${fence.epoch}` as LeaseId);
  if (rec) {
    const released = await engine.handle({
      key: `release:${leaseId}`,
      stream: runStream(rec.runId),
      actor: SYSTEM.scheduler,
      body: { type: "lease_released", stage: rec.stage, leaseId },
    });
    if (!released.ok) return unrecorded(context, released.error, "the lease isn't handed back");
    // The head while core's lease still holds the attempt, then the lease, then the access.
    if ((await close(context, rec, "released", { live: true, release: true })) === "not-authority")
      return unrecorded(context, "not-authority", "the lease isn't handed back");
  } else {
    const given = await core.leases.release(fence);
    if (!given.ok && given.error === "not-authority")
      return unrecorded(context, given.error, "the lease isn't handed back");
    kick(context);
  }
  const released: ReleaseAccepted = { leaseId };
  return ok(released);
}

/** Only the transfer adapter can request this close. Ordinary worker calls stay fenced. */
export async function drainForHandoff(
  context: DispatchContext,
  operation: string,
  deadline: number,
) {
  const drain = context.core.handoffDrain(operation);
  const scoped = {
    ...context,
    core: {
      ...context.core,
      leases: {
        ...context.core.leases,
        under: drain.under,
        confirm: drain.confirm,
        release: drain.release,
      },
    },
  };
  for (const rec of await context.records.open()) {
    await context.engine.prepare(rec.runId);
    const released = await drain.recordRelease({
      key: "release:" + rec.leaseId,
      stream: runStream(rec.runId),
      actor: SYSTEM.scheduler,
      body: { type: "lease_released", stage: rec.stage, leaseId: rec.leaseId },
    });
    if (
      !released.ok ||
      (await close(scoped, rec, "released", { live: true, release: true })) !== "closed"
    )
      return false;
  }
  await awhile(scoped, Promise.all(await retryRevocations(scoped, finish)));
  if ((await context.records.open()).length) return false;
  return (await context.records.unrevoked()).every(
    (r) =>
      !r.closing &&
      context.clock() >=
        Math.max(
          deadline,
          r.cap + context.ttl,
          ...Object.values(r.lapses ?? {}),
          ...Object.values(r.lapsing ?? {}),
        ),
  );
}
