import {
  API_PREFIX,
  type AuditQueueEntry,
  type AuthorityFence,
  type SwitchTarget,
} from "@agentrail/contracts";

type Switch = { generation: number; enabled: boolean };
export type Overview = {
  operator: boolean;
  canControl: boolean;
  canReadRestricted: boolean;
  factorySwitch?: Switch;
  scopes: { key: string; workflow: string; action: string; riskTier: string }[];
};
export type ScopeStatus = {
  fence: AuthorityFence;
  target: Extract<SwitchTarget, { kind: "workflow" }>;
  workflow: string;
  eligible: boolean;
  workflowSwitchActive: boolean;
  globalSwitchActive: boolean;
  pendingAudits: number;
  oldestPendingAgeMs: number | null;
  demotions: { eventId: string; at: string; reason: string; epoch: number }[];
  promotion: {
    status: string;
    cohort: {
      cohortDigest: string;
      eligibleRuns: number;
      agreements: number;
      excludedRuns: number;
    } | null;
    canEnableShadow: boolean;
    canPromoteToAuto: boolean;
    shadowAgreement: number | null;
  };
};
export type AuditInbox = { entries: AuditQueueEntry[] };
export type Receipt = { eventId: string; generation?: number; enabled?: boolean };
export type OperatorRequest = <T>(
  path?: string,
  body?: unknown,
  signal?: AbortSignal,
) => Promise<T>;

export function operatorRequest(
  fetch: (path: string, init?: RequestInit) => Promise<Response>,
): OperatorRequest {
  return async <T>(path = "", body?: unknown, signal?: AbortSignal): Promise<T> => {
    const response = await fetch(`${API_PREFIX}/operator${path}`, {
      cache: "no-store",
      redirect: "error",
      signal,
      headers: {
        accept: "application/json",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      const refusal = await response.json().catch(() => undefined);
      throw Error(typeof refusal?.error === "string" ? refusal.error : `HTTP ${response.status}`);
    }
    return response.json();
  };
}
