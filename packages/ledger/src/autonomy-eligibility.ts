import type {
  AuditQueueEntry,
  AuthorityFence,
  AutonomyCohort,
  AutonomyFields,
  AutonomyFloors,
  AutonomyScope,
  BehavioralConfig,
  Bindings,
  DecisionAuthoritySnapshot,
  Sha256,
  ShadowPrediction,
} from "@agentrail/contracts";
import { autonomyScopeKey, meetsAutonomyFloors } from "@agentrail/contracts";

export type AutonomyPolicy = {
  scope: Omit<AutonomyScope, "behavioralConfigDigest">;
  behavior: BehavioralConfig;
  workflow: string;
  /** Verified coordinator writer lineage, including predecessors after failover. */
  authorityNodes: string[];
  settings?: AutonomyFields;
  floor?: AutonomyFloors;
};
export type AutonomyDigest = (value: unknown) => Sha256;

export type ApprovalPair = {
  approvalId: string;
  bindsTo: Bindings;
  predicted: boolean;
  votes: string[];
  excludedUsers: string[];
  disposition?: "declined" | "approved";
  landedAt?: number;
  invalid?: boolean;
  ambiguous?: boolean;
};

export type AutonomyState = {
  fence: AuthorityFence;
  cutoffSeq: number;
  evaluatedAt: string;
  pairs: Record<string, ApprovalPair>;
  linkedRuns: Record<string, boolean>;
  reverted: Record<string, number>;
  through: Record<string, number>;
  sampledRuns: Record<string, boolean>;
  high: Record<string, number>;
  autoRequests: Record<string, { sampled: boolean; bindsTo: Bindings }>;
  effects: Record<
    string,
    {
      runId: string;
      approvalId: string;
      hash: string;
      effect: string;
      idempotencyKey: string;
      applied?: boolean;
      queued?: boolean;
    }
  >;
  audits: Record<string, AuditQueueEntry>;
  backlogPaused: boolean;
  teamSwitchActive: boolean;
  globalSwitchActive: boolean;
  eligible: boolean;
  cohort?: AutonomyCohort;
  /** Evidence and effective settings at the most recent authority transition. */
  transitionCohort?: AutonomyCohort;
  settings?: AutonomyFields;
};

export const tuple = (...parts: string[]) => JSON.stringify(parts);
export const observationMs = 14 * 86400000;

function maxAge(floor?: AutonomyFloors): number {
  const duration = floor?.audit_backlog_max_age ?? "";
  const units: Record<string, number> = {
    s: 1000,
    m: 60000,
    h: 3600000,
    d: 86400000,
    w: 604800000,
  };
  return Number(duration.slice(0, -1)) * (units[duration.slice(-1)] ?? Number.NaN);
}

export function validPolicy(policy: AutonomyPolicy): boolean {
  const { settings, floor, scope } = policy;
  return (
    !!settings &&
    !!floor &&
    meetsAutonomyFloors(settings, floor) &&
    Number.isSafeInteger(maxAge(floor)) &&
    maxAge(floor) > 0 &&
    (settings.mode === "auto" || settings.mode === "shadow") &&
    scope.riskTier !== "high" &&
    scope.taskClass !== "unclassified" &&
    !!settings.scope?.tiers.includes(scope.riskTier) &&
    (!settings.scope.classes || settings.scope.classes.includes(scope.taskClass))
  );
}

export function backlogExceeded(
  state: AutonomyState,
  floor: AutonomyFloors | undefined,
  at: number,
) {
  if (!floor) return false;
  const pending = Object.values(state.audits);
  return (
    pending.length > floor.audit_backlog_max_count ||
    pending.some((audit) => at - Date.parse(audit.enqueuedAt) > maxAge(floor))
  );
}

// Compare exact decimals. Converting a long policy literal to Number can permit equality.
function agrees(matches: number, runs: number, literal: string) {
  const strict = !literal.startsWith(">=");
  const [whole, fraction = ""] = literal
    .slice(strict ? 1 : 2)
    .trim()
    .split(".");
  const actual = BigInt(matches) * 10n ** BigInt(fraction.length);
  const required = BigInt(runs) * BigInt(whole + fraction);
  return strict ? actual > required : actual >= required;
}

/** Evaluate one ordered, recorded cut. The caller supplies the coordinator's canonical digest. */
export function evaluateAutonomy(
  state: AutonomyState,
  policy: AutonomyPolicy,
  digest: AutonomyDigest,
) {
  const settings = policy.settings;
  const limits = settings?.promote_when;
  if (
    autonomyScopeKey(policy.scope, policy.behavior, digest) !== state.fence.scopeKey ||
    !validPolicy(policy) ||
    !policy.floor ||
    !limits
  )
    return { eligible: false };
  const time = Date.parse(state.evaluatedAt);
  let eligibleRuns = 0,
    agreements = 0,
    excludedRuns = 0,
    reverts14d = 0,
    falsePositives = 0,
    highFindings = 0;
  let missing = false;
  const members = [];
  for (const [runKey, pair] of Object.entries(state.pairs).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  )) {
    const approved = pair.disposition === "approved";
    const revertedAt = state.reverted[runKey];
    if (
      pair.landedAt !== undefined &&
      revertedAt !== undefined &&
      revertedAt >= pair.landedAt &&
      revertedAt - pair.landedAt <= observationMs
    )
      reverts14d++;
    const mature = pair.landedAt !== undefined && time - pair.landedAt >= observationMs;
    if (pair.invalid || pair.ambiguous || !pair.disposition || (approved && !mature)) {
      excludedRuns++;
      if (
        !pair.invalid &&
        (pair.ambiguous || !pair.disposition || (approved && pair.landedAt === undefined))
      )
        missing = true;
      continue;
    }
    const high = state.high[runKey] ?? 0;
    members.push([runKey, pair, high]);
    eligibleRuns++;
    if (pair.predicted === approved) agreements++;
    if (pair.predicted && !approved) falsePositives++;
    highFindings += high;
  }
  const cohort: AutonomyCohort = {
    cutoffSeq: state.cutoffSeq,
    evaluatedAt: state.evaluatedAt,
    cohortDigest: digest({ scopeKey: state.fence.scopeKey, epoch: state.fence.epoch, members }),
    eligibleRuns,
    agreements,
    excludedRuns,
    reverts14d,
    falsePositives,
    highFindings,
    thresholds: policy.floor,
  };
  const eligible =
    settings?.mode === "auto" &&
    !missing &&
    !state.globalSwitchActive &&
    !state.teamSwitchActive &&
    !backlogExceeded(state, policy.floor, time) &&
    eligibleRuns >= limits.min_runs &&
    agrees(agreements, eligibleRuns, limits.human_agreement ?? "") &&
    reverts14d <= (limits.reverts_14d ?? -1) &&
    falsePositives === 0 &&
    highFindings === 0;
  return { eligible, cohort };
}

/** Read inside the writer transaction, after folding its clock/timer observation to this cut. */
export function decisionAuthoritySnapshot(
  state: AutonomyState,
  prediction: ShadowPrediction,
  cut: { cutoffSeq: number; evaluatedAt: string },
): DecisionAuthoritySnapshot {
  const current =
    cut.cutoffSeq === state.cutoffSeq &&
    Date.parse(cut.evaluatedAt) === Date.parse(state.evaluatedAt);
  const allowed =
    current &&
    !state.backlogPaused &&
    !state.teamSwitchActive &&
    !state.globalSwitchActive &&
    (state.fence.mode !== "auto" ||
      (state.eligible && prediction.wouldAutoApprove && prediction.vetoes.length === 0));
  return {
    ...state.fence,
    mode: allowed ? state.fence.mode : "approve",
    shadowPrediction: prediction,
  };
}
