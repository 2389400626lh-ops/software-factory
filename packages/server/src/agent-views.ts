import type {
  ApprovalView,
  ArtifactManifest,
  ArtifactView,
  CostEstimate,
  Principal,
  QuorumProgress,
} from "@agentrail/contracts";
import { isRecord } from "./requests.ts";

export type ApprovalState = {
  view: Omit<ApprovalView, "viewer">;
  requestedAt: string;
  groups: Map<string, string | undefined>;
};

export const samePrincipal = (a: Principal, b: Principal) => a.kind === b.kind && a.id === b.id;

function eligibleIn(approval: ApprovalState, group: string, person: Principal) {
  return (
    !approval.view.excluded.some((p) => samePrincipal(p, person)) &&
    approval.view.quorum.some(
      (q) => q.group === group && q.eligible.some((p) => samePrincipal(p, person)),
    )
  );
}

function hasDecision(approval: ApprovalState, person: Principal) {
  return approval.view.decisions.some(
    (d) => d.decision !== "respond" && samePrincipal(d.actor, person),
  );
}

export function approvalView(
  approval: ApprovalState,
  viewer: Principal,
  now: number,
): ApprovalView {
  const view = approval.view;
  const status =
    view.status === "open" && view.expiresAt && Date.parse(view.expiresAt) <= now
      ? "expired"
      : view.status;
  const counts = new Map<string, number>();
  for (const decision of view.decisions) {
    if (decision.decision !== "approve" && decision.decision !== "edit") continue;
    const actor = decision.actor;
    // Older events did not name a group. Credit the first eligible group in quorum order.
    const group =
      approval.groups.get(actor.id) ??
      view.quorum.find((q) => eligibleIn(approval, q.group, actor))?.group;
    if (group !== undefined && eligibleIn(approval, group, actor))
      counts.set(group, (counts.get(group) ?? 0) + 1);
  }
  const quorum = view.quorum.map((q) => ({ ...q, approvals: counts.get(q.group) ?? 0 }));
  const excluded = view.excluded.some((p) => samePrincipal(p, viewer));
  const eligible = quorum.some((q) => eligibleIn(approval, q.group, viewer));
  const rights: ApprovalView["viewer"] =
    status === "invalidated"
      ? { canDecide: false, refusal: "stale_binding" }
      : status !== "open" || hasDecision(approval, viewer)
        ? { canDecide: false, refusal: "already_decided" }
        : excluded
          ? { canDecide: false, refusal: "separation_of_duties" }
          : eligible && viewer.kind === "user"
            ? { canDecide: true }
            : { canDecide: false, refusal: "not_eligible" };
  return { ...view, status, quorum, viewer: rights };
}

export function quorumProgress(approval: ApprovalState, view: ApprovalView): QuorumProgress {
  const groups = view.quorum.map((q) => ({
    group: q.group,
    required: q.required,
    received: q.approvals,
  }));
  const eligible = new Map<string, Principal>();
  if (view.status === "open")
    for (const q of view.quorum)
      for (const p of q.eligible)
        if (p.kind === "user" && eligibleIn(approval, q.group, p) && !hasDecision(approval, p))
          eligible.set(p.id, p);
  return {
    groups,
    required: groups.reduce((n, q) => n + q.required, 0),
    received: groups.reduce((n, q) => n + Math.min(q.required, q.received), 0),
    eligible: [...eligible.values()],
  };
}

export function artifactView(manifest: ArtifactManifest): ArtifactView {
  const { name, type, hash, mediaType, producedBy, createdAt, git } = manifest;
  const ref = git?.branch;
  const baseSha = git?.baseCommit;
  const pullRequest = git?.pullRequest;
  return {
    name,
    type,
    hash,
    stage: producedBy.stage,
    createdAt,
    ...(mediaType === undefined ? {} : { mediaType }),
    ...(git && ref && baseSha
      ? {
          git: {
            repo: git.repo,
            ref: ref.startsWith("refs/") ? ref : `refs/heads/${ref}`,
            baseSha,
            headSha: git.commit,
          },
        }
      : {}),
    ...(pullRequest?.url
      ? { pullRequest: { number: pullRequest.number, url: pullRequest.url } }
      : {}),
  };
}

const nonnegative = (n: unknown): n is number =>
  typeof n === "number" && Number.isFinite(n) && n >= 0;

function estimateRange(value: unknown) {
  return isRecord(value) &&
    nonnegative(value.low) &&
    nonnegative(value.expected) &&
    nonnegative(value.high) &&
    value.low <= value.expected &&
    value.expected <= value.high
    ? { low: value.low, expected: value.expected, high: value.high }
    : undefined;
}

/** Until the catalog has a typed estimate, only copy valid estimate data from the run pin. */
export function readEstimate(value: unknown): CostEstimate | undefined {
  if (!isRecord(value) || !isRecord(value.basis) || !Array.isArray(value.byStage)) return;
  const usd = estimateRange(value.usd);
  const minutes = estimateRange(value.minutes);
  if (!usd || !minutes) return;
  const input = value.basis;
  let basis: CostEstimate["basis"];
  if (input.kind === "history" && nonnegative(input.runs) && Number.isInteger(input.runs)) {
    basis = {
      kind: "history",
      runs: input.runs,
      ...(typeof input.class === "string" ? { class: input.class } : {}),
    };
  } else if (input.kind === "prices" && typeof input.note === "string") {
    basis = { kind: "prices", note: input.note };
  } else return;
  const byStage: CostEstimate["byStage"] = [];
  for (const entry of value.byStage) {
    if (
      !isRecord(entry) ||
      typeof entry.stage !== "string" ||
      !nonnegative(entry.usd) ||
      !nonnegative(entry.minutes)
    )
      return;
    byStage.push({ stage: entry.stage, usd: entry.usd, minutes: entry.minutes });
  }
  return { usd, minutes, basis, byStage };
}

export type RecordedLimits = { usd?: number; wallMs?: number };

export function readLimits(value: unknown): RecordedLimits | undefined {
  if (!isRecord(value)) return;
  const usd = nonnegative(value.max_cost_usd) ? value.max_cost_usd : undefined;
  const minutes = nonnegative(value.max_minutes)
    ? value.max_minutes
    : nonnegative(value.max_hours)
      ? value.max_hours * 60
      : undefined;
  const wallMs = minutes === undefined ? undefined : minutes * 60_000;
  return {
    ...(usd === undefined ? {} : { usd }),
    ...(wallMs !== undefined && Number.isFinite(wallMs) ? { wallMs } : {}),
  };
}

export function budgetDetail(
  limits: RecordedLimits,
  usd: number,
  wallMs: number,
): string | undefined {
  if (limits.usd !== undefined && usd >= limits.usd)
    return `Cost limit reached ($${usd.toFixed(2)} of $${limits.usd.toFixed(2)}).`;
  if (limits.wallMs !== undefined && wallMs >= limits.wallMs)
    return `Time limit reached (${Math.round(wallMs / 60_000)} of ${limits.wallMs / 60_000} minutes).`;
}
