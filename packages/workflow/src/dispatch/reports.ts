import type { NodeId, Sha256 } from "@agentrail/contracts";
import { type Fence, type Json, requestDigest } from "@agentrail/core";
import { canonical, gitChangeHash } from "../canonical.ts";
import type {
  AgentStageOutcome,
  AttemptReport,
  GitChange,
  ProducedArtifact,
  ReportAccepted,
  Result,
  WorkerRefusal,
} from "../contract.ts";
import type { AccessRecord } from "../dispatch-records.ts";
import { AgentIOTimeout, agentIO, outcomeBlobs, toBody } from "../dispatch-request.ts";
import { SYSTEM } from "../domain.ts";
import { runStream } from "../engine.ts";
import { isBranchLease } from "../fanout.ts";
import { close } from "./close.ts";
import { type DispatchContext, kick } from "./context.ts";
import { keptUntil, live, own, recordOutcome, renewCapped, takeUp } from "./lease.ts";
import {
  acceptedHead,
  type Evidence,
  freezeAndSnapshot,
  lastPush,
  PUSH_RECORDS,
  trustworthy,
} from "./push-evidence.ts";
import { ok, type Refused, refuse, stale } from "./refusals.ts";
import { pathsUntil } from "./reservations.ts";

/** The largest report (`SYNC_LIMITS.requestBytes`). */
const REPORT_BYTES = 4 * 1024 * 1024;

/** The shape of an outcome, as far as recording it needs; the decider checks the rest. */
export function validOutcome(o: unknown): o is AgentStageOutcome {
  if (typeof o !== "object" || o === null) return false;
  const x = o as Record<string, unknown>;
  const usage = x.usage as Record<string, unknown> | undefined;
  if (typeof usage !== "object" || usage === null || typeof usage.costUsd !== "number")
    return false;
  if (
    x.notes !== undefined &&
    !(Array.isArray(x.notes) && x.notes.every((n) => typeof n === "string"))
  )
    return false;
  const str = (v: unknown) => typeof v === "string";
  const ref = (v: unknown) =>
    v === undefined || (typeof v === "object" && v !== null && str((v as { hash?: unknown }).hash));
  switch (x.kind) {
    case "submitted":
      return (
        Array.isArray(x.artifacts) &&
        x.artifacts.every(
          (a) =>
            typeof a === "object" &&
            a !== null &&
            str((a as ProducedArtifact).name) &&
            str((a as ProducedArtifact).type) &&
            str((a as ProducedArtifact).hash),
        ) &&
        ref(x.transcript)
      );
    case "question":
      return (
        str(x.questionId) &&
        str(x.question) &&
        typeof x.resume === "object" &&
        x.resume !== null &&
        ref(x.transcript)
      );
    case "no_op":
      return str(x.reason) && ref(x.transcript);
    case "budget_exceeded":
      return ref(x.transcript);
    case "failed": {
      const e = x.error as Record<string, unknown> | undefined;
      return (
        typeof e === "object" &&
        e !== null &&
        str(e.code) &&
        str(e.message) &&
        typeof x.retryable === "boolean" &&
        ref(x.transcript)
      );
    }
    case "canceled":
      return true;
    default:
      return false;
  }
}

/**
 * Holds a lease for its worker while a report is checked: renewed every heartbeat
 * (each renewal armed when the last one answered, so two never overlap) until `stop`. `renew`
 * renews it now as well. Once a renewal is refused the lease is `lost`, and `signal` aborts.
 * `expires`: the latest expiry a renewal gave. Never renewed past `cap`, the attempt's hard cap.
 * `rec`: the lease's record when it holds paths (P2-F81): each renewal renews them first, and
 * gives the lease no time past the deadline they are confirmed for, so a report that takes
 * long to check keeps its paths, and one whose paths nothing confirms runs out with them.
 */
function hold(
  context: DispatchContext,
  fence: Fence,
  expiresAt: number,
  cap: number,
  rec?: AccessRecord,
) {
  const { heartbeatMs, timers, onError } = context;
  const controller = new AbortController();
  let lost = false;
  let stopped = false;
  let expires = expiresAt;
  let timer: unknown;
  const renew = async () => {
    if (lost) return false;
    const paths = rec ? await pathsUntil(context, rec) : undefined;
    // The report ended while its paths were asked after: its close has the lease from here.
    if (rec && stopped) return !lost;
    const renewed = await renewCapped(
      context,
      fence,
      cap,
      rec && paths !== undefined ? keptUntil(rec.leaseId, paths) : undefined,
      paths,
    );
    if (!renewed.ok) {
      lost = true;
      controller.abort();
      return false;
    }
    expires = Math.max(expires, renewed.lease.expires);
    return true;
  };
  const arm = () => {
    timer = timers.set(() => {
      void renew()
        .catch(onError)
        .finally(() => {
          if (!stopped && !lost) arm();
        });
    }, heartbeatMs);
  };
  arm();
  return {
    signal: controller.signal,
    renew,
    get lost() {
      return lost;
    },
    get expires() {
      return expires;
    },
    stop() {
      stopped = true;
      timers.clear(timer);
    },
  };
}

/** A stale report: recorded as a conflict when another lease ran the attempt meanwhile. */
async function staleReport(context: DispatchContext, record: AccessRecord): Promise<Refused> {
  const { engine, records, onError } = context;
  const leases = await records.attempt(record.runId, record.stage);
  const at = leases.indexOf(record.leaseId);
  const later = at < 0 ? undefined : leases.slice(at + 1).at(-1);
  if (later !== undefined) {
    const conflict = await engine.handle({
      key: `conflict:${record.leaseId}:${later}`,
      stream: runStream(record.runId),
      actor: SYSTEM.coordinator,
      body: {
        type: "lease_conflict",
        stage: record.stage,
        leaseIds: [record.leaseId, later],
      } as unknown as Json,
    });
    if (!conflict.ok)
      onError(new Error(`conflict for ${record.leaseId} not recorded: ${conflict.error}`));
    return refuse("stale_fence", "Another lease ran this attempt; the report is refused.", {
      reason: "reclaimed",
    });
  }
  return stale(context, record, "The lease has ended; the report is refused.");
}

/**
 * The `git/change` the coordinator builds itself, or why the reported one differs. Its head
 * comes from the coordinator's own evidence, never from the report (H6): the lease's frozen,
 * complete push records, or, when they show this session accepted no push at all, the run's
 * accepted head. Only the one-process worker without a coordinator-held session (Phase 1's
 * path, where the executor opened its own) is taken at its word.
 */
async function checkChange(
  context: DispatchContext,
  record: AccessRecord,
  artifact: ProducedArtifact,
  evidence: Evidence | undefined,
): Promise<Result<ProducedArtifact, WorkerRefusal>> {
  const { request } = record;
  const git = artifact.git;
  if (!git) return refuse("invalid_report", `${artifact.name} has no git pointer.`);
  if (!request.pushRef)
    return refuse("invalid_report", `${artifact.name}: this attempt may not push a change.`);
  let headSha = git.headSha;
  if (evidence === undefined) {
    if (!record.trusted)
      return refuse(
        "invalid_report",
        `${artifact.name}: this lease has no git session at the coordinator, so its head can't be checked.`,
      );
  } else {
    if (!evidence.frozen)
      return refuse(
        "invalid_report",
        `${artifact.name}: the git proxy can't freeze this lease's session, so its push records can't be trusted.`,
      );
    if (!evidence.complete)
      return refuse(
        "invalid_report",
        `${artifact.name}: this session's push records stop at the limit of ${PUSH_RECORDS} (record_limit), so its last push isn't known and the change can't be checked.`,
      );
    const push = lastPush(evidence.pushes, request.pushRef);
    // This session accepted no push: the head an earlier lease pushed (Phase 1's resume path,
    // where the agent's head is unchanged and the executor confirmed the remote tip).
    const fresh = !evidence.pushes.some((p) => p.accepted);
    const head =
      push?.newSha ??
      (fresh ? (await acceptedHead(context, record.runId, request.pushRef))?.sha : undefined);
    if (head === undefined)
      return refuse(
        "invalid_report",
        `${artifact.name}: nothing was pushed to ${request.pushRef}, and the run has no accepted head there.`,
      );
    headSha = head;
  }
  const expected: GitChange = {
    repo: request.repo.slug,
    ref: request.pushRef,
    baseRef: request.repo.baseRef,
    baseSha: request.repo.baseSha,
    headSha,
  };
  for (const field of ["repo", "ref", "baseRef", "baseSha", "headSha"] as const)
    if (git[field] !== expected[field])
      return refuse(
        "invalid_report",
        `${artifact.name}'s ${field} is ${String(git[field]).slice(0, 200)}, not ${expected[field]}.`,
      );
  return ok({ ...artifact, git: expected, hash: gitChangeHash(expected) });
}

async function checkBlobs(
  context: DispatchContext,
  record: AccessRecord,
  outcome: AgentStageOutcome,
) {
  const { records } = context;
  if (record.trusted) return undefined;
  for (const blob of outcomeBlobs(outcome)) {
    const upload = await records.uploaded(record.leaseId, blob.hash);
    if (!upload || (blob.sizeBytes !== undefined && upload.sizeBytes !== blob.sizeBytes))
      return refuse("blob_missing", `${blob.what} (${blob.hash}) has no upload under this lease.`);
  }
  return undefined;
}

async function record(
  context: DispatchContext,
  rec: AccessRecord,
  sent: AttemptReport,
  digest: string,
): Promise<Result<ReportAccepted, WorkerRefusal>> {
  const { engine, records, heartbeatMs } = context;
  const { fence, leaseId } = rec;
  const stream = runStream(rec.runId);
  if (!validOutcome(sent.outcome))
    return refuse("invalid_report", "The report's outcome doesn't validate.");
  if (canonical(sent).length > REPORT_BYTES)
    return refuse("invalid_report", "The report is larger than a request may be.");
  // The fence first, renewed: a new report needs a live lease, kept alive while it is checked
  // (never past its hard cap). A report takes the assignment up as a heartbeat does (P2-20
  // blocker 1), and one under a lease closed or being handed back is refused. Its paths first,
  // as a heartbeat renews them (P2-F81): core admits the report only within the deadline they
  // are confirmed for, in the renewal's transaction, and the hold renews them with the lease,
  // so a report that arrives after its paths lapsed is refused whatever core's lease had left.
  const first = await takeUp(context, rec, await pathsUntil(context, rec));
  if (!first.ok) return staleReport(context, (await records.get(leaseId)) ?? rec);
  const held = hold(
    context,
    fence,
    first.lease.expires,
    rec.cap,
    rec.reservation ? rec : undefined,
  );
  try {
    const snapshot = await freezeAndSnapshot(context, rec);
    if (!snapshot.ok) return snapshot;
    // Frozen while live: every push in the snapshot was made under this lease.
    if (!(await live(context, fence)).live) return staleReport(context, rec);
    const missing = await checkBlobs(context, rec, sent.outcome);
    if (missing) return missing;
    let outcome = sent.outcome;
    const evidence = snapshot.value;
    const checkGit = !rec.trusted || evidence !== undefined;
    if (outcome.kind === "submitted" && checkGit) {
      const artifacts: ProducedArtifact[] = [];
      for (const a of outcome.artifacts) {
        if (a.type !== "git/change") {
          artifacts.push(a);
          continue;
        }
        const checked = await checkChange(context, rec, a, evidence);
        if (!checked.ok) return checked;
        artifacts.push(checked.value);
      }
      outcome = { ...outcome, artifacts };
    }
    // Only trustworthy evidence names the head this report makes the run's.
    const push =
      rec.request.pushRef && evidence && trustworthy(evidence)
        ? lastPush(evidence.pushes, rec.request.pushRef)
        : undefined;
    if (push && rec.git)
      await records.pendingHead({
        runId: rec.runId,
        ref: push.ref,
        sha: push.newSha,
        leaseId,
        sessionId: rec.git.sessionId,
        push,
      });
    let settlement: Awaited<ReturnType<typeof toBody>>;
    try {
      settlement = await agentIO("outcome_timeout", "prepare attempt outcome", held.signal, () =>
        toBody(engine, outcome),
      );
    } catch (error) {
      if (held.signal.aborted) return staleReport(context, rec);
      if (!(error instanceof AgentIOTimeout)) throw error;
      settlement = {
        body: {
          kind: "failed",
          error: { code: error.code, message: error.message },
          retryable: true,
          usage: outcome.usage,
        },
      };
    }
    const { body, change } = settlement;
    const handled = await recordOutcome(
      context,
      {
        key: `outcome:${leaseId}`,
        stream,
        actor: SYSTEM.scheduler,
        body: {
          type: "agent_outcome",
          stage: rec.stage,
          leaseId,
          outcome: body,
          ...(change ? { change } : {}),
        } as unknown as Json,
      },
      fence,
      { digest: digest as Sha256 },
    );
    if (push) await records.settleHead(rec.runId, push.ref, leaseId, handled.ok);
    if (!handled.ok) {
      if (handled.error === "stale-fence") return staleReport(context, rec);
      if (handled.error === "key-conflict")
        return refuse("invalid_report", "A different report was recorded for this lease.");
      if (handled.error === "not-authority")
        return refuse("not_coordinator", "This node no longer records reports.");
      if (handled.error === "too-large")
        return refuse("invalid_report", "The report makes a commit larger than the log takes.");
      return refuse("unavailable", `The report can't be recorded now (${handled.error}).`, {
        retryAfterMs: heartbeatMs,
      });
    }
    // Recorded: the session closes (its snapshot stays), and every grant goes; the record and
    // core's lease first, then the adapters (principle 3).
    await close(context, rec, "reported", { release: true });
    return ok({ leaseId, duplicate: false });
  } finally {
    held.stop();
  }
}

export async function submitReport(
  context: DispatchContext,
  worker: NodeId,
  fence: Fence,
  report: AttemptReport,
): Promise<Result<ReportAccepted, WorkerRefusal>> {
  const { core, reporting } = context;
  const owned = await own(context, worker, fence);
  if (!owned.ok) return owned;
  const rec = owned.value;
  if (!rec)
    return refuse("stale_fence", "This coordinator granted no such lease.", {
      reason: "expired",
    });
  const digest = requestDigest({ worker, fence, report });
  // One report at a time per lease, so a retry racing its original waits for its answer.
  const previous = reporting.get(rec.leaseId);
  const run = (async () => {
    await previous?.catch(() => {});
    // The receipt before the fence (ADR-0018): the same bytes get the first answer, even
    // after the lease ended; other bytes under this lease are refused.
    const receipt = await core.receipt(`outcome:${rec.leaseId}`);
    // A branch's report is recorded under its lease, so its receipt names the worker (P2-R3d
    // H3). One recorded before that names none; its request digest names the worker and the
    // fence (P2-37).
    const by =
      receipt?.worker === worker ||
      (receipt?.worker === undefined && isBranchLease(rec.fence.stream));
    if (receipt)
      return receipt.request === digest && by
        ? ok({ leaseId: rec.leaseId, duplicate: true })
        : refuse("invalid_report", "A different report was recorded for this lease.");
    const hold = (await context.engine.view(rec.runId))?.control;
    if (hold?.leaseId === rec.leaseId && hold.state !== "closed")
      return refuse("not_allowed", "The human hold must close before reporting.");
    return record(context, rec, report, digest);
  })();
  reporting.set(rec.leaseId, run);
  try {
    const answer = await run;
    kick(context);
    return answer;
  } finally {
    if (reporting.get(rec.leaseId) === run) reporting.delete(rec.leaseId);
  }
}
