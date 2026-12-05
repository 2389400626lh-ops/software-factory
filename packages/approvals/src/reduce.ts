import type {
  Actor,
  ApprovalAutoApprovedPayload,
  ApprovalCarriedOverPayload,
  ApprovalDecidedPayload,
  ApprovalEscalatedPayload,
  ApprovalExpiredPayload,
  ApprovalInvalidatedPayload,
  ApprovalPolicySpec,
  ApprovalReminderSentPayload,
  ApprovalRequestedPayload,
  ApprovalSatisfiedPayload,
  EffectFencedPayload,
} from "@agentrail/contracts";
import { fencedHumanFallback } from "@agentrail/contracts";
import type { ApprovalState } from "@agentrail/workflow";
import {
  approvalTimers,
  DEFAULT_DECISIONS,
  type DetailedApprovalOpened,
  effectiveExclusions,
  escalate,
} from "./policies.ts";

type Fact<T extends string, P> = {
  type: T;
  payload: P;
  actor: Actor;
  /** RFC 3339, from the envelope. */
  occurredAt: string;
};

/** The approval.* catalog events, as much of the envelope as the fold reads. */
export type ApprovalEvent =
  | Fact<"approval.requested", ApprovalRequestedPayload>
  | Fact<"effect.fenced", EffectFencedPayload>
  | Fact<"approval.decided", ApprovalDecidedPayload>
  | Fact<"approval.auto_approved", ApprovalAutoApprovedPayload>
  | Fact<"approval.satisfied", ApprovalSatisfiedPayload>
  | Fact<"approval.invalidated", ApprovalInvalidatedPayload>
  | Fact<"approval.carried_over", ApprovalCarriedOverPayload>
  | Fact<"approval.reminder_sent", ApprovalReminderSentPayload>
  | Fact<"approval.escalated", ApprovalEscalatedPayload>
  | Fact<"approval.expired", ApprovalExpiredPayload>;

export type ReduceOptions = {
  /**
   * The policy the approval was opened under. `approval.requested` can't record the policy's
   * exclusions, offered decisions, channels, order, requirements or timers; with the policy the fold restores
   * them, so `decide` enforces the same rules on a replayed state as on a fresh one.
   */
  policy?: ApprovalPolicySpec;
};

function time(rfc3339: string): number {
  const ms = Date.parse(rfc3339);
  return Number.isNaN(ms) ? 0 : ms;
}

function requested(
  event: Fact<"approval.requested", ApprovalRequestedPayload>,
  policy: ApprovalPolicySpec | undefined,
): ApprovalState {
  const p = event.payload;
  const opened: DetailedApprovalOpened = {
    quorum: p.quorum.map((g) => ({
      group: g.group,
      required: g.required,
      eligible: g.eligible ?? [],
    })),
    excluded: p.excluded ?? [],
    timers: [],
  };
  if (p.expiresAt !== undefined) opened.expiresAt = time(p.expiresAt);
  if (policy) {
    opened.exclude = effectiveExclusions(policy.exclude);
    opened.decisions = [...(policy.decisions ?? DEFAULT_DECISIONS)];
    opened.order = policy.order ?? "any";
    if (policy.channels) opened.channels = [...policy.channels];
    if (policy.require) opened.require = { ...policy.require };
    const timing = approvalTimers(policy.timeout, time(event.occurredAt));
    if (timing.ok) opened.timers = timing.value.timers;
  }
  return { approvalId: p.approvalId, bindsTo: p.bindsTo, opened, decisions: [], status: "open" };
}

/**
 * Folds one approval's `approval.*` events into its state. Events for other approvals and other
 * event types are skipped; the first `approval.requested` names the approval. Returns null until
 * the approval has been requested.
 */
export function reduceApproval(
  events: Iterable<{ type: string; payload: unknown; actor: Actor; occurredAt: string }>,
  options: ReduceOptions = {},
): ApprovalState | null {
  let state: ApprovalState | null = null;
  for (const raw of events) {
    if (!raw.type.startsWith("approval.") && raw.type !== "effect.fenced") continue;
    const event = raw as ApprovalEvent;
    if (event.type === "approval.requested") {
      if (!state) state = requested(event, options.policy);
      continue;
    }
    if (!state || event.payload.approvalId !== state.approvalId) continue;
    state = apply(state, event);
  }
  return state;
}

function apply(
  state: ApprovalState,
  event: Exclude<ApprovalEvent, { type: "approval.requested" }>,
): ApprovalState {
  const open = state.status === "open";
  switch (event.type) {
    case "approval.decided": {
      if (!open || event.actor.kind !== "user") return state;
      const p = event.payload;
      const decision: ApprovalState["decisions"][number] = {
        actor: { kind: "user", id: event.actor.id },
        decision: p.decision,
        channel: p.channel,
        at: time(event.occurredAt),
      };
      if (p.group !== undefined) decision.group = p.group;
      if (p.comment !== undefined) decision.comment = p.comment;
      const next = { ...state, decisions: [...state.decisions, decision] };
      if (p.decision === "request_changes")
        return { ...next, status: "changes_requested" as const };
      if (p.decision === "reject") return { ...next, status: "rejected" as const };
      return next;
    }
    case "effect.fenced":
      return { ...state, status: "invalidated", fallback: fencedHumanFallback(event.payload) };
    case "approval.auto_approved":
      return open &&
        event.payload.authority?.mode === "auto" &&
        event.payload.authority.shadowPrediction.wouldAutoApprove &&
        !event.payload.authority.shadowPrediction.vetoes.length
        ? { ...state, status: "satisfied" }
        : state;
    case "approval.satisfied":
      if (!state.decisions.length) return state;
      return open ? { ...state, status: "satisfied" as const } : state;
    case "approval.invalidated":
      return { ...state, status: "invalidated" as const };
    case "approval.carried_over": {
      const { from, to } = event.payload;
      return {
        ...state,
        bindsTo: state.bindsTo.map((b) => (b.name === from.name && b.hash === from.hash ? to : b)),
      };
    }
    case "approval.escalated":
      return open ? escalate(state, event.payload.to) : state;
    case "approval.expired":
      return open
        ? { ...state, status: event.payload.outcome === "rejected" ? "rejected" : "expired" }
        : state;
    case "approval.reminder_sent":
      return state;
  }
}
