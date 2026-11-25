/**
 * Approval safety rules (docs/architecture-plan.md §2.3, §5.5), as pure functions.
 *
 * - An approval binds to an artifact hash. A new version strikes it out, unless the new version is
 *   a rebase that applied cleanly and kept the change's `git patch-id`; then it carries over, and
 *   the gates still re-run on the new base. Both conditions, as the server's run machine checks
 *   them (§5.5 "Rebases and approvals"): a rebase that needed conflict resolution clears the
 *   approval even when the patch-id happens to match.
 * - Separation of duties: the requester, the person who started the run, the agent and the last
 *   pusher can't approve.
 * - Friction scales with risk: low is one click; medium requires the diff to have been opened;
 *   high also needs a typed reason and a second approver, on the web only.
 *
 * The fixture client re-checks every decision with these functions, the way the Phase 1 server
 * must; the UI uses the same functions to explain why a button is disabled.
 */
import type {
  ApprovalPolicy,
  ApprovalRecord,
  ArtifactRef,
  ExclusionRule,
  GateEvidence,
  Principal,
  RiskTier,
  RunDetail,
  RunSummary,
} from "./types.ts";

export type Binding = "current" | "carried_over" | "stale";

type Bound = Pick<ArtifactRef, "hash" | "carriedFrom">;

/** Is this approval still about the artifact as it is now? */
export function bindingOf(
  approval: Pick<ApprovalRecord, "artifactHash">,
  artifact: Bound,
): Binding {
  if (approval.artifactHash === artifact.hash) return "current";
  if (artifact.carriedFrom?.includes(approval.artifactHash)) return "carried_over";
  return "stale";
}

/**
 * Do approvals of `prev` carry over to `next`? Only when `next` is a rebase of `prev` that applied
 * cleanly and kept the patch-id. Mirrors the server's rule in packages/runs (the `rebase` action).
 */
export function carriesOver(
  prev: Pick<ArtifactRef, "hash" | "patchId">,
  next: Pick<ArtifactRef, "hash" | "patchId" | "rebase">,
): boolean {
  return (
    next.hash !== prev.hash &&
    next.rebase !== undefined &&
    next.rebase.clean &&
    next.rebase.fromHash === prev.hash &&
    prev.patchId !== undefined &&
    prev.patchId === next.patchId
  );
}

/** The next artifact version, with the hashes whose approvals still count for it. */
export function nextArtifact(prev: ArtifactRef | undefined, next: ArtifactRef): ArtifactRef {
  const { carriedFrom: _ignored, ...rest } = next;
  if (prev === undefined || !carriesOver(prev, next)) return rest;
  return { ...rest, carriedFrom: [...(prev.carriedFrom ?? []), prev.hash] };
}

/** Why an approval still counts or no longer does, in one line for the decision view. */
export function explainBinding(
  approval: Pick<ApprovalRecord, "artifactHash">,
  artifact: Pick<ArtifactRef, "hash" | "carriedFrom" | "rebase" | "patchId">,
): string {
  switch (bindingOf(approval, artifact)) {
    case "current":
      return "on this version";
    case "carried_over":
      return "carried over: the rebase applied cleanly and the patch-id is unchanged; gates re-ran on the new base";
    case "stale":
      if (artifact.rebase && !artifact.rebase.clean)
        return "stale: the rebase didn't apply cleanly, so the approval doesn't carry over";
      if (artifact.rebase) return "stale: the patch-id changed in the rebase";
      return "stale: made on an earlier version";
  }
}

export const countsTowardQuorum = (b: Binding): boolean => b !== "stale";

export type Channel = ApprovalRecord["channel"];

export type Friction = {
  tier: RiskTier;
  /** Approve straight from a list row or a chat card */
  oneClick: boolean;
  /** The diff of this exact artifact version must have been opened first */
  requireDiffOpened: boolean;
  /** A typed reason is recorded with the approval */
  requireReason: boolean;
  minReasonLength: number;
  /** Approvals needed at least, whatever the policy says */
  minApprovers: number;
  channels: readonly Channel[];
};

const FRICTION: Record<RiskTier, Friction> = {
  low: {
    tier: "low",
    oneClick: true,
    requireDiffOpened: false,
    requireReason: false,
    minReasonLength: 0,
    minApprovers: 1,
    channels: ["web", "slack", "github", "mobile"],
  },
  medium: {
    tier: "medium",
    oneClick: false,
    requireDiffOpened: true,
    requireReason: false,
    minReasonLength: 0,
    minApprovers: 1,
    channels: ["web", "github"],
  },
  high: {
    tier: "high",
    oneClick: false,
    requireDiffOpened: true,
    requireReason: true,
    minReasonLength: 10,
    minApprovers: 2,
    channels: ["web"],
  },
};

/** An unclassified run gets the strictest friction: nothing is approved on a guess. */
export const frictionFor = (tier: RiskTier | undefined): Friction => FRICTION[tier ?? "high"];

/** A one-line description of the friction for a tier, for the decision view footer. */
export function describeFriction(tier: RiskTier | undefined): string {
  switch (tier) {
    case undefined:
      return "Risk not classified: treated as high. Open the diff, type a reason, and a second person must approve (web only)";
    case "low":
      return "Low risk: one click";
    case "medium":
      return "Medium risk: open the diff first";
    case "high":
      return "High risk: open the diff, type a reason, and a second person must approve (web only)";
  }
}

type Parties = Pick<RunSummary, "requesterId" | "startedById" | "lastPusherId">;

/** Which separation-of-duties rule keeps this person from approving, if any. */
export function exclusionFor(
  user: Pick<Principal, "id" | "kind">,
  run: Parties,
  policy: Pick<ApprovalPolicy, "exclude">,
): ExclusionRule | null {
  const rules = policy.exclude;
  if (rules.includes("agent") && user.kind === "agent") return "agent";
  if (rules.includes("requester") && user.id === run.requesterId) return "requester";
  if (rules.includes("run_starter") && user.id === run.startedById) return "run_starter";
  if (
    rules.includes("last_pusher") &&
    run.lastPusherId !== undefined &&
    user.id === run.lastPusherId
  )
    return "last_pusher";
  return null;
}

const EXCLUSION_TEXT: Record<ExclusionRule, string> = {
  requester: "You requested this work, so you can't approve it",
  run_starter: "You started this run, so you can't approve it",
  agent: "Agents can't approve",
  last_pusher: "You pushed the last change, so you can't approve it",
};

export type QuorumStatus = {
  have: number;
  need: number;
  approverIds: string[];
  complete: boolean;
};

/** Approvals that still count: current or carried over, by distinct eligible, non-excluded people. */
export function quorumStatus(
  run: Parties & Pick<RunSummary, "risk">,
  policy: ApprovalPolicy,
  approvals: readonly ApprovalRecord[],
  artifact: Bound,
  people: ReadonlyMap<string, Pick<Principal, "id" | "kind">>,
): QuorumStatus {
  const need = Math.max(policy.required, frictionFor(run.risk).minApprovers);
  const ids = new Set<string>();
  for (const a of latestDecisions(approvals)) {
    if (a.decision !== "approve") continue;
    if (!countsTowardQuorum(bindingOf(a, artifact))) continue;
    if (!policy.eligible.includes(a.approverId)) continue;
    const person = people.get(a.approverId) ?? { id: a.approverId, kind: "user" as const };
    if (exclusionFor(person, run, policy) !== null) continue;
    ids.add(a.approverId);
  }
  const approverIds = [...ids];
  return { have: approverIds.length, need, approverIds, complete: approverIds.length >= need };
}

/** Each person's latest decision only; an approve followed by request_changes no longer counts. */
export function latestDecisions(approvals: readonly ApprovalRecord[]): ApprovalRecord[] {
  const byPerson = new Map<string, ApprovalRecord>();
  for (const a of approvals) {
    const prev = byPerson.get(a.approverId);
    if (prev === undefined || a.at >= prev.at) byPerson.set(a.approverId, a);
  }
  return [...byPerson.values()];
}

const MANDATORY = new Set(["soft_mandatory", "hard_mandatory"]);

/** Gate results for this artifact version only; older results stop counting (§5.5). */
export const currentEvidence = (evidence: readonly GateEvidence[], hash: string): GateEvidence[] =>
  evidence.filter((e) => e.artifactHash === hash);

/** Every mandatory gate passed (or was waived) on this exact version. */
export function mandatoryGatesPass(evidence: readonly GateEvidence[], hash: string): boolean {
  const current = currentEvidence(evidence, hash);
  const mandatory = current.filter((e) => MANDATORY.has(e.enforcement));
  return (
    mandatory.length > 0 && mandatory.every((e) => e.result === "pass" || e.result === "waived")
  );
}

export type ApprovalBlockerCode =
  | "not_awaiting_approval"
  | "no_artifact"
  | "artifact_changed"
  | "excluded"
  | "not_eligible"
  | "already_approved"
  | "gates_not_passing"
  | "diff_not_opened"
  | "reason_required"
  | "channel_not_allowed";

export type ApprovalBlocker = { code: ApprovalBlockerCode; message: string };

export type ApprovalCheck = { ok: true } | { ok: false; blockers: ApprovalBlocker[] };

export type ApprovalInput = {
  user: Pick<Principal, "id" | "kind">;
  run: Pick<
    RunDetail,
    | "state"
    | "risk"
    | "requesterId"
    | "startedById"
    | "lastPusherId"
    | "artifact"
    | "policy"
    | "approvals"
    | "evidence"
  >;
  /** The hash the person was looking at when they pressed Approve */
  seenHash: string | undefined;
  /** Artifact hashes whose diff this person has opened */
  diffOpenedHashes: readonly string[];
  reason?: string;
  channel: Channel;
};

/** Can this person approve this artifact version right now? Lists every reason they can't. */
export function checkApproval(input: ApprovalInput): ApprovalCheck {
  const { user, run, seenHash, diffOpenedHashes, channel } = input;
  const blockers: ApprovalBlocker[] = [];
  const artifact = run.artifact;
  const policy = run.policy;
  const friction = frictionFor(run.risk);

  if (run.state !== "awaiting_approval") {
    blockers.push({
      code: "not_awaiting_approval",
      message: "This run isn't waiting for approval",
    });
  }
  if (artifact === undefined || policy === undefined) {
    blockers.push({ code: "no_artifact", message: "There is no artifact to approve yet" });
    return { ok: false, blockers };
  }
  if (seenHash !== artifact.hash) {
    blockers.push({
      code: "artifact_changed",
      message: "The artifact changed since you loaded it; review the new version",
    });
  }
  const excluded = exclusionFor(user, run, policy);
  if (excluded !== null) {
    blockers.push({ code: "excluded", message: EXCLUSION_TEXT[excluded] });
  } else if (!policy.eligible.includes(user.id)) {
    blockers.push({ code: "not_eligible", message: `Only ${policy.groupLabel} can approve this` });
  }
  const mine = latestDecisions(run.approvals).find((a) => a.approverId === user.id);
  if (mine?.decision === "approve" && bindingOf(mine, artifact) !== "stale") {
    blockers.push({ code: "already_approved", message: "You already approved this version" });
  }
  if (!mandatoryGatesPass(run.evidence, artifact.hash)) {
    blockers.push({
      code: "gates_not_passing",
      message: "A mandatory gate hasn't passed on this version",
    });
  }
  if (friction.requireDiffOpened && !diffOpenedHashes.includes(artifact.hash)) {
    blockers.push({
      code: "diff_not_opened",
      message: `${capital(friction.tier)} risk: open the diff of this version first`,
    });
  }
  if (friction.requireReason && (input.reason ?? "").trim().length < friction.minReasonLength) {
    blockers.push({
      code: "reason_required",
      message: `High risk: type a reason (at least ${friction.minReasonLength} characters)`,
    });
  }
  if (!friction.channels.includes(channel)) {
    blockers.push({
      code: "channel_not_allowed",
      message: `${capital(friction.tier)}-risk approvals can't be given from ${channel}`,
    });
  }
  return blockers.length === 0 ? { ok: true } : { ok: false, blockers };
}

/**
 * Blockers that the person can clear on the decision screen itself (open the diff, type a reason).
 * The rest mean "you can't approve this", and the button should say why instead of offering steps.
 */
export const RESOLVABLE: ReadonlySet<ApprovalBlockerCode> = new Set([
  "diff_not_opened",
  "reason_required",
  "artifact_changed",
]);

export function hardBlockers(check: ApprovalCheck): ApprovalBlocker[] {
  return check.ok ? [] : check.blockers.filter((b) => !RESOLVABLE.has(b.code));
}

/** People whose own approval of an earlier version no longer counts: the "Changed since you approved" list. */
export function staleApprovers(approvals: readonly ApprovalRecord[], artifact: Bound): string[] {
  return latestDecisions(approvals)
    .filter((a) => a.decision === "approve" && bindingOf(a, artifact) === "stale")
    .map((a) => a.approverId);
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
