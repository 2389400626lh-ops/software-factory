/**
 * Maps the plan's states (§2.2 gate results, §2.4 run states and blocked reasons) onto the UI's
 * six semantic states. Colors live in src/styles/tokens.css; badge tones in src/theme/semantic.ts.
 */
import type {
  BlockedReason,
  Enforcement,
  GateResult,
  RunState,
  SemanticState,
  StageState,
} from "./types.ts";

export function semanticOfRun(state: RunState): SemanticState {
  switch (state) {
    case "queued":
    case "provisioning":
    case "running":
    case "verifying":
    case "approved":
    case "applying":
    case "verifying_live":
      return "running";
    case "awaiting_approval":
    case "awaiting_input":
    case "paused":
    // A worker died: the factory runs the attempt again when one is free (not blocked on anyone)
    case "stalled":
    // A check failed after the merge: the revert pull request waits for people to review it
    case "rolling_back":
      return "waiting";
    case "blocked":
      return "blocked";
    case "succeeded":
      return "pass";
    case "failed":
    case "rejected":
    case "expired":
    case "rolled_back":
      return "fail";
    case "no_op":
    case "canceled":
      return "neutral";
  }
}

/** A gate's semantic state depends on its enforcement: a failing advisory gate warns, it doesn't fail. */
export function semanticOfGate(result: GateResult, enforcement: Enforcement): SemanticState {
  switch (result) {
    case "pass":
    case "waived":
      return "pass";
    case "running":
    case "pending":
      return "running";
    case "not_run":
      return "neutral";
    case "inconclusive":
      return "waiting";
    case "fail":
    case "error":
      if (enforcement === "advisory") return "waiting";
      if (enforcement === "shadow") return "neutral";
      return "fail";
  }
}

export function semanticOfStage(state: StageState): SemanticState {
  switch (state) {
    case "done":
      return "pass";
    case "running":
      return "running";
    case "waiting":
      return "waiting";
    case "failed":
      return "fail";
    case "pending":
    case "skipped":
      return "neutral";
  }
}

export const RUN_STATE_LABEL: Record<RunState, string> = {
  queued: "queued",
  provisioning: "provisioning",
  running: "running",
  verifying: "verifying",
  awaiting_approval: "awaiting approval",
  approved: "approved",
  applying: "applying",
  verifying_live: "verifying live",
  succeeded: "succeeded",
  awaiting_input: "awaiting input",
  paused: "paused",
  stalled: "stalled",
  blocked: "blocked",
  rolling_back: "rolling back",
  no_op: "no-op",
  rejected: "rejected",
  failed: "failed",
  expired: "expired",
  canceled: "canceled",
  rolled_back: "rolled back",
};

export type OwnerRole = "requester" | "workflow_maintainer" | "connection_admin" | "platform";

export type BlockedMeta = {
  label: string;
  /** Who owns getting it unblocked (§2.4, §5.5) */
  ownerRole: OwnerRole;
  /** The one primary action the Inbox row offers */
  action: { id: string; label: string };
  glyph: string;
};

export const BLOCKED: Record<BlockedReason, BlockedMeta> = {
  gate_failed: {
    label: "gate failed",
    ownerRole: "requester",
    action: { id: "guide", label: "Guide" },
    glyph: "✕",
  },
  gate_error: {
    label: "gate error",
    ownerRole: "workflow_maintainer",
    action: { id: "rerun_gate", label: "Re-run gate" },
    glyph: "⚠",
  },
  needs_connection: {
    label: "needs connection",
    ownerRole: "connection_admin",
    // Connected with `factory connect <server>` (the web Connect flow is P2-33), then checked again
    action: { id: "connect", label: "Connect, then check" },
    glyph: "⚑",
  },
  budget_exceeded: {
    label: "budget exceeded",
    ownerRole: "requester",
    action: { id: "raise_budget", label: "Raise budget" },
    glyph: "$",
  },
  no_capacity: {
    label: "no capacity",
    ownerRole: "platform",
    action: { id: "reroute", label: "Re-route" },
    glyph: "⏸",
  },
  waiting_on_dependency: {
    label: "waiting on dependency",
    ownerRole: "requester",
    action: { id: "open_dependency", label: "Open dependency" },
    glyph: "⧗",
  },
  policy_denied: {
    label: "policy denied",
    ownerRole: "requester",
    action: { id: "view_policy", label: "View policy" },
    glyph: "⛔",
  },
  conflict: {
    label: "path conflict",
    ownerRole: "requester",
    action: { id: "view_conflict", label: "View conflict" },
    glyph: "⇄",
  },
  outcome_unknown: {
    label: "outcome unknown",
    ownerRole: "workflow_maintainer",
    action: { id: "retry", label: "Check, then retry" },
    glyph: "?",
  },
};

/** Columns of the Runs board, left to right. */
export type BoardColumn = "queued" | "running" | "needs_human" | "blocked" | "applying" | "done";

export const BOARD_COLUMNS: { id: BoardColumn; label: string }[] = [
  { id: "queued", label: "Queued" },
  { id: "running", label: "Running" },
  { id: "needs_human", label: "Needs a person" },
  { id: "blocked", label: "Blocked" },
  { id: "applying", label: "Applying" },
  { id: "done", label: "Finished" },
];

export function boardColumnOf(state: RunState): BoardColumn {
  switch (state) {
    case "queued":
    case "provisioning":
      return "queued";
    case "running":
    case "verifying":
    case "paused":
    // Recovers on its own: the attempt runs again when a worker is free
    case "stalled":
      return "running";
    case "awaiting_approval":
    case "awaiting_input":
      return "needs_human";
    case "blocked":
      return "blocked";
    case "approved":
    case "applying":
    case "verifying_live":
    case "rolling_back":
      return "applying";
    default:
      return "done";
  }
}

export const isFinal = (s: RunState): boolean => boardColumnOf(s) === "done";
