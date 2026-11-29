import type { Principal, StageInstance } from "@agentrail/contracts";
import { sha256Hex } from "../canonical.ts";
import { leaseStreamOf } from "../fanout.ts";
import {
  type AgentAttempt,
  agentAttempt,
  agentAttempts,
  type LeaseRecord,
  openPreviews,
  parsePreviewId,
  pendingGuidance,
  previewIdOf,
} from "../state.ts";
import { LEASE_LAPSED, type RunCommand } from "./commands.ts";
import { type DecisionContext, emit, refuse } from "./context.ts";

/** What an executor did with a guidance (`GuidanceDelivery.outcome`). */
export type GuidanceOutcome = "interrupted" | "next_turn" | "injected" | "unsupported";

/** The longest live guidance a person may send (ADR-0020 §5). */
export const LIVE_GUIDANCE_CHARS = 4000;

/**
 * The most live guidance one lease may have waiting. More is refused until the worker reports
 * some delivered: every renewal's answer carries all of it, and the run's row keeps it.
 */
export const LIVE_GUIDANCE_PENDING = 16;

/**
 * The most previews one lease may ever name, open or reported failed: a runner declares one port
 * (ADR-0020 §1), so a lease records a bounded number of `preview.*` events.
 */
export const LEASE_PREVIEWS = 4;

/** How a lease ended, for what was served under it (`preview.closed`'s reasons but `failed`). */
type LeaseEnd = "attempt_ended" | "lease_lost" | "canceled";

/**
 * What ends with an attempt's lease, in the transaction that ends it (ADR-0020 §4–§5): each
 * preview still open under it is closed (`preview.closed`: nothing is served past the lease), and
 * guidance still waiting under it is recorded `not_delivered`, so the timeline says so and the
 * person can send it again. Every path that ends a lease goes through `releaseLease` or
 * `expireLease`.
 */
export function endSession(m: DecisionContext, leaseId: string, why: LeaseEnd) {
  const hold = m.s.control;
  if (hold?.leaseId === leaseId && hold.state !== "closed" && hold.reason !== "lease_lost")
    emit(m, "session.control_lost", {
      leaseId,
      controlId: hold.controlId,
      stage: hold.stage,
      runId: m.s.runId,
      holder: hold.holder,
      reason: "lease_lost",
    });
  for (const p of openPreviews(m.s, leaseId))
    emit(m, "preview.closed", {
      runId: m.s.runId,
      stage: p.stage,
      previewId: p.previewId,
      reason: why,
    });
  for (const g of pendingGuidance(m.s, leaseId))
    emit(m, "session.guidance_delivered", {
      runId: m.s.runId,
      stage: g.stage,
      guidanceId: g.guidanceId,
      outcome: "not_delivered",
      leaseId,
    });
}

/** `lease.released`, and what ends with the lease. */
export function releaseLease(
  m: DecisionContext,
  lease: Pick<LeaseRecord, "leaseId" | "epoch">,
  reason: "completed" | "waiting" | "canceled" | "handed_over",
) {
  emit(m, "lease.released", {
    leaseId: lease.leaseId,
    runId: m.s.runId,
    epoch: lease.epoch,
    reason,
  });
  endSession(m, lease.leaseId, reason === "canceled" ? "canceled" : "attempt_ended");
}

/** `lease.expired` (its worker stopped renewing it, or another lease replaced it), likewise. */
export function expireLease(m: DecisionContext, lease: Pick<LeaseRecord, "leaseId" | "epoch">) {
  emit(m, "lease.expired", { leaseId: lease.leaseId, runId: m.s.runId, epoch: lease.epoch });
  endSession(m, lease.leaseId, "lease_lost");
}

/**
 * A live guidance's id, from the key of the action that sent it, so a retried submission names the
 * same guidance. Without a key (a preview of the decision, which records nothing) it is made from
 * the run's position in its log.
 */
function guidanceIdOf(m: DecisionContext) {
  return `g_${sha256Hex(`guidance:${m.s.runId}:${m.key ?? m.s.lastEventId}`).slice(0, 32)}`;
}

/**
 * Whether an attempt's lease is live in core's lease table as this transaction read it
 * (`LeaseRows`, P2-F77, M7): the row under the attempt's lease key is the lease the run's log
 * granted it (its holder, and the generation and epoch its id names) and hasn't run out by this
 * transaction's clock. A lease its worker renewed is live past the expiry its grant recorded; one
 * that ran out isn't, though no sweep has reclaimed the attempt yet. Without a reading, the
 * projection's word stands.
 */
function holdsLive(m: DecisionContext, a: AgentAttempt): boolean {
  if (a.phase !== "leased" || !a.lease) return false;
  if (!m.leases) return true;
  const row = m.leases.get(leaseStreamOf(m.s.runId, a.stage));
  return (
    row !== undefined &&
    row.holder === a.lease.worker &&
    a.lease.leaseId.endsWith(`:g${row.generation}e${row.epoch}`) &&
    row.expires > m.now
  );
}

/**
 * Live guidance (ADR-0020 §5): `session.guidance_sent` for each agent attempt of the run that
 * holds a lease now: the run's attempt, or each leased branch of its fanout, which all get the
 * same words, so one branch is never steered apart from its siblings. `authorize` and
 * `requireSteerer` have checked who sends it, against the directory this transaction read. It
 * changes nothing else: the attempt's report, its gates and the approval of what it submits go
 * through the same checks as any other attempt's (ADR-0020 §7).
 *
 * "Holds a lease now" is read from core's lease table as this transaction read it, for each
 * attempt that would be told (`holdsLive`, P2-F77, M7): an attempt whose lease ran out, and that
 * no sweep has reclaimed yet, can't be told anything, so it is sent none; with no attempt left,
 * the action is `not_applicable` and records nothing.
 */
export function guideLive(m: DecisionContext, message: string, mode: string, actor: Principal) {
  if (actor.kind !== "user" || m.actor.kind !== "user")
    refuse("not_eligible", "Only a person can guide a running attempt.");
  if (mode !== "interrupt" && mode !== "next_turn")
    refuse("invalid_decision", "Live guidance is sent as interrupt or next_turn.");
  const text = typeof message === "string" ? message.trim() : "";
  if (text === "") refuse("reason_required", "Guidance needs a message.");
  if (text.length > LIVE_GUIDANCE_CHARS)
    refuse(
      "invalid_decision",
      `Live guidance is at most ${LIVE_GUIDANCE_CHARS.toLocaleString("en-US")} characters.`,
    );
  const running = agentAttempts(m.s).filter(
    (a) =>
      holdsLive(m, a) &&
      !(m.s.control?.leaseId === a.lease?.leaseId && m.s.control?.state !== "closed"),
  );
  if (running.length === 0)
    refuse(
      "not_applicable",
      "Live guidance needs a running agent attempt, and none of this run's is running now.",
    );
  for (const a of running)
    if (pendingGuidance(m.s, a.lease?.leaseId ?? "").length >= LIVE_GUIDANCE_PENDING)
      refuse(
        "not_applicable",
        `The attempt already has ${LIVE_GUIDANCE_PENDING} guidance messages waiting; send more once it has taken them.`,
      );
  const id = guidanceIdOf(m);
  for (const a of running)
    emit(m, "session.guidance_sent", {
      runId: m.s.runId,
      stage: a.stage,
      guidanceId: a.stage.branch === undefined ? id : `${id}.${a.stage.branch}`,
      message: text,
      mode,
    });
}

const GUIDANCE_OUTCOMES: ReadonlySet<string> = new Set([
  "interrupted",
  "next_turn",
  "injected",
  "unsupported",
] satisfies GuidanceOutcome[]);

/**
 * The attempt `stage` names, only while it holds `leaseId` (ADR-0020). Core admitted the worker's
 * command under that lease's row in this transaction; an attempt that no longer holds it here (a
 * cancel, a reclaim, a newer lease) records nothing, and no receipt says it did (`LeaseLapsed`).
 */
function leased(m: DecisionContext, stage: StageInstance, leaseId: string, what: string) {
  if (agentAttempt(m.s, stage)?.lease?.leaseId !== leaseId)
    refuse(
      LEASE_LAPSED,
      `The attempt no longer holds the lease ${leaseId}, so ${what} isn't recorded.`,
    );
}

/**
 * What the executor did with each guidance (ADR-0020 §5): `session.guidance_delivered`, once per
 * guidance still waiting under the lease. One already recorded, one sent under another lease and
 * one never sent are passed over, so a retry changes nothing.
 */
export function onGuidanceDelivered(
  m: DecisionContext,
  cmd: Extract<RunCommand, { type: "guidance_delivered" }>,
) {
  leased(m, cmd.stage, cmd.leaseId, "its guidance report");
  for (const d of Array.isArray(cmd.delivered) ? cmd.delivered : []) {
    if (!GUIDANCE_OUTCOMES.has(d?.outcome)) continue;
    const g = pendingGuidance(m.s, cmd.leaseId).find((x) => x.guidanceId === d.id);
    if (!g) continue;
    emit(m, "session.guidance_delivered", {
      runId: m.s.runId,
      stage: g.stage,
      guidanceId: g.guidanceId,
      outcome: d.outcome,
      leaseId: cmd.leaseId,
    });
  }
}

/**
 * A worker published its attempt's preview port (ADR-0020 §4): `preview.opened`, once per
 * `pv:<leaseId>:<port>`. One already open changes nothing.
 */
export function onPreviewOpened(
  m: DecisionContext,
  cmd: Extract<RunCommand, { type: "preview_opened" }>,
) {
  leased(m, cmd.stage, cmd.leaseId, "its preview");
  const previewId = previewIdOf(cmd.leaseId, cmd.port);
  const open = openPreviews(m.s, cmd.leaseId);
  if (open.some((p) => p.previewId === previewId)) return;
  // Its worker reported it failed already: an opening that arrives after that opens nothing.
  const failed = m.s.failedPreviews?.[cmd.leaseId] ?? [];
  if (failed.includes(previewId))
    refuse("not_applicable", "That preview was reported failed; it isn't opened again.");
  // Open or failed, a lease has only so many: what it may record is bounded.
  if (open.length + failed.length >= LEASE_PREVIEWS)
    refuse("not_applicable", `An attempt serves at most ${LEASE_PREVIEWS} previews.`);
  emit(m, "preview.opened", {
    runId: m.s.runId,
    stage: cmd.stage,
    leaseId: cmd.leaseId,
    previewId,
    port: cmd.port,
    url: cmd.url,
    node: cmd.node,
  });
}

/**
 * A preview stopped before its lease ended, or never opened (its app died, its port couldn't be
 * published): `preview.closed` with reason `failed`, once per preview of the lease. It is
 * recorded for one whose opening never landed too, so the timeline says why the run has no
 * preview, and that opening, should it arrive after all, opens nothing.
 */
export function onPreviewClosed(
  m: DecisionContext,
  cmd: Extract<RunCommand, { type: "preview_closed" }>,
) {
  leased(m, cmd.stage, cmd.leaseId, "its preview's close");
  const failed = m.s.failedPreviews?.[cmd.leaseId] ?? [];
  if (parsePreviewId(cmd.previewId)?.leaseId !== cmd.leaseId || failed.includes(cmd.previewId))
    return;
  // An open preview's failure is always recorded; one that never opened counts against the
  // lease's few, like an opening.
  const open = openPreviews(m.s, cmd.leaseId);
  if (
    !open.some((p) => p.previewId === cmd.previewId) &&
    open.length + failed.length >= LEASE_PREVIEWS
  )
    return;
  const detail = typeof cmd.detail === "string" ? cmd.detail.trim().slice(0, 500) : "";
  emit(m, "preview.closed", {
    runId: m.s.runId,
    stage: cmd.stage,
    previewId: cmd.previewId,
    reason: "failed",
    ...(detail === "" ? {} : { detail }),
  });
}
