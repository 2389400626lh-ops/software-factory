import type {
  BlockedDetail,
  Principal,
  RunStatus,
  StageInstance,
  TimerPurpose,
} from "@agentrail/contracts";
import { TERMINAL } from "../state.ts";
import { ownerOf } from "./access.ts";
import { DAY, type DecisionContext, emit, iso, waitMs } from "./context.ts";
import { endSession } from "./session.ts";

export const WAITING: ReadonlySet<RunStatus> = new Set([
  "awaiting_input",
  "awaiting_approval",
  "paused",
  "stalled",
  "blocked",
]);

type StatusExtra = {
  reason?: string;
  detail?: string;
  stage?: StageInstance;
  waiting?: { owner: Principal; deadline: string };
  blocked?: BlockedDetail;
};

export function status(m: DecisionContext, to: RunStatus, extra: StatusExtra = {}) {
  const from = m.s.status;
  if (TERMINAL.has(from)) return;
  // A new gate pass (or live pass) starts in the status it is already in.
  if (
    from === to &&
    to !== "queued" &&
    to !== "verifying" &&
    to !== "verifying_live" &&
    !WAITING.has(to)
  )
    return;
  // A wait's deadline (or a merge queue's, or a rollback's) ends with the status it bounds.
  if (m.s.waitTimer !== undefined)
    emit(m, "timer.canceled", { timerId: m.s.waitTimer, reason: "wait_ended" });
  // A run's reservation ends in the transaction of its final status, and nowhere else.
  if (TERMINAL.has(to)) releaseBudget(m);
  // Nothing of a live session outlasts the run: each lease's end closed its own already.
  if (TERMINAL.has(to))
    for (const leaseId of [
      ...(m.s.previews ?? []).map((p) => p.leaseId),
      ...(m.s.guidance ?? []).map((g) => g.leaseId),
    ])
      endSession(m, leaseId, to === "canceled" ? "canceled" : "attempt_ended");
  emit(m, "run.status_changed", { runId: m.s.runId, from, to, ...extra });
  if (TERMINAL.has(to)) {
    for (const t of Object.values(m.s.timers))
      if (t.open) emit(m, "timer.canceled", { timerId: t.timerId, reason: "run_ended" });
    watchForRevert(m);
  }
}

/**
 * A run that landed its change ends, but the change is watched for 14 days: when the window
 * closes, a search of the base branch decides whether it was reverted (`change.reverted`,
 * detected by `revert_watch`). The ledger's outcome follows.
 */
function watchForRevert(m: DecisionContext) {
  const merged = m.s.merged;
  if (!merged || m.s.reverted || m.s.revertWatch || m.s.status === "rolled_back") return;
  const until = Date.parse(merged.at) + (m.deps.revertWatchMs ?? 14 * DAY);
  setTimer(m, `${m.s.runId}:revert_watch:1`, "revert_watch", until);
}

export function setTimer(
  m: DecisionContext,
  timerId: string,
  purpose: TimerPurpose,
  fireAt: number,
  extra: { approvalId?: string; stage?: StageInstance } = {},
) {
  emit(m, "timer.set", { timerId, purpose, fireAt: iso(fireAt), runId: m.s.runId, ...extra });
}

/** Enters a waiting status, with its owner, deadline and the timer that ends the wait. */
export function wait(
  m: DecisionContext,
  to: RunStatus,
  owner: Principal,
  extra: StatusExtra & { reason: string },
  timer = true,
  deadline = m.now + waitMs(m),
) {
  status(m, to, { ...extra, waiting: { owner, deadline: iso(deadline) } });
  if (timer)
    setTimer(
      m,
      `${m.s.runId}:t${m.s.timerSeq + 1}`,
      to === "awaiting_input" ? "input_expiry" : "wait",
      deadline,
    );
}

const OWNER_OF: Record<string, "requester" | "owner"> = {
  gate_failed: "requester",
  gate_error: "owner",
  outcome_unknown: "owner",
  budget_exceeded: "requester",
  policy_denied: "owner",
  needs_connection: "owner",
  no_capacity: "owner",
  waiting_on_dependency: "requester",
  conflict: "requester",
};

export function block(
  m: DecisionContext,
  reason: string,
  detail: string,
  extra: { stage?: StageInstance; blocked?: BlockedDetail } = {},
  /** The block's deadline, when it keeps one it already has (P2-R3d M3). Default: a new wait. */
  deadline?: number,
) {
  const owner = OWNER_OF[reason] === "requester" ? m.s.workItem.requester : ownerOf(m);
  wait(
    m,
    "blocked",
    owner,
    {
      reason,
      detail,
      ...(extra.stage ? { stage: extra.stage } : {}),
      blocked: extra.blocked ?? {},
    },
    true,
    deadline,
  );
}

/** A number a catalog event can carry: NaN as 0, infinity as the largest double. */
export const finiteUsd = (n: number) =>
  Number.isNaN(n) || n < 0 ? 0 : n === Number.POSITIVE_INFINITY ? Number.MAX_VALUE : n;

/** Releases what the run reserved, once: in the transaction of its final status. */
function releaseBudget(m: DecisionContext) {
  const held = m.s.budget;
  if (held === undefined || held.released) return;
  const spent = m.s.usage.reduce(
    (sum, u) => sum + (Number.isFinite(u.costUsd) && u.costUsd > 0 ? u.costUsd : 0),
    0,
  );
  emit(m, "budget.released", {
    runId: m.s.runId,
    usd: finiteUsd(held.usd),
    spentUsd: finiteUsd(Math.round(spent * 1e6) / 1e6),
  });
}
