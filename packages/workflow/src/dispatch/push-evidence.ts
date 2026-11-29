import type { NodeId } from "@agentrail/contracts";
import type { Fence } from "@agentrail/core";
import type { GitPushRecord, PushEvidence, Result, WorkerRefusal } from "../contract.ts";
import {
  type AccessRecord,
  acceptHeadIn,
  accessIn,
  handedBackIn,
  updateIn,
} from "../dispatch-records.ts";
import { errorText } from "../dispatch-request.ts";
import type { DispatchContext } from "./context.ts";
import { confirmCapped, live, own } from "./lease.ts";
import { ok, refuse, stale } from "./refusals.ts";

/**
 * The most push records the coordinator keeps in a lease's snapshot or serves its worker
 * (`WorkerService.pushes`): factory-net's own limit per session (`maxPushRecords`), past which it
 * refuses every push (`record_limit`) and keeps only a count of them, in a last record marked
 * `record_limit`. Evidence past it is refused, never truncated silently: a proxy that answers more
 * is cut to this many with a `record_limit` marker of the coordinator's, so a `git/change` checked
 * against it is `invalid_report`, no head is taken from it on close, and the worker's executor
 * sees a refused push (P2-20).
 */
export const PUSH_RECORDS = 256;

/** A frozen session's push records, and what they prove. */
export type Evidence = { pushes: GitPushRecord[]; frozen: boolean; complete: boolean };

/** factory-net's sign that it stopped keeping records (`record_limit: N updates omitted`). */
const omitted = (p: GitPushRecord) =>
  p.ref === "[omitted]" || (p.reason ?? "").startsWith("record_limit");

/** Evidence a head may be taken from: frozen, so nothing lands after it, and with every record. */
export const trustworthy = (e: Evidence) => e.frozen && e.complete;

/**
 * A session's push records as the coordinator keeps and serves them: at most `PUSH_RECORDS`, and
 * factory-net's `record_limit` marker after them. Anything past that is cut, and the cut marked,
 * so evidence past the limit is always seen to be incomplete.
 */
export function boundedPushes(pushes: readonly GitPushRecord[]): GitPushRecord[] {
  const last = pushes.at(-1);
  const kept = last && omitted(last) ? pushes.length - 1 : pushes.length;
  if (kept <= PUSH_RECORDS) return [...pushes];
  const past = pushes.slice(PUSH_RECORDS);
  return [
    ...pushes.slice(0, PUSH_RECORDS),
    {
      ref: "[omitted]",
      oldSha: "",
      newSha: "",
      at: past.at(-1)?.at ?? 0,
      accepted: false,
      reason: `record_limit: ${past.length} records past the coordinator's ${PUSH_RECORDS} omitted`,
    },
  ];
}

export const lastPush = (pushes: readonly GitPushRecord[], ref: string) =>
  [...pushes].reverse().find((p) => p.ref === ref && p.accepted);

/**
 * Reads the lease's evidence: freezes its session (no push lands after it) and keeps its push
 * records, with what they are worth: `frozen` only when the proxy froze the session, `complete`
 * only when the proxy kept every record (factory-net keeps 256 per session and then appends one
 * marked `record_limit`, so a later push could be missing and an older head look like the last
 * one; a proxy that answers more is cut to `PUSH_RECORDS` and marked so, `boundedPushes`). Not
 * read: `gone` when the proxy no longer knows the session (nothing is left to read), otherwise
 * it didn't answer or refused, and may answer later.
 */
async function evidenceOf(
  context: DispatchContext,
  record: AccessRecord,
): Promise<
  { ok: true; value: Evidence | undefined } | { ok: false; gone: boolean; message: string }
> {
  const { records, clock, access } = context;
  const proxy = access.git?.proxy;
  if (!record.git || !proxy) return ok(undefined);
  const sessionId = record.git.sessionId;
  const failed = (what: string, error: { code: string; message: string }) => ({
    ok: false as const,
    gone: error.code === "not_found",
    message: `can't ${what}: ${error.message}`,
  });
  try {
    let frozen = record.git.frozen;
    if (!frozen && proxy.freeze) {
      const done = await proxy.freeze(sessionId);
      if (!done.ok) return failed("freeze the git session", done.error);
      frozen = true;
      await records.update(record.leaseId, (r) =>
        r.git ? { ...r, git: { ...r.git, frozen: true } } : r,
      );
    }
    const read = await proxy.pushes(sessionId);
    if (!read.ok) return failed("read the push records", read.error);
    const pushes = boundedPushes(read.value);
    const complete = !pushes.some(omitted);
    const at = clock();
    // Kept with what it proves (P2-F38, H5): the session it was read from, whether that session
    // was frozen first, and whether every record is there, so a close resumed after a restart
    // takes its head from it even when factory-net no longer has the session.
    await records.update(record.leaseId, (r) => ({
      ...r,
      snapshot: { pushes, at, sessionId, frozen, complete },
    }));
    return ok({ pushes, frozen, complete });
  } catch (error) {
    return failed("read the git session", { code: "access_failed", message: errorText(error) });
  }
}

/** The lease's evidence before a report is checked; a proxy that can't answer now is `unavailable`. */
export async function freezeAndSnapshot(
  context: DispatchContext,
  record: AccessRecord,
): Promise<Result<Evidence | undefined, WorkerRefusal>> {
  const { heartbeatMs } = context;
  const read = await evidenceOf(context, record);
  if (read.ok) return read;
  return refuse("unavailable", read.message, { retryAfterMs: heartbeatMs });
}

/**
 * The evidence the lease's record already holds, when it can stand for the session's (P2-F38,
 * H5): a snapshot read from the lease's own session after that session was frozen, so no push
 * landed after it. Its completeness is what was kept with it, and the records it holds must
 * still show it: a snapshot cut at `PUSH_RECORDS` is incomplete wherever it is read from.
 * Undefined: none kept so (none yet, one read before the freeze, or one of a record from before
 * P2-F38, which kept no proof): the proxy is asked.
 */
function kept(record: AccessRecord): Evidence | undefined {
  const snapshot = record.snapshot;
  if (snapshot?.frozen !== true || !record.git || snapshot.sessionId !== record.git.sessionId)
    return undefined;
  const complete = snapshot.complete === true && !snapshot.pushes.some(omitted);
  return { pushes: snapshot.pushes, frozen: true, complete };
}

/**
 * A live lease's last head (R1a-H7, P2-20 blocker 3, P2-F38 H5). The evidence is the frozen
 * snapshot the record already keeps (`kept`), or else the session is frozen and snapshotted
 * now. Its last accepted push becomes the run's head only if the evidence is frozen and
 * complete, and only under the live fence, in one transaction with writer authority, the fence
 * (core's `confirm`, within the hard cap) and the close's own step marked done (`headAt`), so a
 * close resumed after it never takes it again: a slow freeze can outlast the lease, and a lease
 * granted after it may have accepted a head of its own meanwhile. And only for a hand-back: the
 * log committed the lease's `lease.released` with its release (`release:<leaseId>`, read in
 * that transaction), so the attempt is offered again and resumes on the head (a release, or a
 * sweep that resumes one a restart interrupted). A lease whose attempt ended without one (a
 * cancel) makes no head (R3f M1), even when its worker hands it back at shutdown afterwards: that
 * release's receipt commits no transition (R3h M1). Its report would have been refused, so its
 * pushes are only the evidence its record keeps (the frozen snapshot, which a close resumed
 * after a restart reads), never the run's or a branch's accepted head. `retry`: the evidence
 * couldn't be read now (the proxy didn't answer, or this process has no git adapter), so the
 * step stays owed while the fence is live (P2-20 blocker 3); `done`: the head was taken, there
 * is none to take, or the fence is gone and none may be; `not-authority`: this node may not
 * write the store.
 */
export async function takeHead(
  context: DispatchContext,
  record: AccessRecord,
): Promise<"done" | "retry" | "not-authority"> {
  const { clock, access, onError } = context;
  const ref = record.request.pushRef;
  if (!ref || !record.git || record.closing?.headAt !== undefined) return "done";
  let evidence = kept(record);
  if (!evidence) {
    if (!access.git) return "retry";
    const read = await evidenceOf(context, record);
    if (!read.ok) {
      if (!read.gone)
        onError(new Error(`${record.leaseId}: the head wasn't taken: ${read.message}`));
      return read.gone ? "done" : "retry";
    }
    evidence = read.value;
  }
  const push = evidence && trustworthy(evidence) ? lastPush(evidence.pushes, ref) : undefined;
  const sessionId = record.git.sessionId;
  const taken = await confirmCapped(context, record.fence, record.cap, async (tx) => {
    const r = await accessIn(tx, record.leaseId);
    // Finished meanwhile (another process resumed it): its head is taken or dropped already.
    if (!r?.closing || r.closing.headAt !== undefined) return "finished";
    if (push && (await handedBackIn(tx, record.leaseId)))
      await acceptHeadIn(tx, {
        runId: record.runId,
        ref: push.ref,
        sha: push.newSha,
        leaseId: record.leaseId,
        sessionId,
        push,
      });
    await updateIn(tx, record.leaseId, (x) =>
      x.closing ? { ...x, closing: { ...x.closing, headAt: clock() } } : x,
    );
    return undefined;
  });
  return !taken.ok && taken.error === "not-authority" ? "not-authority" : "done";
}

/** The run's accepted head for `ref`: a recorded report's, or a live lease's close. */
export function acceptedHead(context: DispatchContext, runId: string, ref: string) {
  const { core, records } = context;
  return records.head(
    runId,
    ref,
    async (leaseId) => (await core.receipt(`outcome:${leaseId}`)) !== undefined,
  );
}

export async function pushes(
  context: DispatchContext,
  worker: NodeId,
  fence: Fence,
): Promise<Result<PushEvidence, WorkerRefusal>> {
  const { heartbeatMs, access } = context;
  const owned = await own(context, worker, fence);
  if (!owned.ok) return owned;
  const rec = owned.value;
  if (!rec || !(await live(context, fence)).live)
    return stale(context, rec, "The lease has ended.");
  const proxy = access.git?.proxy;
  if (!rec.git || !proxy) return refuse("not_allowed", "This lease has no git session.");
  const pushes = await proxy.pushes(rec.git.sessionId);
  if (!pushes.ok)
    return refuse("unavailable", `can't read the push records: ${pushes.error.message}`, {
      retryAfterMs: heartbeatMs,
    });
  const evidence: PushEvidence = {
    leaseId: rec.leaseId,
    sessionId: rec.git.sessionId,
    // At most `PUSH_RECORDS`, and the cut marked: never truncated silently.
    pushes: boundedPushes(pushes.value),
    frozen: rec.git.frozen,
  };
  return ok(evidence);
}
