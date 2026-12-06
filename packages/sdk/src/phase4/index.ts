import {
  API_PREFIX,
  type AuditQueueEntry,
  type AuthorityFence,
  type AutonomyCohort,
  type AutonomyScopeView,
  type CalibrationView,
  type DemoteAutonomyRequest,
  type EventId,
  type EvidenceCard,
  type ReplayComparisonView,
  type RunDetailResponse,
  type SetAutonomySwitchRequest,
  type SwitchReceipt,
  type SwitchTarget,
} from "@agentrail/contracts";
import { decodeResponse, readHttpResult } from "../hosted.ts";
import type { Result } from "../index.ts";

export type OperatorIndex = {
  operator: boolean;
  canControl: boolean;
  canControlFactory: boolean;
  canReadRestricted: boolean;
  factorySwitch?: { generation: number; enabled: boolean };
  scopes: { key: string; workflow: string; action: string; riskTier: string }[];
};
export type WorkflowEvidence = {
  runId: string;
  workflow: RunDetailResponse["run"]["workflow"];
  domain: string;
  title: string;
  restricted: boolean;
  cards: Pick<EvidenceCard, "evidenceHash" | "approving" | "gates" | "attachments">[];
  artifacts: { name: string; type: string; hash: string }[];
  receipts: { eventId: EventId; type: string; at: string; payload: unknown }[];
};
export type AutonomyOverview = Pick<
  AutonomyScopeView,
  "fence" | "eligible" | "reasons" | "pendingAudits"
> & {
  workflow: string;
  target: Extract<SwitchTarget, { kind: "workflow" }>;
  workflowSwitchActive: boolean;
  globalSwitchActive: boolean;
  oldestPendingAgeMs: number | null;
  demotions: { eventId: EventId; at: string; reason: string; epoch: number }[];
  promotion: {
    status: "insufficient_data" | "eligible" | "ineligible";
    cohort: AutonomyCohort | null;
    thresholds: { min_runs: number; human_agreement?: string; reverts_14d?: number } | null;
    shadowAgreement: number | null;
    canEnableShadow: boolean;
    canPromoteToAuto: boolean;
  };
};
export type CalibrationSeries = Omit<CalibrationView, "caseCount" | "undefinedDenominators"> & {
  status: "available" | "insufficient_data";
  caseCount: number | null;
  classPrevalence: number | null;
  coverage: number | null;
  precision: number | null;
  recall: number | null;
  kappa: number | null;
  undefinedDenominators: string[];
};
type ReplayScores = {
  coverage: {
    total: number;
    paired: number;
    excluded: number;
    baselineMissing: number;
    candidateMissing: number;
  };
  pairedScores: {
    deltaPoints: number;
    possiblePoints: number;
    baseline: { pass: number; fail: number; denominator: number | null };
    candidate: { pass: number; fail: number; denominator: number | null };
  };
};
export type ReplayComparison =
  | { status: "insufficient_data" }
  | (Pick<
      ReplayComparisonView,
      "baselineDigest" | "candidateDigest" | "caseSetDigest" | "evidenceDigest"
    > &
      ReplayScores & {
        status: "available" | "insufficient_data";
        splits: { test: ReplayScores; holdout: ReplayScores };
        guardRegressions: number | null;
        regressedGuards: { caseId: string; guard: string }[] | null;
        pairedPassRegressions: number;
        exclusions: { caseId: string; baselineMissing: boolean; candidateMissing: boolean }[];
        humanReviewMs: { measured: number; missing: number; total: string | null };
      });
export type PromotionRequest = {
  expectedFence: AuthorityFence;
  cohortDigest: string;
  mode: "shadow" | "auto";
};
export type AuditDecision = {
  policyDigest: string;
  auditId: string;
  outcome: "pass" | "fail";
  reason: string;
};
export type OpaqueTarget = { runId: string; approvalId?: string; workItemId?: string };

const segment = encodeURIComponent;
const policyQuery = (digest?: string) => (digest ? `?policyDigest=${segment(digest)}` : "");

/** For callers with an existing authenticated transport, including same-origin browser clients. */
export function phase4Client(request: <T>(path: string, init?: RequestInit) => Promise<Result<T>>) {
  const base = `${API_PREFIX}/operator`;
  const get = <T>(path = "") => request<T>(base + path);
  const post = <T>(path: string, body: unknown) =>
    request<T>(base + path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  return {
    index: () => get<OperatorIndex>(),
    evidence: (runId: string) => get<WorkflowEvidence>(`/evidence/${segment(runId)}`),
    status: (scope: string, digest?: string) =>
      get<AutonomyOverview>(`/autonomy/${segment(scope)}${policyQuery(digest)}`),
    eligibility: (scope: string, digest?: string) =>
      get<AutonomyOverview>(`/autonomy/${segment(scope)}/eligibility${policyQuery(digest)}`),
    auditInbox: (scope: string, digest?: string) =>
      get<{ entries: AuditQueueEntry[] }>(`/audit/${segment(scope)}${policyQuery(digest)}`),
    decideAudit: (scope: string, decision: AuditDecision) =>
      post<{ eventId: EventId }>(`/audit/${segment(scope)}/decide`, decision),
    calibration: (workflow: string) =>
      get<{ status: "available" | "insufficient_data"; series: CalibrationSeries[] }>(
        `/calibration/${segment(workflow)}`,
      ),
    replay: (id: string) => get<ReplayComparison>(`/replay/${segment(id)}`),
    demote: (scope: string, input: DemoteAutonomyRequest) =>
      post<{ eventId: EventId }>(`/autonomy/${segment(scope)}/demote`, input),
    promote: (scope: string, input: PromotionRequest) =>
      post<{ eventId: EventId }>(`/autonomy/${segment(scope)}/promote`, input),
    setSwitch: (input: SetAutonomySwitchRequest) => post<SwitchReceipt>("/switch", input),
    resolveOpaqueRef: (ref: string) => get<OpaqueTarget>(`/opaque-refs/${segment(ref)}`),
  };
}

/** Use an authenticated fetch implementation, for example one bound to an owner socket. */
export function createPhase4Client(fetch: (path: string, init?: RequestInit) => Promise<Response>) {
  return phase4Client(async <T>(path: string, init?: RequestInit) => {
    try {
      return await decodeResponse<T>(await readHttpResult(await fetch(path, init)));
    } catch (error) {
      return { ok: false, error: { code: "transport_error", message: String(error) } };
    }
  });
}
