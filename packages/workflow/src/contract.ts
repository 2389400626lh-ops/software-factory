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
 * Phase 2 (docs/phase-2/plan.md, P2-00) adds, at the end of the file and without changing anything
 * above it except optional fields:
 *
 * | Interface                    | Implemented in                         | Task         |
 * | ---------------------------- | -------------------------------------- | ------------ |
 * | `CoordinatorAuthority`, `AuthorityState` | @agentrail/core (`engine.authority()`) | P2-01a |
 * | `BlobReferences` (runs)      | @agentrail/workflow                    | P2-02        |
 * | `Effector.guarantee`         | @agentrail/effectors                   | P2-02        |
 * | `WorkerService`              | @agentrail/workflow (coordinator side) | P2-02        |
 * | its wire protocol            | @agentrail/sync (`WORKER_ROUTES`)      | P2-02        |
 * | `DirectoryView`              | @agentrail/directory                   | P2-03        |
 * | `BudgetPolicy.admit`         | @agentrail/budgets                     | P2-08        |
 *
 * P2-00b (the answer to the P2-R0 design review) revised the Phase 2 section before any of it
 * was implemented. Nothing above that section changed except the optional `Effector.guarantee`
 * and comments.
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
  AccessAction,
  Agent,
  ApprovalChannel,
  ApprovalPolicySpec,
  ArtifactType,
  AutonomyMode,
  Binding,
  Budgets,
  CostEstimate,
  Decision,
  ErrorInfo,
  EventEnvelope,
  EvidenceRef,
  Group,
  Identifier,
  Identity,
  IntakeEventReceivedPayload,
  LedgerEntry,
  Limits,
  NodeId,
  Permissions,
  PoolSpec,
  Principal,
  PrincipalRef,
  RiskTier,
  Role,
  RunActionRequest,
  RunnerSpec,
  Sha256,
  StageInstance,
  TaskProfileSpec,
  TemplatePin,
  Usage,
  User,
  WorkItem,
} from "@agentrail/contracts";
import type { Fence } from "@agentrail/core";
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
    /**
     * Phase 2 (ADR-0015): the active users holding each role, implications expanded, for
     * `role:<name>` references. Team mode only. Absent (solo mode, and every Phase 1 caller):
     * `role:` references stay unresolved, exactly as in Phase 1, so the policy's fallback
     * applies.
     */
    roles?: Partial<Record<Role, Principal[]>>;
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
  /**
   * Phase 2 (ADR-0018): what a repeated delivery may do (`EffectGuarantee`). Absent: `lookup`.
   * An effector that requires approval must be `idempotent`.
   */
  readonly guarantee?: EffectGuarantee;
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
  /**
   * Phase 2 (P2-08): whether a new run may start under the spend windows of its workflow, the
   * groups owning its repository, and its repository's factory.yaml. Pure. Absent: no windows
   * are checked, as in Phase 1.
   */
  admit?(input: BudgetAdmissionInput): BudgetAdmission;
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

// ─── Phase 2: the coordinator's authority (P2-00b, ADR-0018) ──────────────────────────────────

/**
 * Who may write the team's log, as every node persists it. Core (P2-01a) keeps it in the store,
 * changes it only in the transaction that appends the epoch's first event
 * (`coordinator.epoch_bumped`), and refuses commands, timers, effect dispatch and lease claims
 * on a node that doesn't hold it. Sync carries each change in the commit that made it
 * (`AuthorityChange` in `@agentrail/sync`).
 *
 * Terms. The *coordinator epoch* is core's lease `generation`: it rises by one on every
 * promotion. The *lease epoch* is the per-stream counter in `Fence.epoch`, which rises on every
 * claim. A fence names both, so a lease from before a promotion is refused even if its stream
 * counter matches.
 */
export type CoordinatorAuthority = {
  /** The coordinator epoch (core's lease generation). Two coordinators never share one. */
  epoch: number;
  /** The node that holds it: its transport identity (the tailnet host name, or the unix id). */
  coordinator: NodeId;
  /**
   * The writer id its events and commits carry: the node id at epoch 1, `<node>.e<epoch>` at
   * every later epoch, so no writer id ever spans two tenures.
   */
  writer: NodeId;
  /** The coordinator's stable transport key, so another machine can't claim its node id. */
  key: string;
  /**
   * The last commit of the previous epoch this one builds on, as `<writer>:<commit seq>` plus
   * its chain hash. Absent at epoch 1.
   */
  adopted?: { writer: NodeId; seq: number; chain: Sha256 };
  /**
   * How the epoch began. `initial`: `factory up` or `factory team init`. `handoff`: the old
   * coordinator retired and named this one (lossless). `recovery`: the old one was unreachable and
   * an operator promoted this one (lossy; dispatch waits for `factory coordinator resume`).
   */
  how: "initial" | "handoff" | "recovery";
  /** `recovery` only: who promoted it and what they confirmed about the old coordinator. */
  fencedBy?: { operator: Principal; confirmed: FenceCheck[]; at: string };
};

/** What an operator confirms before a recovery promotion. The first is required. */
export type FenceCheck =
  /** The old coordinator's process is stopped and won't restart as coordinator. */
  | "old_coordinator_stopped"
  /** The GitHub App key the old coordinator used is deleted, and an hour has passed since. */
  | "forge_key_rotated"
  /** The model API keys the old coordinator held are revoked. */
  | "model_keys_rotated";

/**
 * This node's place, as core reports it (`engine.authority()`, P2-01a). Only `coordinator`
 * dispatches effects; `coordinator` and `recovering` take commands, fire timers and grant leases;
 * every other state refuses all four (`not-authority`).
 */
export type AuthorityState =
  | { state: "coordinator"; authority: CoordinatorAuthority }
  /** A recovery promotion that `factory coordinator resume` hasn't released: no effect dispatch. */
  | { state: "recovering"; authority: CoordinatorAuthority }
  /** Draining for a handoff: no commands, timers, grants or new dispatch. */
  | { state: "handing_off"; authority: CoordinatorAuthority; successor: NodeId }
  /** Retired: it hands every request to `successor`, and never writes again under its writer id. */
  | { state: "retired"; authority: CoordinatorAuthority; successor: NodeId }
  /** A replica or standby, following `following` once it has one. */
  | { state: "replica"; following?: CoordinatorAuthority };

/**
 * The blobs an event makes the coordinator read to resume or decide a run: pinned configuration,
 * triage content, inputs and outputs, resume archives, transcripts, feedback, intake payloads. A
 * standby fetches every one as it ingests, so it can take over (ADR-0018). P2-02 implements it for
 * the run domain; the directory domain references none.
 */
export type BlobReferences = (event: EventEnvelope) => readonly Sha256[];

// ─── Phase 2: effect guarantees (P2-00b, ADR-0018) ────────────────────────────────────────────

/**
 * What an effector guarantees when the same effect is delivered twice (a restart, a visibility
 * timeout, a promotion). Declared on `Effector.guarantee`; absent means `lookup`, Phase 1's
 * assumption.
 *
 * - `idempotent`: the receiver refuses or ignores a repeat atomically, by a natural key or a
 *   conditional write (one open pull request per head and base; a merge guarded by the head
 *   SHA). Redelivered freely.
 * - `lookup`: the effector looks for an earlier result before acting (a comment's hidden
 *   marker). A repeat can still land when the first call commits at the provider after the
 *   lookup, so a redelivery waits `EffectAmbiguityMs` after the effect's `effect.started`
 *   before it looks, and an effect whose lookup can't settle it fails `outcome_unknown` for a
 *   person to reconcile. Such an effector may not require approval.
 * - `at_least_once`: notifications and outbound webhooks. Each carries a key the receiver may
 *   use to drop repeats; nothing the factory relies on depends on it.
 *
 * An effector that `requiresApproval` must be `idempotent`.
 */
export type EffectGuarantee = "idempotent" | "lookup" | "at_least_once";

/**
 * How long a redelivered `lookup` effect waits after its last `effect.started` before it looks.
 * Longer than any effector's request timeout, so the first call has ended on the factory's side.
 */
export type EffectAmbiguityMs = 120_000;

/** The `ErrorInfo.code` of an `effect.failed` whose outcome a lookup couldn't settle. */
export type OutcomeUnknown = "outcome_unknown";

// ─── Phase 2: workers in other processes (P2-00, P2-00b, ADR-0014) ────────────────────────────

/**
 * Who holds what. Upstream credentials (the forge token, the model API key, MCP grants) stay with
 * the coordinator. A worker gets, per lease, a git session and a model-proxy token, and relays
 * the sandbox's git and model traffic to the coordinator (ADR-0014). The coordinator revokes both
 * when the lease is released, reclaimed or canceled, within one heartbeat of its expiry, and when
 * it retires. Their `expiresAt` is a hard cap, not the lease's expiry: renewing a lease never
 * reissues them.
 *
 * Wire rule. Every `Result` that crosses a process boundary has a JSON value on success, never
 * `undefined` (JSON would drop it): `{ "ok": true, "value": { … } }`.
 */

/** A lease id: `<runId>:<stage id>:<attempt>:g<generation>e<lease epoch>`, so it names the fence. */
export type LeaseId = `${string}:${string}:${number}:g${number}e${number}`;

/** What a worker says about itself when it connects. */
export type WorkerHello = {
  /** The worker protocol version it speaks. */
  protocol: 1;
  /** The `factory` version, for the node list. */
  version: string;
  /** Pools it offers to serve. The coordinator cuts this down to what its grant allows. */
  pools: string[];
  /** Sandbox provider types configured here, such as `docker` or `ssh`. */
  providers: string[];
  /** Harnesses it can run, such as `claude-code`, `codex`. */
  harnesses: string[];
  capacity: { agents: number };
  /** The highest coordinator epoch this worker has seen. A diagnostic: it never stops anyone. */
  epochSeen: number;
};

export type WorkerWelcome = {
  coordinator: NodeId;
  epoch: number;
  /** The pools this worker may serve: what it offered, cut down to its grant. */
  pools: string[];
  /**
   * The tags pools match against (`pool.worker_tags`), from the node's grant. A worker can't
   * declare its own: tags decide where sensitive work may run.
   */
  tags: string[];
  leaseTtlMs: number;
  heartbeatMs: number;
  /** The coordinator's clock when it answered (ms since the epoch), for a skew warning only. */
  serverTime: number;
};

export type WorkClaim = {
  /**
   * Chosen by the worker, unique per claim. A claim retried with the same id while its lease is
   * live gets the same assignment, so a lost reply doesn't strand a lease until it expires.
   */
  claimId: string;
  /** Agent slots free now. */
  free: number;
  /** Only these pools, a subset of the welcome's. Omitted: all of them. */
  pools?: string[];
  /** Long-poll: the longest the coordinator may hold the request when nothing is ready. */
  waitMs: number;
};

/** A lease as the worker holds it. The fence goes back with every renewal and report. */
export type LeaseGrant = {
  leaseId: LeaseId;
  fence: Fence;
  /** The coordinator's clock; informational. The worker times the lease on its own clocks. */
  expiresAt: number;
  ttlMs: number;
  heartbeatMs: number;
};

/**
 * What an attempt may reach outside its sandbox, minted for this lease only. Secrets: the worker
 * holds them in memory and never writes or logs them.
 */
export type AttemptAccess = {
  /**
   * The git session the coordinator opened for the request's `pushRef` (or fetch only). The
   * worker routes it through its relay: `http://<relay>/git/<session id>/<secret>` for the
   * session's `http://<proxy>/<session id>/<secret>` (`DATA_PLANE` in `@agentrail/sync`).
   */
  git?: GitSession;
  /** The model proxy token for this lease, added by the worker's egress gateway. */
  model?: { token: string; expiresAt: number };
};

export type AttemptAssignment = {
  claimId: string;
  lease: LeaseGrant;
  /** Built by the coordinator, as the one-process scheduler builds it today, and kept by it. */
  request: AgentStageRequest;
  access: AttemptAccess;
};

export type LeaseRenewal = { leaseId: LeaseId; expiresAt: number; ttlMs: number };

/**
 * An attempt's result as a worker reports it. Every blob the outcome names (transcript, resume
 * archive, content artifacts) is uploaded first, under the same lease. Before recording anything
 * the coordinator checks:
 *
 * - each named blob has an upload receipt under this lease's full fence, with the hash and size
 *   (a PUT of bytes it already held still writes one);
 * - a `git/change` artifact equals the one the coordinator builds itself: `repo`, `baseRef` and
 *   `baseSha` from the request it kept, `ref` = its `pushRef`, and `headSha` = the `newSha` of
 *   the session's last accepted push to that ref. Any field that differs is `invalid_report`;
 * - the report validates and is within `SYNC_LIMITS.requestBytes`.
 */
export type AttemptReport = { outcome: AgentStageOutcome };

/** The answer to a report. `duplicate`: an identical report under this lease landed before. */
export type ReportAccepted = { leaseId: LeaseId; duplicate: boolean };

export type ReleaseAccepted = { leaseId: LeaseId };

export type WorkerRefusal = {
  code: /** The lease isn't current. Stop the attempt; `reason` says why. */
    | "stale_fence"
    /** This coordinator is handing off or retired; `coordinator` names its successor. */
    | "stale_epoch"
    /** This node is a replica; `coordinator` names where to go. */
    | "not_coordinator"
    /** The caller isn't a worker, or may not serve that pool. */
    | "not_allowed"
    /** The report names a blob with no upload receipt under this lease. */
    | "blob_missing"
    /** The report failed validation, or differs from the report already recorded. */
    | "invalid_report"
    /** Try again after `retryAfterMs`. */
    | "unavailable";
  message: string;
  /** For `stale_fence`. */
  reason?: "expired" | "reclaimed" | "released" | "canceled" | "superseded";
  epoch?: number;
  coordinator?: NodeId;
  retryAfterMs?: number;
};

/**
 * The coordinator's side of the worker protocol, implemented by @agentrail/workflow (P2-02) and
 * carried over the wire by @agentrail/sync (`WORKER_ROUTES`). `worker` is always the node id the
 * transport authenticated, never one taken from a request body. Solo `factory up` calls the same
 * interface in-process, so there is one code path.
 *
 * - **At most once per lease.** `report` is keyed by the lease id. An identical retry gets the
 *   first answer (`duplicate: true`), even after the lease has ended: the receipt is read before
 *   the fence (core, P2-01a). A different report under the same lease is `invalid_report`. A new
 *   report under a fence core refuses is `stale_fence`; if another lease was granted for the
 *   attempt meanwhile, the coordinator records `lease.conflict_detected` naming both leases, once
 *   (its key is `conflict:<stale lease id>:<current lease id>`).
 * - **Failure paths.** A grant that fails after the claim (the session or the token) revokes what
 *   it opened and releases the lease before answering `unavailable`. A lost assignment reply is
 *   recovered by retrying the claim with its `claimId`; otherwise the lease expires.
 */
export interface WorkerService {
  hello(worker: NodeId, hello: WorkerHello): Promise<Result<WorkerWelcome, WorkerRefusal>>;
  /** Long-polls for one attempt. `null`: nothing was ready within `waitMs`. */
  claim(
    worker: NodeId,
    claim: WorkClaim,
    signal: AbortSignal,
  ): Promise<Result<AttemptAssignment | null, WorkerRefusal>>;
  renew(worker: NodeId, fence: Fence): Promise<Result<LeaseRenewal, WorkerRefusal>>;
  report(
    worker: NodeId,
    fence: Fence,
    report: AttemptReport,
  ): Promise<Result<ReportAccepted, WorkerRefusal>>;
  /** Hands the lease back unfinished (shutdown), so the attempt is offered again at once. */
  release(
    worker: NodeId,
    fence: Fence,
    reason: "shutdown",
  ): Promise<Result<ReleaseAccepted, WorkerRefusal>>;
}

// ─── Phase 2: people (P2-00, P2-00b, ADR-0015) ────────────────────────────────────────────────

/**
 * The read side of the coordinator's directory: who an identity is, what roles they hold, who a
 * reference names, and whether two principals may be one person. Implemented by
 * @agentrail/directory (P2-03) over the directory's events, and for solo mode over the owner
 * alone. Pure over one snapshot of the directory's projection, which keeps every binding ever
 * made. The run decider reads it from the same transaction as the command it decides (ADR-0015).
 *
 * Principal ids (ADR-0015). A directory user is `user:<id>`, where the id always contains `.` or
 * `_` (`alice.chen`), so it can never be a GitHub login. An identity the directory doesn't bind
 * is `user:<login>` for GitHub (Phase 1's form) and `user:<kind>/<id>` otherwise
 * (`user:slack/T0ACME42/U0BOB`). Identity principals never hold roles, bound or not: resolve
 * them first.
 */
export interface DirectoryView {
  readonly mode: "solo" | "team";
  /**
   * The principal an identity names now: the user it is bound to, else its identity principal.
   * A GitHub identity matches a binding by its numeric `id` when both carry one, else by login.
   */
  resolve(identity: Identity): Principal;
  /**
   * Every principal that has named the same person, ever: the principal itself; for an identity
   * principal, each user it was bound to at any time; for a user, each identity principal bound
   * to them at any time. Unbinding never removes an alias.
   */
  aliases(principal: Principal): Principal[];
  /**
   * Whether two principals may be one person: their aliases meet. Separation of duties excludes
   * on this, so a rebinding can only add exclusions, never remove one. In solo mode it is Phase
   * 1's account comparison (a user and a bot with one login are one account).
   */
  samePerson(a: Principal, b: Principal): boolean;
  user(id: string): User | undefined;
  /** Roles with implications expanded. Identity principals, deactivated and unknown users: none. */
  roles(principal: Principal): Role[];
  /**
   * The active users a reference names: `user:x` itself, `team:x` and `group:x` members,
   * `role:x` holders (implications expanded). Undefined: the reference names nothing known. In
   * solo mode every `role:` reference is undefined, as in Phase 1, so the policy's fallback
   * applies.
   */
  expand(ref: PrincipalRef): Principal[] | undefined;
  /**
   * Whether `principal` may take `action` (ADR-0015's table). `run.requester` decides
   * `runs.act_own`, compared with `samePerson`. In solo mode the owner may do everything, and so
   * may every principal for `approvals.decide` (eligibility is left to the policy, as in Phase 1).
   */
  can(principal: Principal, action: AccessAction, run?: { requester: Principal }): boolean;
  /** The groups owning a repository ("owner/name"), by their `repos` globs. */
  owners(repo: string): Group[];
}

// ─── Phase 2: spend windows (P2-00, P2-00b, P2-08) ────────────────────────────────────────────

/**
 * One increment of spend, from one usage record, for budget windows. Windows sum deltas, never
 * cumulative totals, so a run that crosses midnight counts in each day what it spent in it.
 */
export type SpendDelta = {
  /** The usage record's id (the event that recorded it), so one spend is counted once. */
  id: string;
  runId: string;
  workflow: string;
  repo?: string;
  /** The groups owning `repo` when the spend was recorded; a later regrouping doesn't move it. */
  groups: string[];
  /** This increment, in USD. */
  usd: number;
  /** When it was spent (ms since the epoch), which decides its UTC day and month. */
  at: number;
};

/**
 * What a run that hasn't finished holds against the windows: its admitted estimate, less what it
 * has spent since. It holds `max(usd - spentUsd, 0)` in every window that contains `now`, and
 * nothing once the run ends.
 */
export type BudgetReservation = {
  runId: string;
  workflow: string;
  repo?: string;
  groups: string[];
  /** Reserved at admission. */
  usd: number;
  /** Spent by the run since its admission (the sum of its deltas). */
  spentUsd: number;
  /** When it was admitted. */
  at: number;
};

export type BudgetScope =
  | { kind: "workflow"; name: string }
  | { kind: "group"; id: string }
  /** The repository's factory.yaml `budgets.daily` / `budgets.monthly`. */
  | { kind: "factory" };

/**
 * Admission is pure. The engine makes it atomic (P2-40): it decides it inside the transaction
 * that starts the run, over spend and reservations read in that transaction, and records the
 * reservation there, so two runs starting at once can't both pass one remaining limit.
 */
export type BudgetAdmissionInput = {
  workflow: string;
  repo?: string;
  /** The run's repository's factory.yaml budgets. */
  factory?: Budgets;
  /** The groups owning the repository (`DirectoryView.owners`), with their budgets. */
  groups: Group[];
  /** Spend deltas in the windows that contain `now`: at least this UTC month's. */
  spend: SpendDelta[];
  /** The reservations of every run that hasn't finished. */
  reservations: BudgetReservation[];
  /** The run's expected cost (the estimate's `expected`), reserved if it is admitted. */
  expectedUsd?: number;
  now: number;
};

export type BudgetAdmission =
  | {
      ok: true;
      /** What to record for the run: `expectedUsd` (0 without one), against these scopes. */
      reservation: { usd: number; scopes: BudgetScope[] };
    }
  | {
      ok: false;
      /** The first window, in the order workflow, group, factory, that the run would exceed. */
      scope: BudgetScope;
      window: "daily" | "monthly";
      limitUsd: number;
      /** Deltas in the window. */
      spentUsd: number;
      /** What open reservations hold in the window. */
      reservedUsd: number;
    };
