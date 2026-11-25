import type {
  ApprovalChannel,
  ApprovalView,
  ArtifactManifest,
  ArtifactView,
  CostEstimate,
  Decision,
  Principal,
  QuorumProgress,
} from "@agentrail/contracts";
import { isRecord } from "./requests.ts";

export type ApprovalState = {
  view: Omit<ApprovalView, "viewer" | "rules">;
  requestedAt: string;
  groups: Map<string, string | undefined>;
  /** People `approval.escalated` added to every group, in the order they were added. */
  escalated: Principal[];
};

/**
 * What the run's pinned approval policy asks of a decision, as the engine enforces it
 * (packages/workflow `decideApproval`): a written reason, the decisions it offers, the channels it
 * accepts and the quorum order. Read from the pinned configuration, which `approval.requested`
 * names by policy only.
 */
export type PolicyRules = {
  reason: boolean;
  viewArtifact: boolean;
  decisions: Decision[];
  channels?: ApprovalChannel[];
  order: "any" | "sequential";
};

/** What else decides the viewer's rights: the pinned policy's rules and the run's requester. */
export type ViewContext = { rules?: PolicyRules | undefined; requester?: Principal | undefined };

/** The engine's default when a policy names no decisions. */
const DEFAULT_DECISIONS: Decision[] = ["approve", "request_changes", "reject"];
const DECISIONS = new Set<string>(["approve", "request_changes", "edit", "reject", "respond"]);
const CHANNELS = new Set<string>(["web", "github_review", "slack", "teams", "mobile_push"]);
/** The decisions the web app can send (`decide`'s wire shape). */
const WEB_DECISIONS = new Set<string>(["approve", "request_changes", "reject"]);

/**
 * A pinned `ApprovalPolicySpec`'s rules, checked at the edge: undefined when `spec` isn't a policy.
 * Unknown decisions and channels are dropped; a malformed list is treated as absent.
 */
export function rulesOf(spec: unknown): PolicyRules | undefined {
  if (!isRecord(spec)) return undefined;
  const list = <T extends string>(value: unknown, known: Set<string>): T[] | undefined =>
    Array.isArray(value) && value.every((v) => typeof v === "string")
      ? (value.filter((v) => known.has(v)) as T[])
      : undefined;
  const require = isRecord(spec.require) ? spec.require : {};
  const channels = list<ApprovalChannel>(spec.channels, CHANNELS);
  return {
    reason: require.reason === true,
    viewArtifact: require.view_artifact === true,
    decisions: list<Decision>(spec.decisions, DECISIONS) ?? [...DEFAULT_DECISIONS],
    ...(channels ? { channels } : {}),
    order: spec.order === "sequential" ? "sequential" : "any",
  };
}

/** `ApprovalView.rules`: what the web app collects before it sends a decision. */
export function viewRules(rules: PolicyRules): NonNullable<ApprovalView["rules"]> {
  return {
    reason: rules.reason,
    decisions: [...rules.decisions],
    ...(rules.channels ? { channels: [...rules.channels] } : {}),
  };
}

export const samePrincipal = (a: Principal, b: Principal) => a.kind === b.kind && a.id === b.id;

/** The engine's account identity: a user and a bot with the same login are one account. */
const accountKey = (p: Principal) =>
  `${p.kind === "user" || p.kind === "bot" ? "account" : p.kind}:${p.id.toLowerCase()}`;
export const sameAccount = (a: Principal, b: Principal) => accountKey(a) === accountKey(b);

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

/**
 * `approval.escalated`: the timeout ladder's people may decide too. Every group gains them, never
 * an excluded party (the engine's rule, packages/workflow `state.ts`). Only while open.
 */
export function escalateApproval(approval: ApprovalState, to: readonly Principal[]) {
  if (approval.view.status !== "open") return;
  const barred = new Set(approval.view.excluded.map(accountKey));
  const added = to.filter((p) => p.kind === "user" && !barred.has(accountKey(p)));
  for (const p of added) {
    if (!approval.escalated.some((x) => samePrincipal(x, p))) approval.escalated.push(p);
    for (const q of approval.view.quorum)
      if (!q.eligible.some((x) => samePrincipal(x, p))) q.eligible.push(p);
  }
}

export function approvalView(
  approval: ApprovalState,
  viewer: Principal,
  now: number,
  context: ViewContext = {},
): ApprovalView {
  const view = approval.view;
  const { rules, requester } = context;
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
  const quorum = view.quorum.map((q) => ({
    ...q,
    eligible: [...q.eligible],
    approvals: counts.get(q.group) ?? 0,
  }));
  const excluded = view.excluded.some((p) => samePrincipal(p, viewer));
  const eligible = quorum.some((q) => eligibleIn(approval, q.group, viewer));
  const decided = hasDecision(approval, viewer);
  // The engine refuses a decision through a channel the policy doesn't accept, and one it doesn't
  // offer (`invalid_decision`), before separation of duties.
  const web = !rules?.channels || rules.channels.includes("web");
  const offered = rules ? rules.decisions.filter((d) => WEB_DECISIONS.has(d)) : DEFAULT_DECISIONS;
  // Sequential quorum: only the first group still short of its count is being asked.
  const current =
    rules?.order === "sequential" ? quorum.find((q) => q.approvals < q.required) : undefined;
  const asked = !current || eligibleIn(approval, current.group, viewer);
  const rights: ApprovalView["viewer"] =
    status === "invalidated"
      ? { canDecide: false, refusal: "stale_binding" }
      : status !== "open" || decided
        ? { canDecide: false, refusal: "already_decided" }
        : !web || offered.length === 0
          ? { canDecide: false, refusal: "invalid_decision" }
          : excluded
            ? { canDecide: false, refusal: "separation_of_duties" }
            : eligible && asked && viewer.kind === "user"
              ? { canDecide: true }
              : { canDecide: false, refusal: "not_eligible" };
  // The requester may withdraw their own request: a `reject` with a reason, which separation of
  // duties allows them (it can't satisfy anything). It goes through the same channel and offer
  // checks as any decision.
  if (
    status === "open" &&
    !decided &&
    web &&
    offered.includes("reject") &&
    requester !== undefined &&
    viewer.kind === "user" &&
    sameAccount(viewer, requester)
  )
    rights.canWithdraw = true;
  return {
    ...view,
    excluded: [...view.excluded],
    status,
    quorum,
    viewer: rights,
    ...(rules ? { rules: viewRules(rules) } : {}),
  };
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
