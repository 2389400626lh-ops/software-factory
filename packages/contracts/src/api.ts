/**
 * HTTP API v0 between `factory up` (@agentrail/server) and its clients (the web app, the Mac
 * app). Owned by the lead (docs/phase-1/plan.md, "Shared contracts").
 *
 * Milestone 1a: read runs and their gate evidence, follow events live, re-run a gate.
 * Milestone 1b (Wave 5) adds, without changing anything above: work items and the New work item
 * form, the cost estimate, decisions on approvals (plan review included), answers to an agent's
 * question, guidance, cancel, retry, waivers and revert, blobs (plans, transcripts, logs) and the
 * read-only workflows view. The prefix stays `/api/v0`: the server and its clients ship together,
 * so the API grows additively until a third-party client needs a frozen version.
 *
 * Rules every route follows:
 * - JSON bodies. Errors are `{ ok: false, error, code? }` with a 4xx/5xx status. A refused action
 *   is a 409 whose `code` says why (`ActionRefusal`).
 * - The server binds 127.0.0.1 by default and rejects requests whose Host header isn't
 *   `127.0.0.1:<port>` or `localhost:<port>` (DNS rebinding).
 * - Non-GET requests must carry an Origin header equal to the server's own origin (CSRF).
 * - SSE streams send `id: <event id>` and `data: <FactoryEvent JSON>`, and a `: keepalive`
 *   comment every 15 s. A stream resumes after the event named by the `Last-Event-ID` header
 *   or, for a browser's first connection (EventSource can't set headers), the `lastEventId`
 *   query parameter, with no gaps or duplicates. Without either it starts at the beginning of
 *   the log. A malformed id is a 400; an id the log doesn't hold is a 410 (reload, then
 *   reconnect).
 * - Snapshot, then stream: every GET response carries `x-factory-event-head` (EVENT_HEAD_HEADER),
 *   the id of the last event the snapshot includes. Subscribe with that id as `lastEventId` to
 *   continue from the snapshot without a race.
 */
import type {
  ApprovalChannel,
  Binding,
  Decision,
  EvidenceCard,
  FactoryEvent,
  InboxItem,
  LedgerEntry,
  Principal,
  RunSummary,
  Sha256,
  StageInstance,
  WorkItem,
} from "./generated/index.ts";

export const API_PREFIX = "/api/v0";

/** Route templates. `:id` is a RunId. */
export const API_ROUTES = {
  health: `${API_PREFIX}/health`,
  me: `${API_PREFIX}/me`,
  runs: `${API_PREFIX}/runs`,
  run: `${API_PREFIX}/runs/:id`,
  inbox: `${API_PREFIX}/inbox`,
  /** The run ledger, for Insights. */
  ledger: `${API_PREFIX}/ledger`,
  /** SSE: every event, in log order. */
  events: `${API_PREFIX}/events`,
  /** SSE: one run's events. */
  runEvents: `${API_PREFIX}/runs/:id/events`,
  runActions: `${API_PREFIX}/runs/:id/actions`,
  /** GET: work items, newest first. POST: the New work item form (202, `WorkItemCreated`). */
  workItems: `${API_PREFIX}/work-items`,
  /** POST: the cost estimate for a work item that hasn't started (`EstimateRequest`). */
  estimate: `${API_PREFIX}/estimate`,
  /** GET: the effective workflows, read-only. */
  workflows: `${API_PREFIX}/workflows`,
  /**
   * GET: one stored blob by `sha256:<hex>` (a plan, a triage result, a transcript, a log), with
   * its media type. Only blobs a run's events reference are served; anything else is a 404.
   */
  blob: `${API_PREFIX}/blobs/:hash`,
} as const;

/** Why an action was refused (409). */
export type ActionRefusal =
  /** The actor may not decide this approval (not an approver, or excluded). */
  | "not_eligible"
  /** What the actor saw is no longer the current version: reload and look again. */
  | "stale_binding"
  /** The run is not in a state where this action applies. */
  | "not_applicable"
  /** The approval already has this actor's decision, or is closed. */
  | "already_decided"
  /** The policy doesn't offer this decision or channel, or an `edit` came without its version. */
  | "invalid_decision"
  /** A waiver or rejection needs a written reason (at least 10 characters). */
  | "reason_required"
  /** Separation of duties: the actor is the requester, the agent or the last pusher. */
  | "separation_of_duties";

export type ApiError = { ok: false; error: string; code?: ActionRefusal };

/** Response header on GET routes: the last event id the snapshot includes. */
export const EVENT_HEAD_HEADER = "x-factory-event-head";

/** GET health */
export type HealthResponse = {
  ok: true;
  version: string;
  mode: "local";
  /**
   * What this server can do beyond reading runs: `verify` (verify-only runs and `rerun_gate`),
   * `agents` (agent runs: work items, the estimate, decisions and every other action). Absent on
   * an older server: probe as before.
   */
  capabilities?: ("verify" | "agents")[];
};

/** GET me: the local owner in solo mode. */
export type MeResponse = Principal;

/** GET runs: newest first. */
export type RunsResponse = RunSummary[];

/** GET runs/:id (404 with ApiError when unknown). */
export type RunDetailResponse = {
  run: RunSummary;
  /** One card per artifact version, newest first. The first is the current one. */
  evidence: EvidenceCard[];
  /** The run's events in log order, for the Timeline tab. */
  events: FactoryEvent[];
  /** Agent runs (Milestone 1b). Absent for verify-only runs. */
  workItem?: WorkItem;
  /** Every artifact the run produced, oldest first: triage results, plans, changes. */
  artifacts?: ArtifactView[];
  /** Every approval the run opened, oldest first. The open one, if any, is last. */
  approvals?: ApprovalView[];
  /** The question the run is waiting on, when it is `awaiting_input`. */
  question?: QuestionView;
  /** The estimate made before the run started, to compare with `run.cost`. */
  estimate?: CostEstimate;
  /** The run's budgets (`run.created`'s `limits`), to show spend against them. */
  limits?: { maxCostUsd?: number; maxMinutes?: number; maxGateRetries?: number };
  /** Each agent stage attempt's transcript (harness events, JSON lines), fetched from `blob`. */
  transcripts?: { stage: StageInstance; hash: Sha256 }[];
};

/** One artifact a stage produced. Content artifacts are fetched from `blob` by `hash`. */
export type ArtifactView = {
  name: string;
  /** `factory/triage`, `text/spec` or `git/change`. */
  type: string;
  hash: Sha256;
  mediaType?: string;
  stage: StageInstance;
  createdAt: string;
  /** For `git/change`. */
  git?: { repo: string; ref: string; baseSha: string; headSha: string };
  /** Set once an effector opened a pull request for it. */
  pullRequest?: { number: number; url: string };
  /** Set when a newer version replaced it. */
  supersededBy?: Sha256;
};

/** One approval, with what the current viewer may do about it. */
export type ApprovalView = {
  approvalId: string;
  stage: StageInstance;
  policy: string;
  bindsTo: Binding[];
  status: "open" | "satisfied" | "changes_requested" | "rejected" | "expired" | "invalidated";
  quorum: { group: string; required: number; approvals: number; eligible: Principal[] }[];
  excluded: Principal[];
  decisions: {
    actor: Principal;
    decision: Decision;
    channel: ApprovalChannel;
    comment?: string;
    comments?: PlanComment[];
    at: string;
  }[];
  expiresAt?: string;
  /**
   * Whether the viewer (`me`) may decide it now; `refusal` says why not. `canWithdraw`: the
   * viewer is the requester, who may withdraw the request (a `reject` with a reason) even though
   * separation of duties keeps them from approving.
   */
  viewer: { canDecide: boolean; refusal?: ActionRefusal; canWithdraw?: boolean };
  /**
   * What the policy asks of a decision, so the screen can collect it before submitting: a
   * written reason (`require.reason`, at least 10 characters), the decisions it offers, and the
   * channels it accepts (a web-only policy ignores GitHub reviews). Absent: no constraints shown.
   */
  rules?: {
    reason?: boolean;
    decisions?: Decision[];
    channels?: ApprovalChannel[];
  };
};

/** A comment on a plan, anchored to a line of the plan's Markdown when it has one. */
export type PlanComment = { text: string; line?: number; quote?: string };

export type QuestionView = {
  questionId: string;
  stage: StageInstance;
  question: string;
  options?: string[];
  askedAt: string;
  /** Who is asked to answer. */
  owner: Principal;
};

/**
 * What a run is expected to cost, before it starts. `basis` says where the numbers come from:
 * finished runs of the same workflow and task class, or list prices when there are too few.
 */
export type CostEstimate = {
  usd: { low: number; expected: number; high: number };
  minutes: { low: number; expected: number; high: number };
  basis: { kind: "history"; runs: number; class?: string } | { kind: "prices"; note: string };
  byStage: { stage: string; usd: number; minutes: number }[];
};

/** GET inbox: in v0 only gate asks (inconclusive results, blocked runs). */
export type InboxResponse = InboxItem[];

/**
 * GET ledger: every ledger entry, sorted by id (the same order `@agentrail/ledger` exports).
 * Optional `from` and `to` query parameters (RFC 3339) keep entries whose run finished in that
 * window. Insights are computed from these entries with `@agentrail/ledger`'s pure functions.
 */
export type LedgerResponse = LedgerEntry[];

/**
 * POST runs/:id/actions. Accepted actions answer 202 (they run asynchronously; the result
 * arrives as events). 409 with a `code` means the action was refused. 501 means this server has
 * no handler for the kind (a verify-only server handles only `rerun_gate`).
 *
 * Every action carries what the person saw, so a decision never lands on a version they didn't
 * look at: approvals carry `bindsTo`, waivers carry `artifactHash`. The request may carry an
 * `Idempotency-Key` header; a retried request with the same key lands once.
 */
export type RunActionRequest =
  | { kind: "rerun_gate"; gate?: string }
  /** Approve, request changes or reject an approval: plan review and change review alike. */
  | {
      kind: "decide";
      approvalId: string;
      decision: Extract<Decision, "approve" | "request_changes" | "reject">;
      bindsTo: Binding[];
      /** Required for `request_changes` and `reject`. Sent to the agent on `request_changes`. */
      comment?: string;
      /** Plan review: comments anchored to lines of the plan. */
      comments?: PlanComment[];
    }
  /** Answer the question the agent asked. */
  | { kind: "answer"; questionId: string; text: string }
  /** Send the agent back to work with guidance (does not use a gate retry). */
  | { kind: "guide"; message: string }
  /** Try again after a block or a failed stage. */
  | { kind: "retry" }
  | { kind: "cancel"; reason?: string }
  /** Waive a failed gate on this version. Needs an override actor and a reason. */
  | { kind: "waive_gate"; gate: string; artifactHash: Sha256; reason: string }
  /** Settle an inconclusive gate on this version. */
  | { kind: "resolve_gate"; gate: string; artifactHash: Sha256; pass: boolean; reason: string }
  /** Open a revert pull request for the merged change. */
  | { kind: "revert"; reason: string };
export type RunActionResponse = { ok: true } | ApiError;

/** GET work-items: newest first, with the run each one started. */
export type WorkItemsResponse = { workItem: WorkItem; runIds: string[] }[];

/** POST work-items: the New work item form. */
export type WorkItemCreateRequest = {
  title: string;
  body?: string;
  /** "owner/name". Omitted: the factory's only repository, when it has exactly one. */
  repo?: string;
  labels?: string[];
  /** Omitted: the default workflow for web requests. */
  workflow?: string;
  params?: Record<string, unknown>;
};
export type WorkItemCreated = {
  ok: true;
  workItemId: string;
  runId: string;
  /** True when an open work item with the same title and repository already had a run. */
  duplicate: boolean;
};

/** POST estimate: the same body as a new work item. */
export type EstimateRequest = WorkItemCreateRequest;
export type EstimateResponse = CostEstimate;

/** GET workflows: the effective workflows, for the read-only Workflows view. */
export type WorkflowsResponse = {
  name: string;
  version: number;
  digest: Sha256;
  description?: string;
  /** Where it was defined: a repo file, or a pack template it extends. */
  source: { path: string; extends?: string };
  stages: {
    id: string;
    kind: string;
    /** The `when` condition, when the stage is conditional. */
    when?: string;
    agent?: string;
    gates?: string[];
    approval?: string;
    effector?: string;
  }[];
  intake: { source: string; filter?: string }[];
}[];
