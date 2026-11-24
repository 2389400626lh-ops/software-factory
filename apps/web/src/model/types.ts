/**
 * View-model types for the UI prototype.
 *
 * These are local stand-ins for the read models P0-01 is defining in `packages/contracts`
 * (Inbox item, run summary, evidence card). They follow docs/architecture-plan.md §2 and §5.10.
 * When P0-01's generated types land, swap these for imports and adapt the fields listed under
 * "Assumed read-model fields" in apps/web/README.md.
 *
 * Plain data only: no functions, no classes, JSON-serialisable, so the same shapes can come
 * over the Phase 1 HTTP API and server-sent events.
 */

export type RiskTier = "low" | "medium" | "high";

/** §2.4: the main path, side states and final states. */
export type RunState =
  | "queued"
  | "provisioning"
  | "running"
  | "verifying"
  | "awaiting_approval"
  | "approved"
  | "applying"
  | "verifying_live"
  | "succeeded"
  | "awaiting_input"
  | "paused"
  | "stalled"
  | "blocked"
  | "rolling_back"
  | "no_op"
  | "rejected"
  | "failed"
  | "expired"
  | "canceled"
  | "rolled_back";

/** §2.4 blocked reasons. Each has an owner shown in the Inbox. */
export type BlockedReason =
  | "gate_failed"
  | "gate_error"
  | "needs_connection"
  | "budget_exceeded"
  | "no_capacity"
  | "waiting_on_dependency"
  | "policy_denied"
  | "conflict";

/** The UI's own vocabulary of states; every screen colors by these, never by raw run state. */
export type SemanticState =
  | "pass"
  | "fail"
  | "waiting"
  | "blocked"
  | "stale"
  | "running"
  | "neutral";

export type Domain = "software" | "perf" | "sre" | "devops" | "pm" | "meta";

export type TemplateRef = { name: string; version: number };

export type Principal = {
  id: string;
  name: string;
  kind: "user" | "agent";
  /** Short handle for avatars and compact rows */
  handle: string;
};

/** §2.2 */
export type GateKind = "command" | "builtin" | "policy" | "external_check" | "llm_judge";
export type Enforcement = "shadow" | "advisory" | "soft_mandatory" | "hard_mandatory";
/** §2.2 results plus the two live states a gate has before it has a result. */
export type GateResult =
  | "pass"
  | "fail"
  | "inconclusive"
  | "error"
  | "waived"
  | "pending"
  | "running";

/**
 * Evidence card (read model): one gate's result on one artifact version.
 * Verified in a fresh verifier sandbox (§5.5), never in the agent's box.
 */
export type EvidenceCard = {
  gate: string;
  kind: GateKind;
  enforcement: Enforcement;
  result: GateResult;
  /** One line, e.g. "412 passed · 0 flaky" */
  summary: string;
  /** Longer evidence: a log excerpt, failing test names, the reproduce command */
  detail?: string;
  /** Advisory findings, e.g. from the LLM judge */
  findings?: string[];
  /** The artifact version this result belongs to; results for older hashes don't count */
  artifactHash: string;
  durationMs?: number;
  /** A test failed then passed on an automatic rerun (§5.5) */
  flaky?: boolean;
  /** Set when result is "waived" */
  waiver?: { by: string; reason: string };
};

/** What the approval binds to (§2.3, §2.5). */
export type ArtifactRef = {
  type: string;
  /** sha256 of the artifact content */
  hash: string;
  /** `git patch-id` of the change; a clean rebase keeps it, so the approval carries over (§5.5) */
  patchId?: string;
  pr?: { number: number; headSha: string };
  base?: { ref: string; sha: string };
  /** 1-based version counter for this run's artifact */
  version: number;
};

export type FileChange = {
  path: string;
  added: number;
  removed: number;
  /** Unified diff body for this file (without the ---/+++ header) */
  diff?: string;
  protected?: boolean;
};

/** An agent's own statement about its work. Always shown as unverified. */
export type AgentClaim = { text: string };

export type Decision = "approve" | "request_changes" | "reject";

export type ApprovalRecord = {
  id: string;
  approverId: string;
  decision: Decision;
  /** The artifact hash this decision was made on */
  artifactHash: string;
  patchId?: string;
  at: number;
  reason?: string;
  channel: "web" | "slack" | "github" | "mobile";
};

/** Who excludes whom by default (§2.3 separation of duties). */
export type ExclusionRule = "requester" | "run_starter" | "agent" | "last_pusher";

export type ApprovalPolicy = {
  /** e.g. "CODEOWNERS /billing" or "platform" */
  groupLabel: string;
  /** User ids who may approve */
  eligible: string[];
  /** Approvals needed */
  required: number;
  exclude: ExclusionRule[];
  /** Epoch ms deadlines from the timeout ladder */
  remindAt?: number;
  escalateAt?: number;
  expireAt?: number;
};

export type StageKind =
  | "agent"
  | "gate"
  | "approval"
  | "effect"
  | "verify_live"
  | "spawn"
  | "wait"
  | "fanout"
  | "loop";

export type StageState = "done" | "running" | "waiting" | "pending" | "skipped" | "failed";

export type StageSummary = {
  id: string;
  kind: StageKind;
  state: StageState;
  /** e.g. "skipped (low)" or "×2" */
  note?: string;
  attempts?: number;
};

export type AttemptSummary = {
  n: number;
  outcome: "passed" | "failed_gates" | "running" | "canceled";
  failedGates?: string[];
  summary: string;
  feedbackSent?: boolean;
};

export type TimelineKind = "stage" | "gate" | "approval" | "agent" | "system" | "effect" | "human";

export type TimelineEntry = {
  id: string;
  at: number;
  kind: TimelineKind;
  actor: string;
  text: string;
  detail?: string;
  /** The raw event type it came from, for the raw view */
  event: string;
};

/** Mirrors affectUI's TraceSpan so the Trace tab can hand it over unchanged. */
export type TraceNode = {
  id: string;
  name: string;
  kind: "agent" | "subagent" | "llm" | "tool";
  status: "running" | "done" | "failed";
  /** ms from the start of the run */
  start: number;
  end?: number;
  model?: string;
  detail?: string;
  tokensIn?: number;
  tokensOut?: number;
  cost?: number;
  input?: string;
  output?: string;
  error?: string;
  children?: TraceNode[];
};

/** perf.optimize fanout (§4.1). */
export type CandidateStatus = "queued" | "running" | "kept" | "passed" | "disqualified";

export type Candidate = {
  id: string;
  generation: number;
  idea: string;
  status: CandidateStatus;
  /** quick_bench speedup, e.g. 1.34 */
  speedup?: number;
  /** half-width of the 95% CI on the speedup */
  ci?: number;
  gatesPassed: number;
  gatesTotal: number;
  /** The gate that disqualified it, with a short reason */
  disqualifiedBy?: { gate: string; reason: string };
  diffLines: number;
  /** Where it is being measured right now */
  runner?: string;
  costUsd: number;
  startMs?: number;
  endMs?: number;
};

export type BlackboardNote = { id: string; candidateId: string; text: string; at: number };

export type FanoutState = {
  generation: number;
  maxGenerations: number;
  width: number;
  baselineNoisePct: number;
  minEffectPct: number;
  guard: string;
  candidates: Candidate[];
  blackboard: BlackboardNote[];
  selection: string;
};

export type Question = { text: string; askedAt: number; askedBy: string };

/** §2.4 blocked reason with the owner the Inbox shows. */
export type BlockedInfo = {
  reason: BlockedReason;
  ownerId: string;
  detail: string;
};

/**
 * Run summary (read model): enough for a board card, a table row and an Inbox row.
 */
export type RunSummary = {
  id: string;
  template: TemplateRef;
  domain: Domain;
  title: string;
  workItem: { id: string; source: string; ref: string };
  state: RunState;
  blocked?: BlockedInfo;
  risk: RiskTier;
  requesterId: string;
  startedById: string;
  lastPusherId?: string;
  stages: StageSummary[];
  gates: { passed: number; total: number; advisoryFindings: number; failing: number };
  costUsd: number;
  agentMinutes: number;
  wallMinutes: number;
  startedAt: number;
  updatedAt: number;
  autonomy: "approve" | "shadow" | "auto";
  parentRunId?: string;
  /** Current artifact hash, so list views can check approval freshness without the detail */
  artifactHash?: string;
  /** Who may approve (from the policy), so list views can check bulk approval without the detail */
  eligibleApproverIds?: string[];
};

export type InterdiffSummary = {
  fromHash: string;
  toHash: string;
  added: number;
  removed: number;
  files: number;
  why: string;
  diff?: string;
};

/** Everything the run detail screen shows. */
export type RunDetail = RunSummary & {
  artifact?: ArtifactRef;
  /** Results for the current and earlier artifact versions; the UI shows the current ones */
  evidence: EvidenceCard[];
  claims: AgentClaim[];
  files: FileChange[];
  attempts: AttemptSummary[];
  approvals: ApprovalRecord[];
  policy?: ApprovalPolicy;
  timeline: TimelineEntry[];
  trace?: TraceNode;
  fanout?: FanoutState;
  question?: Question;
  /** Set when the artifact changed after someone approved an earlier version */
  interdiff?: InterdiffSummary;
  /** Artifact-type specific payloads, rendered by the Artifact tab */
  plan?: { resource: string; action: "create" | "update" | "replace" | "delete"; detail: string }[];
  hypotheses?: {
    id: string;
    text: string;
    confidence: "low" | "medium" | "high";
    citations: string[];
  }[];
  sandbox?: { runner: string; pool: string; lease: string; heldBy: "agent" | "human" | "none" };
};

export type InboxSection = "approvals" | "stale" | "questions" | "blocked";

/**
 * Inbox item (read model): one row in "Needs you". Derived from runs by deriveInbox().
 */
export type InboxItem = {
  /** `${section}:${runId}` */
  id: string;
  section: InboxSection;
  runId: string;
  title: string;
  template: TemplateRef;
  risk: RiskTier;
  state: RunState;
  stages: StageSummary[];
  gates: RunSummary["gates"];
  costUsd: number;
  agentMinutes: number;
  /** Who must act; "Mine" filters on this */
  assigneeIds: string[];
  /** Current artifact hash, the one an approval would bind to */
  artifactHash?: string;
  quorum?: { have: number; need: number; group: string };
  escalateAt?: number;
  expireAt?: number;
  blocked?: BlockedInfo;
  question?: Question;
  interdiff?: InterdiffSummary;
  /** Ordering inside a section: older first */
  since: number;
};
