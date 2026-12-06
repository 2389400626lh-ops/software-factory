/**
 * The New work item form as pure state: the request the form stands for, and whether it may be
 * submitted. The estimate is shown before anything starts, so Submit waits for an estimate of
 * exactly the request on screen (or for the server to say it has none).
 */
import type { CostEstimate, QuickCommandView, WorkItemCreateRequest } from "@agentrail/contracts";
import type { Availability } from "./decisions.ts";

export type WorkItemDraft = {
  title: string;
  body: string;
  /** "owner/name"; empty: the factory's only repository */
  repo: string;
  /** Comma-separated */
  labels: string;
  /** Empty: the default workflow for web requests */
  workflow: string;
};

export const EMPTY_DRAFT: WorkItemDraft = {
  title: "",
  body: "",
  repo: "",
  labels: "",
  workflow: "",
};

export type EstimateState =
  | { status: "none" }
  | { status: "loading"; forKey: string }
  | { status: "ready"; forKey: string; estimate: CostEstimate }
  | { status: "failed"; forKey: string; error: string };

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** The request the form stands for: trimmed, with empty optional fields left out. */
export function requestOf(d: WorkItemDraft): WorkItemCreateRequest {
  const labels = d.labels
    .split(",")
    .map((l) => l.trim())
    .filter((l, i, all) => l !== "" && all.indexOf(l) === i);
  return {
    title: d.title.trim(),
    ...(d.body.trim() ? { body: d.body.trim() } : {}),
    ...(d.repo.trim() ? { repo: d.repo.trim() } : {}),
    ...(labels.length > 0 ? { labels } : {}),
    ...(d.workflow.trim() ? { workflow: d.workflow.trim() } : {}),
  };
}

/** Identifies a request, so an estimate is only ever shown for the request it was made for. */
export const requestKey = (d: WorkItemDraft): string => JSON.stringify(requestOf(d));

/** What is wrong with the form, field by field. */
export function draftErrors(d: WorkItemDraft): Partial<Record<keyof WorkItemDraft, string>> {
  const out: Partial<Record<keyof WorkItemDraft, string>> = {};
  if (d.title.trim().length === 0) out.title = "Say what you want done, in one line";
  else if (d.title.trim().length > 200) out.title = "Keep the title under 200 characters";
  if (d.repo.trim() !== "" && !REPO.test(d.repo.trim()))
    out.repo = "Write the repository as owner/name";
  return out;
}

export function canEstimate(d: WorkItemDraft): Availability {
  const first = Object.values(draftErrors(d))[0];
  return first ? { enabled: false, reason: first } : { enabled: true };
}

/** The estimate for the request on screen, if there is one (a stale one doesn't count). */
export function currentEstimate(d: WorkItemDraft, e: EstimateState): EstimateState {
  return e.status !== "none" && e.forKey === requestKey(d) ? e : { status: "none" };
}

export function canSubmit(d: WorkItemDraft, e: EstimateState): Availability {
  const valid = canEstimate(d);
  if (!valid.enabled) return valid;
  const now = currentEstimate(d, e);
  if (now.status === "none")
    return { enabled: false, reason: "See the cost estimate first: nothing starts before you do" };
  if (now.status === "loading") return { enabled: false, reason: "Estimating…" };
  return { enabled: true };
}

/** Applies a repo-declared quick command preset onto a work item draft. */
export function applyQuickCommand(
  current: WorkItemDraft,
  cmd: QuickCommandView,
  allowedWorkflows?: readonly string[],
): WorkItemDraft {
  const workflow =
    cmd.workflow && (!allowedWorkflows || allowedWorkflows.includes(cmd.workflow))
      ? cmd.workflow
      : current.workflow;
  return {
    ...current,
    title: cmd.titleTemplate?.trim() ? cmd.titleTemplate : cmd.label,
    body: cmd.prompt,
    labels: cmd.labels && cmd.labels.length > 0 ? cmd.labels.join(", ") : current.labels,
    workflow,
  };
}
