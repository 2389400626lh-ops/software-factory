/**
 * The orchestration contract for Milestone 1b (docs/phase-1/plan.md, Wave 5). Owned by the lead.
 *
 * The workflow engine (this package, P1-18) decides what happens next in a run and records it as
 * catalog events (schemas/v1beta1/events.schema.json) through the durable core engine
 * (@agentrail/core). It never does the work itself. Each kind of work goes through one interface
 * in this file, implemented by its own task:
 *
 * | Interface                    | Implemented in                         | Task         |
 * | ---------------------------- | -------------------------------------- | ------------ |
 * | `Coordinator`                | @agentrail/workflow                    | P1-18        |
 * | `AgentStageExecutor`         | @agentrail/agent-stage                 | P1-19        |
 * | `GitProxy`                   | go/factory-net + @agentrail/net        | P1-20        |
 * | `Effector`                   | @agentrail/effectors                   | P1-21        |
 * | `ApprovalPolicies`           | @agentrail/approvals                   | P1-22        |
 * | `Coordinator.submitWorkItem` | called by @agentrail/intake            | P1-23        |
 * | `BudgetPolicy`, `CostEstimator` | @agentrail/budgets                  | P1-24        |
 * | `GatePassRunner`             | the 1a gate pipeline, adapted          | lead, Wave 7 |
 * | `BlobStore`                  | the 1a evidence directory, generalized | lead, Wave 7 |
 *
 * Until Wave 7 wires them together, every task codes against these types and tests with fakes.
 *
 * Rules every implementation follows:
 * - Errors are values (`Result`). Throwing is a bug; callers record a throw as an `error`.
 * - Every request carries what makes a retry safe: the stage attempt, an idempotency key, the
 *   artifact hash. The core engine delivers work at least once, so every implementation must be
 *   safe to call twice with the same request.
 * - No credential crosses these interfaces into a sandbox. Credentials stay with the
 *   implementations that hold them (the git proxy, the effectors, the model proxy).
 *
 * Don't change this file in a task branch. If your task needs a change, say so in your report.
 */
import type {
  Agent,
  ApprovalChannel,
  ApprovalPolicySpec,
  ArtifactType,
  AutonomyMode,
  Binding,
  CostEstimate,
  Decision,
  ErrorInfo,
  EvidenceRef,
  Identifier,
  IntakeEventReceivedPayload,
  LedgerEntry,
  Limits,
  Permissions,
  PoolSpec,
  Principal,
  RiskTier,
  RunActionRequest,
  RunnerSpec,
  Sha256,
  StageInstance,
  TaskProfileSpec,
  TemplatePin,
  Usage,
  WorkItem,
} from "@agentrail/contracts";
import type { GatePassOutcome } from "@agentrail/gates";
import type { HarnessEvent, ResumeBundle } from "@agentrail/harness";

export type Result<T, E = ErrorInfo> = { ok: true; value: T } | { ok: false; error: E };

// ─── Artifacts ────────────────────────────────────────────────────────────────────────────────

/**
 * A git change: commits pushed to a run's branch through the git proxy. Its hash is
 * `sha256:` + hex SHA-256 of the canonical JSON (sorted keys, no whitespace) of
 * `{ "baseCommit", "commit", "repo" }`: the same code on the same base is the same artifact,
 * whatever branch or pull request carries it. A rebase is a new version.
 */
export type GitChange = {
  /** "owner/name". */
  repo: string;
  /** The full ref pushed, `refs/heads/factory/<runId>/<stage id>`. */
  ref: string;
  baseRef: string;
  baseSha: string;
  headSha: string;
};

/**
 * An artifact a stage produced. The engine records it (`artifact.recorded`) and binds approvals
 * and gate results to `hash`.
 */
export type ProducedArtifact = {
  /** The stage's output name, such as `triage`, `spec` or `change`. */
  name: Identifier;
  /** `factory/triage` (JSON, `TriageResult`), `text/spec` (Markdown) or `git/change`. */
  type: ArtifactType;
  /** For `git/change`, as `GitChange` says. Otherwise the SHA-256 of the content's bytes. */
  hash: Sha256;
  mediaType?: string;
  /** For `git/change` only. */
  git?: GitChange;
  /** Content artifacts are stored in the `BlobStore` under `hash` before they are returned. */
  sizeBytes?: number;
};

/** What a triage agent returns, as the JSON content of its `factory/triage` artifact. */
export type TriageResult = {
  /** The kind of task: `bugfix`, `feature`, `docs`, `deps`, `ci`, `test`, `refactor`, … */
  class: string;
  /** The agent's suggestion. The workflow's `risk` rules can raise it, never lower it. */
  risk: RiskTier;
  /** One paragraph: what the work item asks for, in the agent's words. */
  summary: string;
  /** The TaskProfile for the later stages, when the agent picks one. */
  profile?: string;
  /** Set when the work item duplicates another: its work item id or URL. */
  duplicateOf?: string;
  /** Set when the work item is too thin to act on: one question for the requester. */
  question?: string;
};

/** Content-addressed storage for artifacts and evidence (plans, triage results, transcripts). */
export interface BlobStore {
  /** Stores `content` and returns its `sha256:<hex>`. Storing the same bytes twice is a no-op. */
  put(content: Uint8Array | string, mediaType: string): Promise<Sha256>;
  get(hash: Sha256): Promise<{ content: Uint8Array; mediaType: string } | null>;
}

// ─── Agent stages ─────────────────────────────────────────────────────────────────────────────

/** An agent written in Markdown, `.factory/agents/<name>.md`, after parsing. */
export type AgentDefinition = {
  /** The front matter (agent.schema.json). */
  meta: Agent;
  /** The Markdown after the front matter: the agent's instructions. */
  instructions: string;
  /** SHA-256 of the file's bytes. Recorded on `stage.started`, so a run shows which version ran. */
  digest: Sha256;
};

/** One attempt of one agent stage: everything the executor needs, already resolved. */
export type AgentStageRequest = {
  runId: string;
  stage: StageInstance;
  agent: AgentDefinition;
  /** After the stage → agent → workflow-defaults precedence. */
  harness: string;
  model?: string;
  permissions: Permissions;
  profile?: { name: string; spec: TaskProfileSpec };
  runner: { name: string; spec: RunnerSpec };
  pool: { name: string; spec: PoolSpec };
  workItem: WorkItem;
  repo: { slug: string; cloneUrl: string; baseRef: string; baseSha: string };
  /**
   * The only ref this attempt may push, `refs/heads/factory/<runId>/<stage id>`. Present when the
   * stage outputs a `git/change` and has `workspace_write`.
   */
  pushRef?: string;
  /** Earlier stages' outputs named by the stage's `inputs`. Content is in the `BlobStore`. */
  inputs: ProducedArtifact[];
  /** What the stage must produce. */
  outputs: { name: Identifier; type: ArtifactType }[];
  /** Why the previous attempt was sent back. `text` is what the agent is shown. */
  feedback?: {
    cause: "gate_failed" | "changes_requested" | "guidance";
    text: string;
    /** The structured feedback artifact (`buildFeedback` in @agentrail/gates), when there is one. */
    hash?: Sha256;
  };
  /** The requester's answer to the question the previous attempt asked. */
  answer?: {
    questionId: string;
    text: string;
    /** The question it answers, from `run.input_requested`, so it shows even without `resume`. */
    question?: string;
  };
  /** Continue the previous attempt's harness session (after a question or a retry). */
  resume?: ResumeBundle;
  /** What is left of the run's budget for this attempt, after the spend so far. */
  limits: { maxCostUsd?: number; maxMinutes?: number; maxTurns?: number };
};

export type AgentStageHooks = {
  /** Aborted on cancel, budget exhaustion decided elsewhere, or shutdown. Stop promptly. */
  signal: AbortSignal;
  /** Harness events for the Trace tab and telemetry. Must not block; may drop when slow. */
  onEvent?(event: HarnessEvent): void;
  /**
   * Renews the attempt's lease. Call it at least every `heartbeatMs`. `false` means the lease is
   * lost (another worker owns the attempt now): stop at once and return `canceled`.
   */
  heartbeat(): Promise<boolean>;
  heartbeatMs: number;
};

export type AgentStageOutcome =
  /** Every output produced. For a `git/change`, the commits are already pushed. */
  (
    | {
        kind: "submitted";
        artifacts: ProducedArtifact[];
        usage: Usage;
        /** The agent's own summary of what it did, one paragraph. */
        summary?: string;
        transcript?: EvidenceRef;
        resume?: ResumeBundle;
      }
    /** The agent asked the requester something (the harness's `ask` tool). */
    | {
        kind: "question";
        questionId: string;
        question: string;
        options?: string[];
        usage: Usage;
        resume: ResumeBundle;
        transcript?: EvidenceRef;
      }
    /** The agent decided nothing needs doing, and why. */
    | { kind: "no_op"; reason: string; usage: Usage; transcript?: EvidenceRef }
    | { kind: "budget_exceeded"; usage: Usage; resume?: ResumeBundle; transcript?: EvidenceRef }
    /** `retryable`: infrastructure trouble (sandbox, harness crash), worth one more attempt. */
    | {
        kind: "failed";
        error: ErrorInfo;
        retryable: boolean;
        usage: Usage;
        resume?: ResumeBundle;
        transcript?: EvidenceRef;
      }
    | { kind: "canceled"; usage: Usage }
  ) & {
    /**
     * What the executor couldn't honour, in plain sentences for the run's timeline, such as a tool
     * rule a harness has no equivalent for ("Codex has no per-tool rules: Bash(git push *) was not
     * enforced"). Never secrets.
     */
    notes?: string[];
  };

export interface AgentStageExecutor {
  /** Never rejects: a throw is reported as `failed` with `retryable: false`. */
  run(request: AgentStageRequest, hooks: AgentStageHooks): Promise<AgentStageOutcome>;
}

// ─── Git proxy ────────────────────────────────────────────────────────────────────────────────

/**
 * The git proxy (factory-net, P1-20) stands between a sandbox and the forge. The sandbox gets a
 * session URL that works only for one repository and pushes only to `pushRefs`; the proxy adds
 * the upstream credential on the way out, so the sandbox never holds one.
 */
export type GitSessionRequest = {
  runId: string;
  stage: StageInstance;
  /** "owner/name". */
  repo: string;
  /** The upstream clone URL, `https://github.com/<owner>/<name>.git`. */
  upstream: string;
  /**
   * Refs the session may update, as exact full ref names. Every one is under
   * `refs/heads/factory/<runId>/`; the proxy refuses a session that asks for anything else.
   * Empty: fetch only.
   */
  pushRefs: string[];
  /** Upstream credential, fetched by the proxy client when needed and never sent to the sandbox. */
  credential(signal: AbortSignal): Promise<Result<{ token: string; expiresAt: number }>>;
  /** The session stops working at this time (ms since the epoch). */
  expiresAt: number;
  /**
   * Where the sandbox connects from. `loopback`: the same host or an SSH reverse tunnel.
   * `docker`: a container on this host (`host.docker.internal` or the bridge gateway).
   */
  reach: "loopback" | "docker";
};

export type GitSession = {
  id: string;
  /**
   * The remote URL to configure in the sandbox. It carries a session secret: never log it,
   * never put it in an event. It works only until the session is closed or expires.
   */
  remoteUrl: string;
  expiresAt: number;
};

/** One ref update the proxy saw, accepted or refused. Refusals are kept for the red-team check. */
export type GitPushRecord = {
  ref: string;
  oldSha: string;
  newSha: string;
  at: number;
  accepted: boolean;
  /** Why a push was refused: `ref_not_allowed`, `delete_refused`, `tag_refused`, `too_large`, … */
  reason?: string;
};

export interface GitProxy {
  open(request: GitSessionRequest): Promise<Result<GitSession>>;
  /** Every ref update in the session so far, in order. */
  pushes(sessionId: string): Promise<Result<GitPushRecord[]>>;
  /** Revokes the session at once. Safe to call twice. */
  close(sessionId: string): Promise<void>;
}

// ─── Gates ────────────────────────────────────────────────────────────────────────────────────

/** One gate pass over a submitted change, run by the 1a gate engine in a fresh verifier box. */
export type GatePassRequest = {
  runId: string;
  stage: StageInstance;
  /** Unique per pass; the gate.* events carry it. */
  passId: string;
  change: ProducedArtifact & { git: GitChange };
  /** The stage's `gates`, by name, as the workflow resolved them. */
  gates: Identifier[];
  workItem: WorkItem;
  /** Re-run these gates even if cached (a person's `rerun_gate`). Empty: all of them. */
  rerun?: Identifier[];
};

export type GatePassResult = {
  outcome: GatePassOutcome;
  /** The structured feedback for the agent when the pass failed (`buildFeedback`), stored as a blob. */
  feedback?: { hash: Sha256; text: string };
};

export interface GatePassRunner {
  /**
   * Runs the pass and records its gate.* events in the run's stream as it goes, so the web app
   * shows results live. Resolves after `gate.pass_completed` is recorded.
   */
  run(request: GatePassRequest, signal: AbortSignal): Promise<Result<GatePassResult>>;
}

// ─── Approvals ────────────────────────────────────────────────────────────────────────────────

/** The parties separation of duties is about, for one approval. */
export type ApprovalParties = {
  requester: Principal;
  initiator: Principal;
  /** The bot identity the agent acted as. */
  agent: Principal;
  /** Whoever pushed the bound change last, when it is a git change. */
  lastPusher?: Principal;
};

export type ApprovalOpenInput = {
  runId: string;
  stage: StageInstance;
  approvalId: string;
  policyName: Identifier;
  policy: ApprovalPolicySpec;
  bindsTo: Binding[];
  parties: ApprovalParties;
  /**
   * The workflow's earned autonomy for this run (its `autonomy` block). Auto-approval needs mode
   * `auto` and the work inside `scope`; without a scope nothing is auto-approved. Absent: never.
   */
  autonomy?: {
    mode: AutonomyMode;
    scope?: { tiers: RiskTier[]; classes?: string[] };
    work?: { risk?: RiskTier; class?: string };
  };
  /** What resolvers look up. Absent inputs make their resolver find nobody (then `fallback`). */
  resolverInputs: {
    /** The base revision's CODEOWNERS file, as text. */
    codeowners?: string;
    changedPaths?: string[];
    teams?: Record<string, Principal[]>;
    /** The factory's owner in solo mode, the last-resort approver. */
    owner: Principal;
  };
  now: number;
};

/** What `approval.requested` records, plus the timers the engine sets. */
export type ApprovalOpened = {
  quorum: { group: Identifier; required: number; eligible: Principal[] }[];
  excluded: Principal[];
  expiresAt?: number;
  timers: {
    purpose: "approval_reminder" | "approval_escalation" | "approval_expiry";
    due: number;
  }[];
  /** Set when the policy allows auto-approval and the autonomy mode is `auto`. */
  autoApprove?: boolean;
};

/** The state of one approval, folded from its approval.* events. Plain JSON. */
export type ApprovalState = {
  approvalId: string;
  bindsTo: Binding[];
  opened: ApprovalOpened;
  decisions: {
    actor: Principal;
    decision: Decision;
    channel: ApprovalChannel;
    group?: Identifier;
    comment?: string;
    at: number;
  }[];
  status: "open" | "satisfied" | "changes_requested" | "rejected" | "expired" | "invalidated";
};

export type ApprovalDecisionInput = {
  approvalId: string;
  actor: Principal;
  decision: Decision;
  channel: ApprovalChannel;
  /** What the actor saw. A decision whose bindings differ from the approval's is refused. */
  bindsTo: Binding[];
  comment?: string;
  /** For `edit`: the version the approver changed, already stored. */
  editedArtifact?: Binding;
  at: number;
};

export type ApprovalVerdict =
  | {
      accepted: true;
      state: ApprovalState;
      /** Set when this decision closed the approval. */
      closed?: "satisfied" | "changes_requested" | "rejected";
    }
  | {
      accepted: false;
      code:
        | "not_eligible"
        | "excluded"
        | "stale_binding"
        | "already_decided"
        | "not_open"
        | "comment_required";
      message: string;
    };

/** Pure functions: no I/O, no clock. The engine supplies inputs and records the results. */
export interface ApprovalPolicies {
  open(input: ApprovalOpenInput): Result<ApprovalOpened>;
  /**
   * Optional. Who an escalation adds to the approval (the policy's `escalate_to`), with the same
   * exclusions as `open`. Without it, an escalation only notifies.
   */
  escalation?(input: ApprovalOpenInput): Result<Principal[]>;
  decide(
    state: ApprovalState,
    decision: ApprovalDecisionInput,
    parties: ApprovalParties,
  ): ApprovalVerdict;
}

// ─── Effects ──────────────────────────────────────────────────────────────────────────────────

/**
 * One call of an effector. Effectors hold the forge credential (the GitHub App's installation
 * token); agents never do. Built-in effectors in 1b: `github.open_pull_request`,
 * `github.comment`, `github.mark_ready`, `github.merge_pull_request`, `github.revert`.
 */
export type EffectRequest = {
  runId: string;
  stage: StageInstance;
  /**
   * Stable across retries of the same effect. An effector must look for an earlier call's result
   * before acting (a pull request whose head is the run's branch, a comment carrying the key in a
   * hidden marker, a merge already done) and return that result instead of acting twice.
   */
  idempotencyKey: string;
  /** The effector's name, such as `github.merge_pull_request`. */
  effect: string;
  /** Required when the effector `requiresApproval`: the satisfied approval and what it bound. */
  approval?: { approvalId: string; bindsTo: Binding[] };
  /** The artifact acted on. A merge refuses when the forge's head is not `change.git.headSha`. */
  change?: ProducedArtifact & { git: GitChange };
  workItem: WorkItem;
  /** The effect stage's `with`, rendered. */
  params: Record<string, unknown>;
};

export type EffectResult =
  | {
      ok: true;
      /** Recorded on `effect.succeeded`. A pull request: `{ number, url, headSha }`. */
      result: Record<string, unknown>;
      externalUrl?: string;
    }
  | { ok: false; error: ErrorInfo; retryable: boolean };

export interface Effector {
  readonly name: string;
  /** The engine refuses to request this effect without a satisfied approval bound to `change`. */
  readonly requiresApproval: boolean;
  /** Never rejects: a throw is reported as a non-retryable failure. */
  apply(request: EffectRequest, signal: AbortSignal): Promise<EffectResult>;
}

// ─── Budgets ──────────────────────────────────────────────────────────────────────────────────

/** A run's spend against its limits. */
export type BudgetStatus = {
  spentUsd: number;
  limitUsd?: number;
  elapsedMs: number;
  limitMs?: number;
  /** Which limit the run has reached, if any. The engine blocks the run with `budget_exceeded`. */
  exceeded?: "cost" | "time";
};

/** Pure: the engine passes what the run's events recorded. */
export interface BudgetPolicy {
  status(limits: Limits, spent: Usage[], startedAt: number, now: number): BudgetStatus;
  /** What one attempt may still spend, for `AgentStageRequest.limits`. */
  remaining(limits: Limits, status: BudgetStatus): { maxCostUsd?: number; maxMinutes?: number };
}

/** The shape of a run the estimate is for: its workflow's stages and the work item's class. */
export type EstimateInput = {
  workflow: TemplatePin;
  stages: { id: Identifier; kind: string; harness?: string; model?: string }[];
  workItem: { class?: string; riskTier?: RiskTier; repo?: string; labels?: string[] };
  /** Finished runs to learn from. */
  history: LedgerEntry[];
};

export interface CostEstimator {
  /** Pure. With too little history, falls back to prices and says so in `basis`. */
  estimate(input: EstimateInput): CostEstimate;
}

// ─── Coordinator ──────────────────────────────────────────────────────────────────────────────

/** A request to start work: from intake (an issue), the web app's New work item form, or cron. */
export type WorkItemRequest = {
  source: {
    /**
     * The intake source type, a dotted name (`DottedName` in common.schema.json):
     * `github.issue_labeled`, `github.issue_assigned`, `github.issue`, `schedule.cron`, or
     * `factory.web` for the web app's New work item form.
     */
    type: string;
    /** The source's own id, such as `owner/name#42`. */
    externalId?: string;
    url?: string;
    /** Unique per delivery (a poll observation, a form submission). */
    deliveryId: string;
  };
  title: string;
  body?: string;
  requester: Principal;
  /** "owner/name". */
  repo?: string;
  labels?: string[];
  params?: Record<string, unknown>;
  /** The workflow to run. Omitted: the one the factory's intake configuration maps the source to. */
  workflow?: string;
  /** One work item per key: a second request with the same key is a duplicate, not a new run. */
  dedupeKey: string;
};

export type WorkItemAccepted = { workItemId: string; runId: string; duplicate: boolean };

/**
 * What the server (P1-26) and intake (P1-23) call. Implemented by the workflow engine (P1-18).
 * Every method is idempotent by its natural key (dedupe key, action key).
 */
export interface Coordinator {
  submitWorkItem(request: WorkItemRequest): Promise<Result<WorkItemAccepted>>;
  /** Records what intake saw, matched or not (`intake.event_received`). */
  recordIntake(payload: IntakeEventReceivedPayload): Promise<Result<void>>;
  /**
   * A person's action on a run. `key` makes a retried submission land once. Refusals come back
   * as errors with the codes the API documents (`not_eligible`, `stale_binding`, …).
   *
   * `via` names where a decision was made when it wasn't the web app, such as a GitHub review
   * (`github_review`). Only trusted server-side code passes it (the review bridge); the HTTP API
   * never does, so a browser can't claim another channel. Default: `web`.
   */
  act(
    runId: string,
    action: RunActionRequest,
    actor: Principal,
    key: string,
    via?: { channel: ApprovalChannel },
  ): Promise<Result<void>>;
  /** The cost estimate shown before a run starts. */
  estimate(request: WorkItemRequest): Promise<Result<CostEstimate>>;
}
