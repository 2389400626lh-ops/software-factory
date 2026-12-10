/**
 * Config Studio draft rehearsal and running-revision wire types. They mirror
 * `packages/server/src/config-rehearse.ts`, where the route and its handler live (the route is
 * not in @agentrail/contracts' API_ROUTES). Keep the two in step.
 */
import type { ConfigDiagnostic, ConfigPlanChange, ConfigTreeResponse } from "@agentrail/contracts";
import { API_PREFIX } from "@agentrail/contracts/api";

/** `POST` — rehearse a sample work item against the unsaved draft. */
export const CONFIG_REHEARSE_ROUTE = `${API_PREFIX}/config/rehearse`;

export interface ConfigRehearseRequest {
  /** Unsaved draft files, laid over `.factory/` in memory. Omitted: rehearse what is on disk. */
  files?: { path: string; content: string }[];
  title: string;
  body?: string;
  labels?: string[];
  /** "owner/name". Default: the issue intake source's first repository, else `acme/app`. */
  repo?: string;
  /** `name` or `name@version`. Default: the workflow the issue intake source starts. */
  workflow?: string;
  /** A scenario in `factory simulate --scenario` YAML (triage, gates, approvals, agents, ...). */
  scenario?: string;
}

export interface ConfigRehearsalStage {
  stage: string;
  attempt: number;
  kind: string | null;
  entered: boolean;
  skippedReason: string | null;
}

export interface ConfigRehearsalApproval {
  stage: string;
  attempt: number;
  policy: string;
  required: { group: string; count: number; eligible: string[] }[];
  approvers: string[];
  excludes: string[];
  excluded: string[];
  decision: string | null;
  decidedBy: string | null;
  /** Why the engine refused to open this approval, or null when it opened. */
  blocked: string | null;
}

export interface ConfigRehearsalGatePass {
  stage: string;
  attempt: number;
  outcome: string;
  stoppedAt: string | null;
  results: { gate: string; result: string }[];
}

export interface ConfigRehearsalRetry {
  stage: string;
  /** The attempt the retry starts. */
  attempt: number;
  cause: string;
  gate: string | null;
}

export interface ConfigRehearsal {
  workflow: { name: string; version: number; file: string; configDigest: string };
  workItem: { title: string; labels: string[]; repo: string };
  risk: { tier: "low" | "medium" | "high"; previousTier: string | null; setBy: string }[];
  status: string;
  reason: string | null;
  blocked: { stage: string | null; attempt: number | null; reason: string; detail: string } | null;
  stages: ConfigRehearsalStage[];
  approvals: ConfigRehearsalApproval[];
  gatePasses: ConfigRehearsalGatePass[];
  retries: ConfigRehearsalRetry[];
  people: { kind: string; stage?: string; detail?: string }[];
  eventCount: number;
  replayMatches: boolean;
}

export interface ConfigRehearseResponse {
  ok: boolean;
  diagnostics: ConfigDiagnostic[];
  changes: ConfigPlanChange[];
  draft: boolean;
  rehearsal?: ConfigRehearsal;
}

/** `.factory/` as the running coordinator loaded it against what is saved on disk now. */
export interface ConfigRevisionStatus {
  running: string;
  saved: string;
  inSync: boolean;
  changedPaths: string[];
  loadedAt: string;
}

export type ConfigTreeWithRevision = ConfigTreeResponse & { revision?: ConfigRevisionStatus };
