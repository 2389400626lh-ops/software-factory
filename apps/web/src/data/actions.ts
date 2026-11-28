/**
 * The UI's run actions and decisions as the API's `RunActionRequest` (packages/contracts/src/api.ts),
 * and the server's refusal codes as sentences a person can act on. Pure: the HTTP client and the
 * demo backend both go through here, so a decision is sent the same way wherever it lands.
 */
import type { ActionRefusal, Binding, RunActionRequest } from "@agentrail/contracts";
import type { DecideInput, Result, RunAction } from "./client.ts";

/** Each refusal code (HTTP 409), said plainly. */
export const REFUSAL_TEXT: Record<ActionRefusal, string> = {
  not_eligible: "You aren't an approver for this, so you can't decide it",
  stale_binding:
    "This changed since you loaded it. Reload and look at the current version before deciding",
  not_applicable: "The run isn't in a state where this applies any more",
  already_decided: "This approval already has your decision, or it is closed",
  invalid_decision: "This approval doesn't accept that decision here",
  reason_required: "Write a reason first (at least 10 characters)",
  separation_of_duties:
    "Separation of duties: the requester, the agent and the last pusher can't decide this",
};

const REFUSALS = new Set<string>(Object.keys(REFUSAL_TEXT));

export const isRefusal = (code: unknown): code is ActionRefusal =>
  typeof code === "string" && REFUSALS.has(code);

/** The sentence for a refusal; the server's own text follows when it adds something. */
export function refusalMessage(code: ActionRefusal, serverText?: string): string {
  const text = REFUSAL_TEXT[code];
  const extra = serverText?.trim();
  if (!extra || extra === code || text.toLowerCase().includes(extra.toLowerCase())) return text;
  return `${text} (${extra})`;
}

export const refused = (code: ActionRefusal, serverText?: string): Result<never> => ({
  ok: false,
  error: refusalMessage(code, serverText),
  code,
});

/** Actions the API has no request for (they stay demo-only until the server grows them). */
export const UNSUPPORTED_BY_API: ReadonlySet<RunAction["kind"]> = new Set<RunAction["kind"]>([
  "take_over",
  "reroute",
  "connect",
  "pause",
  "resume",
]);

/** Every action kind an agent-run server (Milestone 1b) accepts, in the UI's names. */
export const API_ACTIONS: ReadonlySet<RunAction["kind"]> = new Set<RunAction["kind"]>([
  "rerun_gate",
  "answer",
  "guide",
  "retry",
  "cancel",
  "waive",
  "resolve_gate",
  "revert",
]);

export type Mapped = { ok: true; request: RunActionRequest } | { ok: false; error: string };

/**
 * A run action as the API takes it. An answer needs the question's id and a waiver the artifact
 * version, because every action carries what the person saw; without them nothing is sent.
 */
export function toActionRequest(action: RunAction): Mapped {
  switch (action.kind) {
    case "rerun_gate":
      return {
        ok: true,
        request:
          action.gate === undefined
            ? { kind: "rerun_gate" }
            : { kind: "rerun_gate", gate: action.gate },
      };
    case "answer":
      if (!action.questionId)
        return { ok: false, error: "Reload the run: the question to answer isn't known" };
      return {
        ok: true,
        request: { kind: "answer", questionId: action.questionId, text: action.text },
      };
    case "guide":
      return {
        ok: true,
        request: action.live
          ? { kind: "guide", message: action.text, live: action.live }
          : { kind: "guide", message: action.text },
      };
    case "retry":
      return {
        ok: true,
        request: {
          kind: "retry",
          ...(action.effect ? { effect: action.effect } : {}),
          ...(action.overBudget ? { overBudget: { reason: action.overBudget.reason } } : {}),
        },
      };
    case "cancel":
      return {
        ok: true,
        request: action.reason ? { kind: "cancel", reason: action.reason } : { kind: "cancel" },
      };
    case "waive":
      if (!action.artifactHash)
        return { ok: false, error: "Reload the run: the version to waive the gate on isn't known" };
      return {
        ok: true,
        request: {
          kind: "waive_gate",
          gate: action.gate,
          artifactHash: action.artifactHash,
          reason: action.reason,
        },
      };
    case "resolve_gate":
      return {
        ok: true,
        request: {
          kind: "resolve_gate",
          gate: action.gate,
          artifactHash: action.artifactHash,
          pass: action.pass,
          reason: action.reason,
        },
      };
    case "revert":
      return { ok: true, request: { kind: "revert", reason: action.reason } };
    case "take_over":
    case "reroute":
    case "connect":
    case "pause":
    case "resume":
      return { ok: false, error: `The factory server has no "${action.kind}" action yet` };
  }
}

/** A decision as the API takes it: the approval's id and the exact bindings the person was shown. */
export function toDecideRequest(input: DecideInput): Mapped {
  if (!input.approvalId || !input.bindsTo || input.bindsTo.length === 0)
    return {
      ok: false,
      error: "Reload the run: the approval and the version you are deciding on aren't known",
    };
  const bindsTo: Binding[] = input.bindsTo.map((b) => ({ name: b.name, hash: b.hash }));
  const comment = input.reason?.trim();
  const comments = (input.comments ?? []).filter((c) => c.text.trim().length > 0);
  return {
    ok: true,
    request: {
      kind: "decide",
      approvalId: input.approvalId,
      decision: input.decision,
      bindsTo,
      ...(comment ? { comment } : {}),
      ...(comments.length > 0 ? { comments } : {}),
    },
  };
}
