/**
 * The run decider: `(command, run, now) → catalog facts`, or a refusal with an `ActionRefusal`
 * code. Pure: no I/O and no clock (`now` comes from the core engine, which stamps the facts with
 * it). It decides through the fold: each fact is folded into a working copy of the run before the
 * next is chosen, so a decision can never disagree with its replay.
 *
 * Guards ported from packages/runs (Phase 0's provisional machine):
 * - separation of duties: the requester, the initiator, the agent and the last pusher never
 *   approve a change, waive a gate or settle an inconclusive one, whatever the policy says;
 * - a decision, waiver or resolution names the artifact hash the person saw; a stale one is refused;
 * - a gate failure goes back to the agent at most `max_gate_retries` times, and the same failure
 *   fingerprint twice in a row blocks at once; guidance reopens the stage without replenishing
 *   the automatic retries;
 * - a gate `error` (after the verifier's own retry) blocks as `gate_error`, owned by the workflow
 *   maintainer, and `retry` re-runs the pass without using an agent retry;
 * - only `soft_mandatory` gates can be waived, with a written reason of at least 10 characters;
 * - an effector that requires approval runs only with a satisfied approval bound to the current
 *   hash of the artifact it applies, and only the effector presenting that approval starts it;
 * - `applying` can't be canceled, and nothing changes a final run except recording effects.
 *
 * Phase 2 (P2-24):
 * - An attempt whose profile grants MCP servers waits for its connection check before it is
 *   offered to a worker (preflight.ts): missing connections block the run `needs_connection`,
 *   and a check that couldn't run is retried.
 * - In team mode (ADR-0015) the identity checks go through the `DirectoryView` the engine read
 *   in the command's own transaction: every action's `authenticatedBy` must still name its actor
 *   and the actor's role must allow the action (`canActAs`); steering is `runs.act_own` on one's
 *   own run or `runs.act_any`; overriding a gate is `gates.operate`; and every exclusion compares
 *   people by `samePerson`. Without a team directory, everything is as in Phase 1.
 *
 * Phase 2 (P2-37): a `fanout` stage (fanout.ts) runs its branches in parallel, each with its own
 * lease and attempts, decided here like an agent attempt but kept out of the run's position: a
 * branch's events name it in `stage.branch`. Once every branch has settled, selection keeps the
 * best candidates and makes the first one's outputs the run's, or `integrate` merges the
 * partitions' branches and the gates run again on the merge.
 *
 * Wave 4 (P2-40a, ADR-0019):
 * - The transaction that starts a run reads the team policy (`deps.teamPolicy`) and refuses the
 *   start when it is no longer the one the run's config was compiled under (`stale_policy`,
 *   which undoes the transaction: the coordinator compiles again and resubmits under the key).
 * - Admission: with a budget policy that admits, the start transaction admits the run under its
 *   spend windows over the budget book read in the same transaction, and records
 *   `budget.reserved`, or blocks it `budget_exceeded` with `blocked.budget`, owned by the
 *   window's owner, until a retry, an over-budget retry by that owner, or the window's end. The
 *   reservation is released in the transaction of the run's final status (`budget.released`).
 * - Each agent stage's task profile is chosen from the eligible set (the pinned profiles, cut to
 *   the workflow's `spec.profiles`): the one named, else the first whose `match` holds
 *   (`stage.started.profileBy`); a named one outside it blocks `policy_denied`.
 * - The pinned policy is checked again at run time: what it allows when a stage starts, what it
 *   never auto-approves when an approval would be, and the effectors it wants approved.
 */
import type {
  AccessAction,
  Actor,
  AgentStage,
  ApprovalChannel,
  Decision as ApprovalDecision,
  ApprovalPolicySpec,
  ApprovalRequirements,
  ApprovalStage,
  Binding,
  BlockedDetail,
  BudgetBlock,
  DirectoryAuthentication,
  EffectStage,
  ErrorInfo,
  EventEnvelope,
  EvidenceRef,
  Exclusion,
  FactoryEvent,
  FanoutStage,
  GateStage,
  Group,
  IntakeEventReceivedPayload,
  Limits,
  Principal,
  RiskTier,
  Role,
  RunActionRequest,
  RunStatus,
  SpawnStage,
  Stage,
  StageInstance,
  TemplatePin,
  TimerPurpose,
  Usage,
  VerifyLiveStage,
  WorkItem,
} from "@agentrail/contracts";
import type { Fact, Json } from "@agentrail/core";
import { parseGlobs } from "@agentrail/gates";
import { budgetBookOf, dayWindow, monthWindow } from "./budget-book.ts";
import { digestOf, gitChangeHash, sha256Hex } from "./canonical.ts";
import {
  type ChangeStats,
  classify,
  evalCondition,
  isTemplate,
  NO_CHANGE,
  renderTemplate,
  renderValue,
  scopeOf,
  tierAbove,
  UNKNOWN_CHANGE,
} from "./cel.ts";
import type { CompiledWorkflow } from "./compile.ts";
import type {
  ApprovalOpened,
  ApprovalParties,
  ApprovalPolicies,
  ApprovalState,
  BudgetAdmission,
  BudgetBook,
  BudgetPolicy,
  BudgetScope,
  BudgetStatus,
  DirectoryView,
  EffectAmbiguityMs,
  EffectGuarantee,
  IntegrationResult,
  MissingConnection,
  OutcomeUnknown,
  ProducedArtifact,
  SpawnOrigin,
  TeamPolicyView,
  TriageResult,
} from "./contract.ts";
import {
  branchAgent,
  branchGates,
  branchGitBranch,
  branchName,
  branchPushRef,
  type Candidate,
  fanoutOf,
  INTEGRATE_RETRY_MS,
  INTEGRATE_TRIES,
  integrateRef,
  integrateTimerId,
  leaseStreamOf,
  mergedGates,
  metricsOf,
  noteDigest,
  noteIdOf,
  parseIntegrateTimer,
  parseSelection,
  partitionViolation,
  passGatesOf,
  type Ranking,
  rankCandidates,
  selectionOption,
  selectionQuestionId,
  widthOf,
} from "./fanout.ts";
import { allowedModels, harnessRefusal, modelRefusal, restrictsModels } from "./floors.ts";
import { issueStatus } from "./issue-status.ts";
import type { PullState, RevertFound } from "./observe.ts";
import {
  CHECKING_CONNECTIONS,
  type ConnectionNeed,
  connectionName,
  missingOf,
  needsOf,
  PREFLIGHT_MAX_RETRY_MS,
  PREFLIGHT_RECHECK_MS,
  PREFLIGHT_RETRY_MS,
  type PreflightResultBody,
  type PreflightRules,
  parsePreflightTimer,
  preflightTimerId,
} from "./preflight.ts";
import { conflictTimerId, parseConflictTimer } from "./reservations.ts";
import { durationMs } from "./simple.ts";
import {
  checkTaskList,
  childCap,
  type Lineage,
  parseSpawnTimer,
  producedBy,
  SPAWN_LIMITS,
  SPAWN_RETRY_MS,
  SPAWN_TRIES,
  type SpawnResultBody,
  singleTask,
  spawnedIds,
  spawnKey,
  spawnTimerId,
  TASKS_TYPE,
  taskListOf,
} from "./spawn.ts";
import {
  type AgentAttempt,
  type ApprovalRecord,
  type ArtifactRecord,
  agentAttempt,
  agentAttempts,
  type BranchRecord,
  branchStage,
  type Current,
  currentChange,
  type EffectRecord,
  type FanoutRecord,
  feedbackText,
  foldRun,
  type GateRecord,
  isIssueStatus,
  isReviewResponse,
  type LeaseRecord,
  type LineComment,
  latestPull,
  openPreviews,
  type PassRecord,
  parsePreviewId,
  pendingGuidance,
  previewIdOf,
  REVIEW_RESPONSE,
  REVIEW_RESPONSE_BYTES,
  type RunView,
  recordedStats,
  revertKeyOf,
  sameStageInstance,
  TERMINAL,
  TRANSCRIPT_TYPE,
  windowTimerOf,
} from "./state.ts";

// ─── Commands ─────────────────────────────────────────────────────────────────────────────────

/** An agent stage outcome as the worker reports it: the resume bundle is stored, by hash. */
export type OutcomeBody =
  | {
      kind: "submitted";
      artifacts: ProducedArtifact[];
      usage: Usage;
      summary?: string;
      transcript?: EvidenceRef;
      resume?: string;
    }
  | {
      kind: "question";
      questionId: string;
      question: string;
      options?: string[];
      usage: Usage;
      resume?: string;
      transcript?: EvidenceRef;
    }
  | { kind: "no_op"; reason: string; usage: Usage; transcript?: EvidenceRef }
  | { kind: "budget_exceeded"; usage: Usage; resume?: string; transcript?: EvidenceRef }
  | {
      kind: "failed";
      error: ErrorInfo;
      retryable: boolean;
      usage: Usage;
      resume?: string;
      transcript?: EvidenceRef;
    }
  | { kind: "canceled"; usage: Usage };

/** A merge's answer as the `integrate_result` command carries it. */
export type IntegrateResultBody =
  | {
      ok: true;
      value: IntegrationResult;
      /**
       * The merged change's paths and size, read by the scheduler before this answer is decided
       * (P2-R3a H8), or `unknown` when they couldn't be read. Absent from a row delivered before
       * Wave 3b: read from the cache, and unknown when it has none.
       */
      stats?: ChangeStats | typeof UNKNOWN_CHANGE;
    }
  | { ok: false; error: ErrorInfo & { retryable?: boolean } }
  /** The run had moved past it when the row was delivered: nothing was merged. */
  | { skipped: true };

export type EffectResultBody =
  | { ok: true; result: Record<string, unknown>; externalUrl?: string }
  | { ok: false; error: ErrorInfo; retryable: boolean };

export type RunCommand =
  | {
      type: "submit";
      runId: string;
      /** The work item without `createdAt`: the decision stamps it, so a retried delivery is the same command. */
      workItem: Omit<WorkItem, "createdAt">;
      template: TemplatePin;
      configDigest: string;
      params?: Record<string, unknown>;
      initiator: Principal;
      /**
       * Wave 4 (ADR-0019 §6): the run's expected cost, from the coordinator's estimate before it
       * submitted (pure over the ledger). Admission reserves it, capped by the run's own cost
       * limit. Absent when there is no estimate: the run's limit is reserved instead, or nothing.
       */
      estimateUsd?: number;
      /**
       * Wave 4 (P2-40b): where a spawned child came from, as the coordinator read it from the
       * parent's own row (`spawnedBy`): `run.created` records `parentRunId` and `riskFloor`, and
       * the run waits blocked as `waiting_on_dependency` until what it depends on has merged.
       */
      spawn?: SpawnOrigin;
    }
  | { type: "intake"; payload: IntakeEventReceivedPayload }
  | {
      type: "lease_granted";
      stage: StageInstance;
      leaseId: string;
      epoch: number;
      worker: string;
      expiresAt: number;
      heartbeatSeconds: number;
      /** The lease this one replaces, when the scheduler reclaimed an expired attempt. */
      replaces?: string;
    }
  | { type: "lease_released"; stage: StageInstance; leaseId: string }
  /**
   * Phase 2 (ADR-0014): a worker reported under a lease that had ended while another lease was
   * granted for the same attempt, so the attempt ran twice. Keyed `conflict:<stale>:<current>`.
   */
  | { type: "lease_conflict"; stage: StageInstance; leaseIds: [string, string] }
  /**
   * A scheduler found the attempt's lease expired (its worker stopped renewing it) and holds the
   * stream now. The run is `stalled` until a worker runs the attempt again.
   */
  | { type: "lease_expired"; stage: StageInstance; leaseId: string }
  | {
      type: "agent_outcome";
      stage: StageInstance;
      leaseId: string;
      outcome: OutcomeBody;
      /** What the submitted change touches, for the risk rules. */
      change?: ChangeStats;
    }
  | { type: "gate_events"; passId: string; events: { type: string; payload: Json }[] }
  | {
      type: "gate_pass_finished";
      passId: string;
      outcome: "satisfied" | "failed" | "error" | "inconclusive";
      feedback?: { hash: string };
    }
  | {
      type: "open_approval";
      stage: StageInstance;
      resolver: {
        codeowners?: string;
        changedPaths?: string[];
        teams?: Record<string, Principal[]>;
      };
    }
  /**
   * What the scheduler saw of a pull request: the merge it queued (`merge`, keyed by the merge
   * effect) or the revert it opened (`revert`). Sent only when there is news: merged, closed, or
   * out of the queue.
   */
  | { type: "observed"; subject: "merge" | "revert"; key: string; pull: PullState }
  /** A `verify_live` gate's result on the commit that landed. */
  | {
      type: "live_result";
      passId: string;
      gate: string;
      result: "pass" | "fail" | "error";
      summary: string;
    }
  /** The revert watch's search, through the outbox when its timer fired. */
  | {
      type: "revert_watch_result";
      timerId: string;
      result:
        | { ok: true; found: RevertFound | null }
        | { ok: false; error: ErrorInfo; retryable: boolean }
        | null;
    }
  | { type: "finish_reviews"; approvalId: string }
  | { type: "effect_started"; key: string }
  | { type: "effect_result"; key: string; result: EffectResultBody | { skipped: true } | null }
  | { type: "timer_fired"; timerId: string; purpose: TimerPurpose }
  /**
   * A connection check's result (preflight.ts), through the outbox when its timer fired. `null`:
   * the check returned something JSON can't carry, which counts as a check that couldn't run.
   */
  | { type: "preflight_result"; timerId: string; result: PreflightResultBody | null }
  /** A connection changed (or may have): a run waiting on one checks again now. */
  | { type: "preflight_recheck" }
  /**
   * Phase 2 (P2-37): a fanout branch appends a note to the run's blackboard, under the lease it
   * holds (core checks it in this command's transaction, `fencedBy`, P2-R3d H3). `previousDigest`
   * is the revision it read; a write over another is refused.
   */
  | {
      type: "blackboard_append";
      stage: StageInstance;
      leaseId: string;
      text: string;
      previousDigest?: string;
    }
  /** Phase 2 (P2-37): the merge of a partitioned fanout's branches, through the outbox. */
  | { type: "integrate_result"; timerId: string; result: IntegrateResultBody | null }
  /**
   * Wave 4 (ADR-0020 §5, P2-40b): what a worker's executor did with the live guidance its lease's
   * renewals carried, under the lease it holds (core checks it in this command's transaction).
   * Each guidance still waiting under that lease gets its `session.guidance_delivered`, once.
   */
  | {
      type: "guidance_delivered";
      stage: StageInstance;
      leaseId: string;
      delivered: { id: string; outcome: GuidanceOutcome }[];
    }
  /**
   * Wave 4 (ADR-0020 §4, P2-40b): a worker's report that its attempt's preview port is published,
   * under the lease it holds. Recorded as `preview.opened`, once per `pv:<leaseId>:<port>`.
   */
  | {
      type: "preview_opened";
      stage: StageInstance;
      leaseId: string;
      port: number;
      url: string;
      /** The worker that serves it: the lease's holder. */
      node: string;
    }
  /** The preview stopped before its lease ended (its app died, its port couldn't be published). */
  | {
      type: "preview_closed";
      stage: StageInstance;
      leaseId: string;
      previewId: string;
      detail?: string;
    }
  /**
   * Wave 4 (P2-40b): the creation of a spawn stage's planned children, through the outbox
   * (spawn.ts). `null`: the job returned something JSON can't carry, which counts as a creation
   * that couldn't run.
   */
  | { type: "spawn_result"; timerId: string; result: SpawnResultBody | null }
  /**
   * Wave 4 (P2-40b): a spawned child looks at what it depends on again (one of them merged, or
   * its siblings were just created). It starts once every dependency has merged.
   */
  | { type: "dependency_check" }
  /**
   * Wave 4 (P2-40b): the dispatcher went to reserve a partitioned fanout branch's paths before
   * granting its lease, and another holder's live reservation overlaps them (`PathReservations`).
   * No lease was recorded. The branch waits, the run is `blocked` as `conflict`, and a timer
   * offers the branch again at `retryAt`, when the reservations in its way end.
   */
  | {
      type: "reservation_conflict";
      stage: StageInstance;
      /** This branch's globs that overlap (`blocked.paths`). */
      paths: string[];
      /** The other run, when a run holds them (`blocked.conflictsWith`). */
      conflictsWith?: string;
      /** Who holds them, for the block's text. */
      holders?: string[];
      retryAt: number;
    }
  | {
      type: "action";
      action: RunActionRequest;
      actor: Principal;
      /** Where a decision was made, when not the web app (a GitHub review). Set only by trusted code. */
      channel?: ApprovalChannel;
      reviewApprovalId?: string;
      /**
       * Phase 2 (ADR-0015): the proof the edge authenticated (`Coordinator.act`'s
       * `via.authenticatedBy`), set only by trusted code. In team mode the action is refused
       * unless it still names `actor` in the directory this command's transaction read.
       */
      authenticatedBy?: DirectoryAuthentication;
    };

/** What an executor did with a guidance (`GuidanceDelivery.outcome`). */
export type GuidanceOutcome = "interrupted" | "next_turn" | "injected" | "unsupported";

/** The longest live guidance a person may send (ADR-0020 §5). */
export const LIVE_GUIDANCE_CHARS = 4000;

/**
 * The most live guidance one lease may have waiting. More is refused until the worker reports
 * some delivered: every renewal's answer carries all of it, and the run's row keeps it.
 */
export const LIVE_GUIDANCE_PENDING = 16;

/**
 * The most previews one lease may ever name, open or reported failed: a runner declares one port
 * (ADR-0020 §1), so a lease records a bounded number of `preview.*` events.
 */
export const LEASE_PREVIEWS = 4;

export type DomainDeps = {
  /** Run configurations by `configDigest`. The engine loads a run's before deciding for it. */
  configs: { get(digest: string): CompiledWorkflow | undefined };
  /** JSON content of artifacts by hash (triage results), and change stats by change hash. */
  contents: { get(hash: string): unknown; stats(hash: string): ChangeStats | undefined };
  approvals: EngineApprovalPolicies;
  budget: BudgetPolicy;
  /**
   * Whether an effector needs a satisfied approval; undefined for an unknown effector. Phase 2
   * (ADR-0018): what a repeated delivery of it may do; absent or undefined means `lookup`.
   */
  effectors: {
    requiresApproval(name: string): boolean | undefined;
    guarantee?(name: string): EffectGuarantee | undefined;
  };
  identity: {
    /** The factory's owner: the last-resort approver, and the workflow maintainer in solo mode. */
    owner: Principal;
    /** The bot identity agents act as. */
    agent: Principal;
    /** Who may waive gates and settle inconclusive ones. Default: the owner. */
    overrideActors?: Principal[];
  };
  /** The longest a wait without its own deadline lasts. Default 7 days. */
  waitMs?: number;
  /** Retryable effect failures: how many tries in all, and the first backoff. */
  effectRetries?: { max: number; backoffMs: number };
  /** How long a queued merge may wait for its merge queue before the run blocks. Default 24 h. */
  mergeQueueMs?: number;
  /** How long to poll required checks before failing a direct merge. Default 60 min. */
  mergeChecksMs?: number;
  /** Interval between direct merge attempts while required checks are pending. Default 60 s. */
  mergeChecksPollMs?: number;
  /** How long after the merge the revert watch looks for a revert. Default 14 days. */
  revertWatchMs?: number;
  /**
   * Phase 2 (P2-24): the connection preflight's rules. Absent: no attempt waits for a check,
   * exactly as before.
   */
  preflight?: PreflightRules;
  /**
   * Phase 2 (ADR-0015, P2-24): the directory, read from the projections of the transaction that
   * decides the command (the run domain and the directory domain run in one engine,
   * `composeDomains`). `view` returns undefined while the team has no directory, and then, as
   * when this is absent or the view's mode is `solo`, every identity check is Phase 1's.
   * `approvals` builds the approval policies over that same view, so eligibility, exclusions and
   * the proof are checked against it too; absent, `approvals` above is used as it is.
   */
  directory?: {
    view(views: Readonly<Record<string, unknown>>): DirectoryView | undefined;
    approvals?(directory: DirectoryView): ApprovalPolicies;
  };
  /**
   * Wave 4 (ADR-0019 §3): the team policy, read from the projections of the transaction that
   * decides the command (P2-47's policy domain, composed into the same engine). `view` answers
   * version 0 (or undefined) before the first policy. Absent (solo mode): no run's start checks
   * its pin.
   */
  teamPolicy?: {
    view(views: Readonly<Record<string, unknown>>): TeamPolicyView | undefined;
  };
  /**
   * Wave 4 (P2-40b): what the engine read of other runs for a spawned run before this command
   * (spawn.ts, `loadLineage`): how deep its lineage is, and where each run it depends on stands.
   * Undefined for a run it read nothing for; a run intake started needs none.
   */
  lineage?: { get(runId: string): Lineage | undefined };
};

/**
 * The approval policies, and what the engine uses beyond the contract when the implementation has
 * it: `escalation` resolves a timeout's `escalate_to` (@agentrail/approvals has it). Without it an
 * escalation goes to the approval's current roster.
 */
/** Kept as an alias: `escalation` is now part of the contract's `ApprovalPolicies`. */
export type EngineApprovalPolicies = ApprovalPolicies;

export type Refusal = { code: string; message: string };
export type Decision = { facts: Fact[] } | { refusal: Refusal };

/**
 * Core's lease rows as the transaction that decides a command read them (P2-F77, P2-R1 M7), by
 * lease key (`leaseStreamOf`: the run's stream, or a fanout branch's key): the lease that holds
 * the key at that transaction's clock, read as core's fence check reads it (its holder, epoch,
 * generation and current expiry), or undefined when none does: it ran out, reached its cap, was
 * released, or was never granted. The run's projection can't say this. It records a lease's
 * grant, never its renewals, and keeps an attempt `leased` after its worker stopped, until the
 * sweep reclaims it.
 */
export type LeaseRows = {
  get(
    key: string,
  ): { holder: string; epoch: number; generation: number; expires: number } | undefined;
};

/**
 * A fanout branch's command whose branch no longer held that lease by the time of the transaction
 * deciding it (P2-R3a H9, P2-R3d H3): the branch was canceled, reclaimed, or given to another
 * lease. Core has already checked the lease's own row in that transaction (its exact fence and its
 * current expiry, `fencedBy`); this is the run's half. Not an `ActionRefusal`: the run domain
 * aborts that transaction instead of recording a refusal (`LeaseLapsed`), so no receipt says it
 * was decided, and the dispatcher answers `stale_fence`.
 */
export const LEASE_LAPSED = "lease_lapsed";

/** Thrown by the run domain's `decide` for a `LEASE_LAPSED` refusal: its transaction is undone. */
export class LeaseLapsed extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LeaseLapsed";
  }
}

/**
 * A worker's report or note (an `agent_outcome`, a branch's `blackboard_append`) that this process
 * can't decide yet: the run's pinned configuration isn't loaded (its blob couldn't be read on a
 * cold engine, R3f M2). Not an `ActionRefusal` either: the run domain aborts the transaction
 * (`ConfigUnavailable`), so no receipt says it was decided, nothing is recorded and no head is
 * accepted, and the dispatcher answers `unavailable`, which the worker retries. A retry of one
 * already decided gets its first answer from its receipt, which core reads before deciding.
 */
export const CONFIG_UNAVAILABLE = "config_unavailable";

/** Thrown by the run domain's `decide` for a `CONFIG_UNAVAILABLE` refusal: its transaction is undone. */
export class ConfigUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigUnavailable";
  }
}

/**
 * A run's start whose config was compiled under a team policy that is no longer the
 * coordinator's (ADR-0019 §3): a `team_policy.set` landed between compiling and starting. Not
 * an `ActionRefusal`: the run domain undoes the transaction (`StalePolicy`), so no receipt is
 * written and nothing is recorded, and the engine answers `stale-policy`: the coordinator
 * compiles again under the policy it reads now and submits once more under the same key.
 */
export const STALE_POLICY = "stale_policy";

/** Thrown by the run domain's `decide` for a `STALE_POLICY` refusal: its transaction is undone. */
export class StalePolicy extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StalePolicy";
  }
}

// ─── The working copy ─────────────────────────────────────────────────────────────────────────

type M = {
  s: RunView;
  now: number;
  iso: string;
  stream: string;
  actor: Actor;
  config: CompiledWorkflow;
  deps: DomainDeps;
  /** The team's directory as this command's transaction read it. Undefined in solo mode. */
  directory?: DirectoryView;
  /** The approval policies for this command: over `directory` in team mode. */
  approvals: ApprovalPolicies;
  /**
   * Wave 4: the team policy this command's transaction read, when the engine has one (team
   * mode); version 0 before the first. Undefined: no policy to check a start against.
   */
  teamPolicy?: TeamPolicyView;
  /** Wave 4: the budget book this command's transaction read. */
  book?: BudgetBook;
  /**
   * A person's `retry` of a block (P2-R3d M1): a merge's statistics the log records as `unknown`
   * are read again for this decision, from this process's description of the change made while
   * preparing it. That is the person's ask to read them again; any other decision reads what the
   * log records, never a process's cache.
   */
  reread?: boolean;
  /** The key of the command being decided: what a live guidance's id is made from. */
  key?: string;
  /** Core's lease rows as this command's transaction read them (P2-F77): live guidance reads them. */
  leases?: LeaseRows;
  facts: Fact[];
};

const DAY = 86_400_000;
const WAITING: ReadonlySet<RunStatus> = new Set([
  "awaiting_input",
  "awaiting_approval",
  "paused",
  "stalled",
  "blocked",
]);

class Refused extends Error {
  readonly refusal: Refusal;
  constructor(code: string, message: string) {
    super(message);
    this.refusal = { code, message };
  }
}
const refuse = (code: string, message: string): never => {
  throw new Refused(code, message);
};

function synthetic(m: M, type: string, payload: unknown): EventEnvelope {
  const seq = m.facts.length;
  return {
    id: `pending:${seq}`,
    node: "pending",
    seq,
    hlc: "",
    type,
    typeVersion: 1,
    stream: m.stream,
    actor: m.actor,
    occurredAt: m.iso,
    payload,
  };
}

function emit(m: M, type: string, payload: Record<string, unknown>) {
  const clean = JSON.parse(JSON.stringify(payload)) as Json;
  const first =
    m.facts.length === 0 &&
    /^[^:]+:\d+$/.test(m.s.lastEventId) &&
    !m.s.lastEventId.startsWith("pending:");
  m.facts.push({
    type,
    typeVersion: 1,
    payload: clean,
    ...(first ? { causationId: m.s.lastEventId as `${string}:${number}` } : {}),
  });
  m.s = foldRun(m.s, synthetic(m, type, clean)) as RunView;
}

const iso = (ms: number) => new Date(ms).toISOString();
const samePrincipal = (a: Principal | undefined, b: Principal | undefined) =>
  a !== undefined && b !== undefined && a.kind === b.kind && a.id === b.id;
/**
 * One forge account, for separation of duties: a person and a bot with the same login are the
 * same account (the factory acting with a person's token is `bot:<login>`, and that account's
 * reviews arrive as `user:<login>`), and logins compare without case.
 */
const accountOf = (p: Principal) =>
  `${p.kind === "user" || p.kind === "bot" ? "account" : p.kind}:${p.id.toLowerCase()}`;
const sameAccount = (a: Principal | undefined, b: Principal | undefined) =>
  a !== undefined && b !== undefined && accountOf(a) === accountOf(b);
/** The same execution: id, attempt and fanout branch. */
const sameStage = (a: StageInstance, b: StageInstance) => sameStageInstance(a, b);

function stages(m: M): Stage[] {
  return m.config.definition.spec.stages;
}
function stageDef(m: M, id: string): Stage | undefined {
  return stages(m).find((s) => s.id === id);
}
function waitMs(m: M) {
  return m.deps.waitMs ?? 7 * DAY;
}

/** The run's budgets: the workflow's defaults over the factory's, as the run pinned them. */
export function limitsOf(config: CompiledWorkflow): Limits {
  return {
    ...(config.factoryDefaults.limits ?? {}),
    ...(config.definition.spec.defaults?.limits ?? {}),
  };
}
/** What `run.created` recorded, else (a log from before Wave 8) the pinned configuration's. */
function runLimits(m: M): Limits {
  return m.s?.limits ?? limitsOf(m.config);
}

/**
 * The run's spend against its budgets. Cost counts every attempt. Time is the agents' active time
 * (`Usage.activeMs`, never the hours a run waits for a person), counted from the last fresh time
 * allowance a person granted with `retry` (`run.status_changed` reason `time_budget_renewed`).
 */
export function runBudget(
  view: RunView,
  limits: Limits,
  budget: BudgetPolicy,
  now: number,
): BudgetStatus {
  const createdAt = Date.parse(view.createdAt);
  const allowance = view.timeAllowance;
  if (!allowance) return budget.status(limits, view.usage, createdAt, now);
  const { max_minutes, max_hours, ...rest } = limits;
  const cost = budget.status(rest, view.usage, createdAt, now);
  const time = budget.status(
    {
      ...(max_minutes === undefined ? {} : { max_minutes }),
      ...(max_hours === undefined ? {} : { max_hours }),
    },
    view.usage.slice(allowance.from),
    Date.parse(allowance.at),
    now,
  );
  const exceeded = cost.exceeded ?? time.exceeded;
  return {
    spentUsd: cost.spentUsd,
    ...(cost.limitUsd === undefined ? {} : { limitUsd: cost.limitUsd }),
    elapsedMs: time.elapsedMs,
    ...(time.limitMs === undefined ? {} : { limitMs: time.limitMs }),
    ...(exceeded ? { exceeded } : {}),
  };
}
const budgetOf = (m: M) => runBudget(m.s, runLimits(m), m.deps.budget, m.now);
function maxGateRetries(m: M, stage: Stage | undefined): number {
  const own = stage && "limits" in stage ? stage.limits?.max_gate_retries : undefined;
  return own ?? runLimits(m).max_gate_retries ?? 2;
}

/**
 * Whether two principals are one party, for exclusions. Team mode: one person by every alias
 * they have ever had (`samePerson`, ADR-0015), so a rebinding can only add exclusions. Solo
 * mode: Phase 1's account comparison.
 */
function sameParty(m: M, a: Principal | undefined, b: Principal | undefined): boolean {
  if (a === undefined || b === undefined) return false;
  return m.directory ? m.directory.samePerson(a, b) : sameAccount(a, b);
}

/**
 * The factory's owner: the last-resort approver and the owner of infrastructure waits. In team
 * mode it is the directory's owner as it stands now, which the owner socket's proof names.
 */
function ownerOf(m: M): Principal {
  return m.directory?.authenticatedPrincipal?.({ kind: "owner_socket" }) ?? m.deps.identity.owner;
}

const ROLES: readonly Role[] = ["viewer", "requester", "approver", "maintainer", "admin"];

/** Team mode: who holds each role now, for `role:` references (`resolverInputs.roles`). */
function rolesOf(m: M): { roles?: Partial<Record<Role, Principal[]>> } {
  if (!m.directory) return {};
  const roles: Partial<Record<Role, Principal[]>> = {};
  for (const role of ROLES) {
    const holders = m.directory.expand(`role:${role}`);
    if (holders) roles[role] = holders;
  }
  return { roles };
}

function lastPusher(m: M): Principal | undefined {
  return currentChange(m.s) ? m.deps.identity.agent : undefined;
}
function parties(m: M): ApprovalParties {
  const pusher = lastPusher(m);
  return {
    requester: m.s.workItem.requester,
    initiator: m.s.initiator,
    agent: m.deps.identity.agent,
    ...(pusher ? { lastPusher: pusher } : {}),
  };
}

/** The CEL scope of the run as it stands. */
export function runScope(
  view: RunView,
  config: CompiledWorkflow,
  deps: DomainDeps,
  change?: ChangeStats | typeof UNKNOWN_CHANGE,
) {
  const decls = config.definition.spec.artifacts ?? {};
  const artifacts: Record<
    string,
    { schema?: NonNullable<(typeof decls)[string]["schema"]>; content?: unknown }
  > = {};
  for (const [name, a] of Object.entries(view.artifacts)) {
    const schema = decls[name]?.schema;
    if (schema === undefined) continue;
    const content = deps.contents.get(a.hash);
    artifacts[name] = { schema, ...(content === undefined ? {} : { content }) };
  }
  return scopeOf({
    workItem: view.workItem,
    params: { ...(config.definition.spec.params ?? {}), ...view.params },
    ...(view.risk ? { risk: view.risk.tier } : {}),
    run: { id: view.runId, status: view.status, ...(view.reason ? { reason: view.reason } : {}) },
    change: change ?? changeStatsOf(view, deps),
    artifacts,
  });
}

/**
 * A change's paths and size as a decision reads them (P2-R3d M1): what the run's log records
 * (a merge's, `fanout.integrated.stats`), else this process's description of it (an agent's
 * change, whose statistics the log doesn't keep). Undefined: neither has them. `reread`: a
 * person's retry, which reads a recorded `unknown` again.
 */
export function changeStats(
  view: RunView,
  deps: DomainDeps,
  hash: string,
  reread = false,
): ChangeStats | typeof UNKNOWN_CHANGE | undefined {
  const recorded = recordedStats(view, hash);
  if (recorded !== undefined && !(reread && recorded === UNKNOWN_CHANGE)) return recorded;
  return deps.contents.stats(hash) ?? recorded;
}

/**
 * What CEL sees of the run's change (P2-R3a H8): its paths and size, an empty change when the run
 * has none yet, and `unknown` when it has one whose statistics aren't known, which is never an
 * empty change: an expression that reads it fails, and the risk rules fail closed. A merge's are
 * the log's (P2-R3d M1).
 */
function changeStatsOf(
  view: RunView,
  deps: DomainDeps,
  reread = false,
): ChangeStats | typeof UNKNOWN_CHANGE {
  const head = currentChange(view);
  if (!head) return NO_CHANGE;
  return changeStats(view, deps, head.hash, reread) ?? UNKNOWN_CHANGE;
}

const scope = (m: M, change?: ChangeStats | typeof UNKNOWN_CHANGE) =>
  runScope(m.s, m.config, m.deps, change ?? changeStatsOf(m.s, m.deps, m.reread));

// ─── Status, waits and blocks ─────────────────────────────────────────────────────────────────

type StatusExtra = {
  reason?: string;
  detail?: string;
  stage?: StageInstance;
  waiting?: { owner: Principal; deadline: string };
  blocked?: BlockedDetail;
};

function status(m: M, to: RunStatus, extra: StatusExtra = {}) {
  const from = m.s.status;
  if (TERMINAL.has(from)) return;
  // A new gate pass (or live pass) starts in the status it is already in.
  if (
    from === to &&
    to !== "queued" &&
    to !== "verifying" &&
    to !== "verifying_live" &&
    !WAITING.has(to)
  )
    return;
  // A wait's deadline (or a merge queue's, or a rollback's) ends with the status it bounds.
  if (m.s.waitTimer !== undefined)
    emit(m, "timer.canceled", { timerId: m.s.waitTimer, reason: "wait_ended" });
  // A run's reservation ends in the transaction of its final status, and nowhere else.
  if (TERMINAL.has(to)) releaseBudget(m);
  // Nothing of a live session outlasts the run: each lease's end closed its own already.
  if (TERMINAL.has(to))
    for (const leaseId of [
      ...(m.s.previews ?? []).map((p) => p.leaseId),
      ...(m.s.guidance ?? []).map((g) => g.leaseId),
    ])
      endSession(m, leaseId, to === "canceled" ? "canceled" : "attempt_ended");
  emit(m, "run.status_changed", { runId: m.s.runId, from, to, ...extra });
  if (TERMINAL.has(to)) {
    for (const t of Object.values(m.s.timers))
      if (t.open) emit(m, "timer.canceled", { timerId: t.timerId, reason: "run_ended" });
    watchForRevert(m);
  }
}

/**
 * A run that landed its change ends, but the change is watched for 14 days: when the window
 * closes, a search of the base branch decides whether it was reverted (`change.reverted`,
 * detected by `revert_watch`). The ledger's outcome follows.
 */
function watchForRevert(m: M) {
  const merged = m.s.merged;
  if (!merged || m.s.reverted || m.s.revertWatch || m.s.status === "rolled_back") return;
  const until = Date.parse(merged.at) + (m.deps.revertWatchMs ?? 14 * DAY);
  setTimer(m, `${m.s.runId}:revert_watch:1`, "revert_watch", until);
}

function setTimer(
  m: M,
  timerId: string,
  purpose: TimerPurpose,
  fireAt: number,
  extra: { approvalId?: string; stage?: StageInstance } = {},
) {
  emit(m, "timer.set", { timerId, purpose, fireAt: iso(fireAt), runId: m.s.runId, ...extra });
}

/** Enters a waiting status, with its owner, deadline and the timer that ends the wait. */
function wait(
  m: M,
  to: RunStatus,
  owner: Principal,
  extra: StatusExtra & { reason: string },
  timer = true,
  deadline = m.now + waitMs(m),
) {
  status(m, to, { ...extra, waiting: { owner, deadline: iso(deadline) } });
  if (timer)
    setTimer(
      m,
      `${m.s.runId}:t${m.s.timerSeq + 1}`,
      to === "awaiting_input" ? "input_expiry" : "wait",
      deadline,
    );
}

const OWNER_OF: Record<string, "requester" | "owner"> = {
  gate_failed: "requester",
  gate_error: "owner",
  outcome_unknown: "owner",
  budget_exceeded: "requester",
  policy_denied: "owner",
  needs_connection: "owner",
  no_capacity: "owner",
  waiting_on_dependency: "requester",
  conflict: "requester",
};

function block(
  m: M,
  reason: string,
  detail: string,
  extra: { stage?: StageInstance; blocked?: BlockedDetail } = {},
  /** The block's deadline, when it keeps one it already has (P2-R3d M3). Default: a new wait. */
  deadline?: number,
) {
  const owner = OWNER_OF[reason] === "requester" ? m.s.workItem.requester : ownerOf(m);
  wait(
    m,
    "blocked",
    owner,
    {
      reason,
      detail,
      ...(extra.stage ? { stage: extra.stage } : {}),
      blocked: extra.blocked ?? {},
    },
    true,
    deadline,
  );
}

// ─── Leases, and what ends with them (ADR-0020) ───────────────────────────────────────────────

/** How a lease ended, for what was served under it (`preview.closed`'s reasons but `failed`). */
type LeaseEnd = "attempt_ended" | "lease_lost" | "canceled";

/**
 * What ends with an attempt's lease, in the transaction that ends it (ADR-0020 §4–§5): each
 * preview still open under it is closed (`preview.closed`: nothing is served past the lease), and
 * guidance still waiting under it is recorded `not_delivered`, so the timeline says so and the
 * person can send it again. Every path that ends a lease goes through `releaseLease` or
 * `expireLease`.
 */
function endSession(m: M, leaseId: string, why: LeaseEnd) {
  for (const p of openPreviews(m.s, leaseId))
    emit(m, "preview.closed", {
      runId: m.s.runId,
      stage: p.stage,
      previewId: p.previewId,
      reason: why,
    });
  for (const g of pendingGuidance(m.s, leaseId))
    emit(m, "session.guidance_delivered", {
      runId: m.s.runId,
      stage: g.stage,
      guidanceId: g.guidanceId,
      outcome: "not_delivered",
      leaseId,
    });
}

/** `lease.released`, and what ends with the lease. */
function releaseLease(
  m: M,
  lease: Pick<LeaseRecord, "leaseId" | "epoch">,
  reason: "completed" | "waiting" | "canceled" | "handed_over",
) {
  emit(m, "lease.released", {
    leaseId: lease.leaseId,
    runId: m.s.runId,
    epoch: lease.epoch,
    reason,
  });
  endSession(m, lease.leaseId, reason === "canceled" ? "canceled" : "attempt_ended");
}

/** `lease.expired` (its worker stopped renewing it, or another lease replaced it), likewise. */
function expireLease(m: M, lease: Pick<LeaseRecord, "leaseId" | "epoch">) {
  emit(m, "lease.expired", { leaseId: lease.leaseId, runId: m.s.runId, epoch: lease.epoch });
  endSession(m, lease.leaseId, "lease_lost");
}

// ─── Budget admission (ADR-0019 §6) ───────────────────────────────────────────────────────────

/** Runs are admitted under their spend windows when the budget policy can admit (P2-08). */
const admits = (m: M) => m.deps.budget.admit !== undefined;

/** A number a catalog event can carry: NaN as 0, infinity as the largest double. */
const finiteUsd = (n: number) =>
  Number.isNaN(n) || n < 0 ? 0 : n === Number.POSITIVE_INFINITY ? Number.MAX_VALUE : n;

type Hold = { usd: number; basis: "estimate" | "run_limit" | "none" };

/**
 * What a run reserves: its estimate, capped by its own cost limit; with no estimate, its limit;
 * with neither, nothing (`basis: none`), though its spend still counts.
 */
function holdFor(m: M, estimateUsd: number | undefined): Hold {
  const limit = runLimits(m).max_cost_usd;
  const cap = typeof limit === "number" && Number.isFinite(limit) && limit >= 0 ? limit : undefined;
  if (estimateUsd !== undefined && Number.isFinite(estimateUsd) && estimateUsd >= 0)
    return { usd: cap === undefined ? estimateUsd : Math.min(estimateUsd, cap), basis: "estimate" };
  if (cap !== undefined) return { usd: cap, basis: "run_limit" };
  return { usd: 0, basis: "none" };
}

/**
 * The hold a run refused at admission is admitted again with: the estimate it recorded
 * (`blocked.budget.expectedUsd`), on the basis it was refused with (P2-R1 L4). The block has no
 * field for the basis, so the refusal's own timer names it (`<run>:admit:<n>:<basis>`, the
 * timer that admits the run again at its window's end, set in the same transaction). A block
 * recorded before that is read back as it was: the run's own limit, nothing, or an estimate.
 */
function heldBefore(m: M, budget: BudgetBlock): Hold {
  const amount = budget.expectedUsd;
  const recorded = refusedBasis(m);
  if (recorded !== undefined) return { usd: amount, basis: recorded };
  if (amount === 0) return { usd: amount, basis: "none" };
  return runLimits(m).max_cost_usd === amount
    ? { usd: amount, basis: "run_limit" }
    : { usd: amount, basis: "estimate" };
}

/** The basis the run's latest refused admission named on its timer, if it named one. */
function refusedBasis(m: M): Hold["basis"] | undefined {
  let latest: { n: number; basis?: Hold["basis"] } | undefined;
  for (const id of Object.keys(m.s.timers)) {
    const t = ADMIT_TIMER.exec(id);
    if (!t) continue;
    const n = Number(t[1]);
    if (latest === undefined || n > latest.n)
      latest = { n, ...(t[2] === undefined ? {} : { basis: t[2] as Hold["basis"] }) };
  }
  return latest?.basis;
}

/** `run.created.groups`: the groups owning the repository, unique; absent when none (solo). */
function groupsField(m: M): { groups?: string[] } {
  const ids = [...new Set(owningGroups(m).map((g) => g.id))];
  return ids.length === 0 ? {} : { groups: ids };
}

/** The groups owning the run's repository, from the directory this transaction read. */
function owningGroups(m: M): Group[] {
  const repo = m.s.workItem.repo;
  return repo !== undefined && m.directory ? m.directory.owners(repo) : [];
}

const dollars = (n: number) => `$${n.toFixed(2)}`;

/** Who may start a run over a window: its scope's owner (ADR-0019 §6). */
function windowOwner(scope: BudgetScope): { action: AccessAction; who: string } {
  return scope.kind === "group" || scope.kind === "team"
    ? { action: "team_policy.manage", who: "an admin" }
    : { action: "runs.act_any", who: "a maintainer" };
}

function windowName(m: M, scope: BudgetScope, window: "daily" | "monthly"): string {
  const repo = m.s.workItem.repo ?? "this repository";
  switch (scope.kind) {
    case "workflow":
      return `The workflow ${scope.name}'s ${window} budget in ${repo}`;
    case "group":
      return `The group ${scope.id}'s ${window} budget`;
    case "factory":
      return `${repo}'s ${window} budget`;
    case "team":
      return `The team's ${window} budget`;
  }
}

function whatToChange(scope: BudgetScope): string {
  switch (scope.kind) {
    case "workflow":
    case "factory":
      return "A maintainer can raise it in factory.yaml, or start the run over budget.";
    case "group":
      return "An admin can raise the group's budget, or start the run over budget.";
    case "team":
      return "An admin can raise it in the team policy, or start the run over budget.";
  }
}

/** The sentence a refused admission shows: what is spent and held, and what to change. */
function budgetSentence(m: M, b: BudgetBlock, hold: Hold): string {
  const ask =
    hold.basis === "run_limit"
      ? `this run's cost limit of ${dollars(b.expectedUsd)}`
      : hold.basis === "none" || b.expectedUsd === 0
        ? "this run"
        : `this run's estimate of ${dollars(b.expectedUsd)}`;
  const held = b.reservedUsd > 0 ? ` and open runs hold ${dollars(b.reservedUsd)}` : "";
  return `${windowName(m, b.scope, b.window)} is ${dollars(b.limitUsd)}: ${dollars(b.spentUsd)} is spent${held}, so ${ask} doesn't fit. ${whatToChange(b.scope)} It is admitted again on its own when the window ends (${b.endsAt}).`.slice(
    0,
    500,
  );
}

type Window = { scope: BudgetScope; window: "daily" | "monthly" };
/** An over-budget retry: the window its block named, its reason, and any further window it passed. */
type Override = Window & { reason: string; passed?: Window[] };

const sameWindow = (a: Window, b: Window) =>
  a.window === b.window &&
  a.scope.kind === b.scope.kind &&
  (a.scope.kind === "workflow"
    ? a.scope.name === (b.scope as { name: string }).name
    : a.scope.kind === "group"
      ? a.scope.id === (b.scope as { id: string }).id
      : true);

/** Admission over the book this transaction read: `admit`'s answer, recording nothing. */
function admission(m: M, hold: Hold, overridden: readonly Window[]): BudgetAdmission {
  const admit = m.deps.budget.admit;
  if (!admit) return { ok: true, reservation: { usd: hold.usd, scopes: [] } };
  const book = m.book ?? budgetBookOf(undefined);
  const repo = m.s.workItem.repo;
  return admit({
    workflow: m.s.template.name,
    ...(repo === undefined ? {} : { repo }),
    ...(m.config.budgets === undefined ? {} : { factory: m.config.budgets }),
    groups: owningGroups(m),
    ...(m.config.policy?.budgets === undefined ? {} : { team: m.config.policy.budgets }),
    ...(overridden.length === 0 ? {} : { overridden: overridden.map((o) => ({ ...o })) }),
    spend: book.spend(monthWindow(m.now)),
    reservations: book.reservations().filter((r) => r.runId !== m.s.runId),
    expectedUsd: hold.usd,
    now: m.now,
  });
}

/**
 * Records an admitted run's reservation (`budget.reserved`), by the command's actor. In team mode
 * it names every group owning the repository at this admission (`groups`, P2-R1b 4), with a limit
 * or not: the membership the book counts its hold and spend under, as `admission` checked it. The
 * scopes name only those with a limit, so a group that gains one later in the window would miss
 * the run.
 */
function reserve(
  m: M,
  hold: Hold,
  admitted: Extract<BudgetAdmission, { ok: true }>,
  override?: Override,
) {
  emit(m, "budget.reserved", {
    runId: m.s.runId,
    usd: finiteUsd(hold.usd),
    basis: hold.basis,
    scopes: admitted.reservation.scopes,
    ...(m.directory ? { groups: [...new Set(owningGroups(m).map((g) => g.id))] } : {}),
    ...(override ? { override } : {}),
  });
}

/**
 * Blocks a refused run `budget_exceeded`, naming the window: owned by the window's owner, and
 * admitted again on its own by a timer at the window's end.
 */
function refuseAdmission(m: M, hold: Hold, refused: Extract<BudgetAdmission, { ok: false }>) {
  const window = refused.window === "daily" ? dayWindow(m.now) : monthWindow(m.now);
  const budget: BudgetBlock = {
    scope: refused.scope,
    window: refused.window,
    limitUsd: finiteUsd(refused.limitUsd),
    spentUsd: finiteUsd(refused.spentUsd),
    reservedUsd: finiteUsd(refused.reservedUsd),
    expectedUsd: finiteUsd(hold.usd),
    endsAt: iso(window.end),
  };
  status(m, "blocked", {
    reason: "budget_exceeded",
    detail: budgetSentence(m, budget, hold),
    blocked: { budget },
    waiting: { owner: ownerOf(m), deadline: iso(window.end) },
  });
  setTimer(m, `${m.s.runId}:admit:${m.s.timerSeq + 1}:${hold.basis}`, "wait", window.end);
}

/**
 * Admits the run in this transaction (`budget.reserved`), or blocks it `budget_exceeded` naming
 * the first window it doesn't fit, until the window ends. Returns whether it was admitted.
 */
function admitRun(m: M, hold: Hold): boolean {
  const result = admission(m, hold, []);
  if (result.ok) reserve(m, hold, result);
  else refuseAdmission(m, hold, result);
  return result.ok;
}

/** Whether a timer is the end of a refused admission's window. */
const ADMIT_TIMER = /:admit:(\d+)(?::(estimate|run_limit|none))?$/;
const isAdmitTimer = (timerId: string) => ADMIT_TIMER.test(timerId);

/** The run's admission block, if it is blocked at admission now. */
function admissionBlock(m: M): BudgetBlock | undefined {
  const cur = m.s.current;
  return cur.kind === "blocked" && cur.reason === "budget_exceeded" ? cur.budget : undefined;
}

/** Admits a run refused at admission again, by the same rule, then starts its first stage. */
function readmit(m: M, budget: BudgetBlock) {
  if (admitRun(m, heldBefore(m, budget))) startRun(m);
}

/** Releases what the run reserved, once: in the transaction of its final status. */
function releaseBudget(m: M) {
  const held = m.s.budget;
  if (held === undefined || held.released) return;
  const spent = m.s.usage.reduce(
    (sum, u) => sum + (Number.isFinite(u.costUsd) && u.costUsd > 0 ? u.costUsd : 0),
    0,
  );
  emit(m, "budget.released", {
    runId: m.s.runId,
    usd: finiteUsd(held.usd),
    spentUsd: finiteUsd(Math.round(spent * 1e6) / 1e6),
  });
}

/** Whether `actor` owns a window: may start a run over it (ADR-0019 §6). */
function ownsWindow(
  m: M,
  actor: Principal,
  proof: DirectoryAuthentication | undefined,
  scope: BudgetScope,
): boolean {
  if (!m.directory) return samePrincipal(actor, ownerOf(m));
  const can = m.directory.canActAs;
  return proof !== undefined && can?.(proof, actor, windowOwner(scope).action) === true;
}

/**
 * An over-budget retry (ADR-0019 §6): by the refusing window's owner only, with a reason of at
 * least 10 characters. It admits the run past the window the block names; the run still
 * reserves its estimate against it. A further window that would refuse it still does, unless
 * the same person owns it too: the retry passes each window its actor owns, in admission's
 * order, and stops at the first one they don't, which blocks the run for that window's owner
 * (an admin owns every window). Each window is passed only by someone who owns it, and a run
 * over two windows of one owner needs one retry, not two that undo each other (the block
 * records no earlier override). `budget.reserved` records the window the block named, and in `override.passed` each further one.
 */
function overBudget(
  m: M,
  actor: Principal,
  proof: DirectoryAuthentication | undefined,
  reason: string,
) {
  const budget = admissionBlock(m);
  if (!budget)
    refuse("not_applicable", "Only a run refused at admission can be started over budget.");
  const b = budget as BudgetBlock;
  if (reason.trim().length < MIN_REASON)
    refuse(
      "reason_required",
      "Starting a run over budget needs a reason of at least 10 characters.",
    );
  if (!ownsWindow(m, actor, proof, b.scope))
    refuse(
      "not_eligible",
      m.directory
        ? `Only ${windowOwner(b.scope).who} can start a run over ${windowName(m, b.scope, b.window).replace(/^The /, "the ")}.`
        : "Only the factory's owner can start a run over budget.",
    );
  const hold = heldBefore(m, b);
  const named: Override = { scope: b.scope, window: b.window, reason: reason.trim() };
  const passed: Window[] = [{ scope: b.scope, window: b.window }];
  for (;;) {
    const result = admission(m, hold, passed);
    if (result.ok) {
      // Every window the retry passed is recorded, not only the one the block named.
      const further = passed.slice(1).map((w) => ({ scope: w.scope, window: w.window }));
      reserve(m, hold, result, further.length === 0 ? named : { ...named, passed: further });
      startRun(m);
      return;
    }
    const next = { scope: result.scope, window: result.window };
    if (passed.some((w) => sameWindow(w, next)) || !ownsWindow(m, actor, proof, next.scope)) {
      refuseAdmission(m, hold, result);
      return;
    }
    passed.push(next);
  }
}

// ─── Advancing through the stage graph ────────────────────────────────────────────────────────

/** Stages before `before` (exclusive) that were skipped and whose `when` holds now. */
function owed(
  m: M,
  after: number,
  before: number,
  alsoRerun: readonly string[] = [],
): Stage | undefined {
  const list = stages(m);
  for (let i = after + 1; i < before; i++) {
    const st = list[i] as Stage;
    if (alsoRerun.includes(st.id)) return st;
    if (!m.s.skipped.includes(st.id)) continue;
    if (st.when === undefined) return st;
    const holds = evalCondition(st.when, scope(m));
    if (holds.ok && holds.value) return st;
  }
  return undefined;
}

/** Continues after `from` completed: owed stages first, then the next in order, skipping `when`s. */
function advance(m: M, from: string) {
  const list = stages(m);
  const index = (id: string | undefined) =>
    id === undefined ? -1 : list.findIndex((s) => s.id === id);
  let at = from;
  for (let guard = 0; guard <= list.length * 3; guard++) {
    const fromIdx = index(at);
    const inDetour = m.s.detour.includes(at);
    let next: Stage | undefined;
    if (inDetour) {
      next = owed(
        m,
        fromIdx,
        index(m.s.cursor),
        m.s.detour.filter((id) => index(id) > fromIdx),
      );
      next ??= list[index(m.s.cursor) + 1];
    } else {
      next = owed(m, -1, fromIdx) ?? list[fromIdx + 1];
    }
    if (next === undefined) {
      finish(m);
      return;
    }
    const entered = enter(m, next);
    if (entered !== "skipped") return;
    at = next.id;
  }
  block(m, "policy_denied", "The workflow's stage graph did not settle.");
}

function finish(m: M) {
  status(m, "succeeded", { reason: "completed", detail: "Every stage of the workflow completed." });
}

/** Starts a stage, or records it skipped when its `when` is false. */
function enter(
  m: M,
  stage: Stage,
  attempt = (m.s.attempts[stage.id] ?? 0) + 1,
): "started" | "skipped" | "blocked" {
  const instance = { id: stage.id, attempt };
  if (stage.when !== undefined && !m.s.skipped.includes(stage.id)) {
    const holds = evalCondition(stage.when, scope(m));
    if (!holds.ok) {
      // A change whose statistics couldn't be read is no empty change (P2-R3a H8): a guard that
      // reads it waits for a person's retry, which reads them again.
      const unread = changeStatsOf(m.s, m.deps, m.reread) === UNKNOWN_CHANGE;
      const detail = unread
        ? `Stage ${stage.id}'s when reads the run's change, whose paths and size couldn't be read (${holds.error}). Retry once they can be.`
        : `Stage ${stage.id}'s when could not be evaluated: ${holds.error}`;
      block(m, "policy_denied", detail.slice(0, 500), { stage: instance });
      return "blocked";
    }
    if (!holds.value) {
      emit(m, "stage.skipped", {
        runId: m.s.runId,
        stage: { id: stage.id, attempt: Math.max(1, m.s.attempts[stage.id] ?? 1) },
        reason: "when_false",
        kind: stage.kind,
      });
      return "skipped";
    }
  }
  switch (stage.kind) {
    case "agent":
      return startAgent(m, stage, attempt);
    case "approval":
      status(m, "running", { reason: "stage_started", stage: instance });
      emit(m, "stage.started", { runId: m.s.runId, stage: instance, kind: "approval" });
      return "started";
    case "effect":
      return startEffect(m, stage, attempt);
    case "gate": {
      status(m, "running", { reason: "stage_started", stage: instance });
      emit(m, "stage.started", { runId: m.s.runId, stage: instance, kind: "gate" });
      const input = gateStageInput(m, stage);
      if (typeof input === "string" || (input === undefined && !currentChange(m.s))) {
        block(
          m,
          "policy_denied",
          typeof input === "string"
            ? `Gate stage ${stage.id} checks ${input}, which no stage has produced.`
            : `Gate stage ${stage.id} has no change to check.`,
          { stage: instance },
        );
        return "blocked";
      }
      // The input it names is what its passes check (P2-R1 H1), not the run's newest change.
      if (input !== undefined)
        emit(m, "stage.submitted", {
          runId: m.s.runId,
          stage: instance,
          artifacts: [{ name: input.name, hash: input.hash }],
        });
      status(m, "verifying", { reason: "submitted", stage: instance });
      return "started";
    }
    case "verify_live":
      return startLive(m, stage, attempt);
    case "fanout":
      return startFanout(m, stage, attempt);
    case "spawn":
      return startSpawn(m, stage, attempt);
    default:
      block(m, "policy_denied", `Stage kind ${stage.kind} isn't supported yet.`, {
        stage: instance,
      });
      return "blocked";
  }
}

/**
 * The change a `gate` stage checks (P2-R1 H1): the current version of the `git/change` its `input`
 * names (`<output>`, or `<stage>.<output>`: what that stage last produced, `producedBy`, even when
 * it repeated a change another stage recorded first, P2-R1b 5). Undefined when it names none, or
 * names an artifact that isn't a `git/change`: it checks the run's newest change, as before. The
 * input's name when it names a change no stage has produced.
 */
function gateStageInput(m: M, stage: GateStage): ArtifactRecord | string | undefined {
  if (stage.input === undefined) return undefined;
  const dot = stage.input.lastIndexOf(".");
  const name = dot === -1 ? stage.input : stage.input.slice(dot + 1);
  const producer = dot === -1 ? undefined : stage.input.slice(0, dot);
  if (m.config.definition.spec.artifacts?.[name]?.type !== "git/change") return undefined;
  const found = producer === undefined ? m.s.artifacts[name] : producedBy(m.s, producer, name);
  return found?.git === undefined ? stage.input : found;
}

/** What an agent stage runs with, resolved by precedence: stage → agent → workflow → factory. */
export function resolveAgent(
  view: RunView,
  config: CompiledWorkflow,
  deps: DomainDeps,
  stage: AgentStage,
) {
  const agentName = stage.agent ?? stage.id;
  const agent = config.agents[agentName];
  const wf = config.definition.spec.defaults ?? {};
  const fd = config.factoryDefaults;
  const harness = stage.harness ?? agent?.meta.harness ?? wf.harness ?? fd.harness ?? "claude-code";
  const model = stage.model ?? agent?.meta.model ?? wf.model ?? fd.model;
  const permissions =
    stage.permissions ?? agent?.meta.permissions ?? wf.permissions ?? fd.permissions ?? "read_only";
  const sc = runScope(view, config, deps);
  const choice = chooseProfile(view, config, stage, sc);
  const profile = choice.profile;
  const runner =
    stage.runner ?? wf.runner ?? fd.runner ?? Object.keys(config.runners)[0] ?? "default";
  let pool = config.runners[runner]?.pool;
  if (pool === undefined) {
    for (const route of config.routing) {
      if ("default" in route) {
        pool ??= route.default;
        continue;
      }
      const r = evalCondition(route.when, sc);
      if (r.ok && r.value) {
        pool = route.pool;
        break;
      }
    }
  }
  pool ??= Object.keys(config.pools)[0] ?? "local";
  const isolation = config.pools[pool]?.providers[0]?.isolation;
  return {
    agentName,
    harness,
    model,
    permissions,
    profile,
    ...(choice.by === undefined ? {} : { profileBy: choice.by }),
    ...(choice.error === undefined ? {} : { profileError: choice.error }),
    runner,
    pool,
    isolation,
  };
}

/**
 * The bundle a stage's profile pins (ADR-0019 §7, P2-R1 L1): its `resources.arr` digest, which
 * `stage.started.bundleDigest` records. Undefined for no profile, or one with no bundle.
 */
const bundleOf = (config: CompiledWorkflow, profile: string | undefined) =>
  profile === undefined ? undefined : config.profiles[profile]?.resources?.arr?.digest;

/** How an agent stage's task profile was chosen (ADR-0019 §7), or why it couldn't be. */
export type ProfileChoice = { profile?: string; by?: "named" | "match"; error?: string };

/**
 * The profiles a stage may be given: the pinned config's (already cut to the team policy's
 * `allow.profiles`), cut again to the workflow's `spec.profiles` when it lists them, in that
 * list's order; otherwise by name, which is file-name order for `.factory/profiles/<name>.yaml`
 * and the same before and after a restart (a stored config's keys are sorted).
 */
export function eligibleProfiles(config: CompiledWorkflow): string[] {
  const listed = config.definition.spec.profiles;
  return listed === undefined
    ? Object.keys(config.profiles).sort()
    : listed.filter((name) => name in config.profiles);
}

/**
 * Picks a stage's task profile from the eligible set, with P2-36's rules
 * (`ProfileCatalog.classify` in @agentrail/resources): the stage's or agent's `profile` when it
 * names one, which must be eligible; else the first eligible profile whose `match` holds. A
 * `match` that can't be evaluated, before any that holds, is an error: it might have won, so
 * nothing after it is picked in its place. Before triage has classified the work item (no
 * `work.class` yet, so a match reading it can't be evaluated), such a match ends the choice with
 * no profile instead: the stage gets the fewest resources, and the next stage chooses with the
 * class. Deterministic over the pinned config and the run, so every attempt agrees.
 */
export function chooseProfile(
  view: RunView,
  config: CompiledWorkflow,
  stage: AgentStage,
  /** The run's CEL scope (`runScope`). */
  sc: ReturnType<typeof runScope>,
): ProfileChoice {
  const agent = config.agents[stage.agent ?? stage.id];
  const eligible = eligibleProfiles(config);
  let named = stage.profile ?? agent?.meta.profile;
  if (named !== undefined && isTemplate(named)) {
    // A profile the stage asked for by name is never dropped (P2-R1 M5): an expression that
    // doesn't render to a name blocks the stage, which never runs without it.
    const r = renderTemplate(named, sc);
    const what = `Stage ${stage.id}'s task profile ${named}`;
    if (!r.ok) return { error: `${what} couldn't be rendered: ${r.error}`.slice(0, 500) };
    if (typeof r.value !== "string")
      return {
        error:
          `${what} rendered ${JSON.stringify(r.value) ?? String(r.value)}, which isn't a profile's name.`.slice(
            0,
            500,
          ),
      };
    if (r.value === "") return { error: `${what} rendered an empty name.`.slice(0, 500) };
    named = r.value;
  }
  if (named !== undefined) {
    if (eligible.includes(named)) return { profile: named, by: "named" };
    const policy = config.teamPolicy ? ` (team policy v${config.teamPolicy.version})` : "";
    return {
      error:
        named in config.profiles
          ? `Stage ${stage.id}'s task profile ${named} isn't one this run may be given: ${eligible.join(", ") || "none"}.`
          : `Stage ${stage.id}'s task profile ${named} isn't defined, or isn't allowed${policy}.`,
    };
  }
  for (const name of eligible) {
    const p = config.profiles[name];
    if (p?.match === undefined) continue;
    const r = evalCondition(p.match, sc);
    if (r.ok && r.value) return { profile: name, by: "match" };
    if (r.ok) continue;
    if (view.workItem.class === undefined) return {};
    return {
      error:
        `Task profile ${name}'s match can't be evaluated for this work item (${r.error}); no profile after it is picked in its place.`.slice(
          0,
          500,
        ),
    };
  }
  return {};
}

/**
 * Why the pinned team policy doesn't let an agent stage run as resolved (ADR-0019 §4): its
 * harness or model isn't allowed, or its profile can't be chosen. Undefined: it may start.
 */
function stageDenied(m: M, stage: AgentStage): string | undefined {
  const r = resolveAgent(m.s, m.config, m.deps, stage);
  if (r.profileError !== undefined) return r.profileError;
  const allow = m.config.policy?.allow;
  if (allow === undefined) return undefined;
  const label = `team policy v${m.config.teamPolicy?.version ?? 0}`;
  const harness = harnessRefusal(allow, r.harness, label);
  if (harness !== undefined) return `Stage ${stage.id}'s ${harness}.`;
  if (r.model !== undefined) {
    const model = modelRefusal(allow, r.model, label);
    return model === undefined ? undefined : `Stage ${stage.id}'s ${model}.`;
  }
  // No layer names a model: the stage runs its harness's default, as compile pinned it
  // (`RunConfig.harnessModels`), which the policy must allow too (P2-R1 H4).
  if (!restrictsModels(allow)) return undefined;
  const fallback = m.config.harnessModels?.[r.harness];
  if (fallback === undefined)
    return `Stage ${stage.id} names no model, and the default model of harness ${r.harness} isn't in its pinned config, so ${label}'s allowed models (${allowedModels(allow)}) can't be checked.`;
  const model = modelRefusal(allow, fallback, label);
  return model === undefined
    ? undefined
    : `Stage ${stage.id} names no model, so it runs harness ${r.harness}'s default: ${model}.`;
}

/**
 * The git changes an approval binds, as the run's versions record them by hash (P2-R1 H3): the
 * exact versions it ties to, whichever is the run's newest change.
 */
function boundChanges(m: M, bindsTo: readonly Binding[]): ArtifactRecord[] {
  return bindsTo.flatMap((b) => {
    const v = m.s.versions.find((a) => a.hash === b.hash && a.type === "git/change");
    return v === undefined ? [] : [v];
  });
}

/**
 * Why the pinned team policy never lets this approval be automatic, or undefined:
 *
 * - `floors.never_auto`: the run's tier and class, and the paths each git change the approval
 *   binds touches, read by hash (P2-R1 H3). A bound change whose paths couldn't be read is treated
 *   as touching them, and so is every change when a listed pattern can't be parsed (P2-R1 M8): a
 *   restriction that can't be applied is never taken as no restriction.
 * - `floors.approvals.before_effectors` (P2-R1 H2): a guarded effector later in the workflow
 *   applies what this approval binds, so a person approves it. An effect stage that names no
 *   input applies the latest approval's first binding, so it counts too.
 */
function neverAuto(m: M, bindsTo: readonly Binding[], stageId: string): string | undefined {
  const label = `team policy v${m.config.teamPolicy?.version ?? 0}`;
  const guard = personFirst(m, bindsTo, stageId);
  if (guard !== undefined)
    return `${label} lets ${guard.effector} run only after a person approves ${guard.name}`;
  const never = m.config.policy?.floors?.never_auto;
  if (never === undefined) return undefined;
  const tier = m.s.risk?.tier;
  if (tier !== undefined && never.tiers?.includes(tier))
    return `${label} never auto-approves ${tier}-risk work`;
  const cls = m.s.workClass;
  if (cls !== undefined && never.classes?.includes(cls))
    return `${label} never auto-approves work of class ${cls}`;
  if (never.paths === undefined || never.paths.length === 0) return undefined;
  const changes = boundChanges(m, bindsTo);
  if (changes.length === 0) return undefined;
  const { globs, invalid } = parseGlobs(never.paths);
  if (invalid.length > 0)
    return `${label} never auto-approves a change touching ${never.paths.join(", ")}, and its pattern ${invalid[0]?.pattern} can't be read`.slice(
      0,
      400,
    );
  for (const change of changes) {
    const stats = changeStats(m.s, m.deps, change.hash, m.reread);
    if (stats === undefined || stats === UNKNOWN_CHANGE)
      return `${label} never auto-approves a change touching ${never.paths.join(", ")}, and the paths of ${change.name} (${change.hash.slice(0, 19)}) couldn't be read`.slice(
        0,
        400,
      );
    const hit = stats.paths.find((path) => globs.some((g) => g.matches(path)));
    if (hit !== undefined) return `${label} never auto-approves a change touching ${hit}`;
  }
  return undefined;
}

/**
 * The first effector the pinned team policy wants a person's approval before
 * (`floors.approvals.before_effectors`) that a later effect stage runs on one of `bindsTo`'s
 * artifacts, with that artifact's name; undefined when none does (P2-R1 H2).
 */
function personFirst(
  m: M,
  bindsTo: readonly Binding[],
  stageId: string,
): { effector: string; name: string } | undefined {
  const guarded = m.config.policy?.floors?.approvals?.before_effectors ?? [];
  if (guarded.length === 0) return undefined;
  const list = stages(m);
  const from = list.findIndex((s) => s.id === stageId);
  for (const st of list.slice(from + 1)) {
    if (st.kind !== "effect" || !guarded.includes(st.effector)) continue;
    const name = st.input ?? bindsTo[0]?.name;
    if (name !== undefined && bindsTo.some((b) => b.name === name))
      return { effector: st.effector, name };
  }
  return undefined;
}

/**
 * The sandbox provider an attempt whose profile names MCP servers runs in (P2-R3d M6): MCP is
 * reached only through the Docker egress gateway, so the attempt's pool must offer it, and so must
 * the worker that runs it.
 */
export const MCP_PROVIDER = "docker";

/** Whether a pool can run an attempt with MCP: it offers the Docker provider (`MCP_PROVIDER`). */
export const poolRunsMcp = (pool: { providers: readonly { type: string }[] } | undefined) =>
  pool?.providers.some((p) => p.type === MCP_PROVIDER) === true;

/**
 * Why an agent stage's attempt can't run where it is routed (P2-R3d M6), or undefined: its profile
 * names MCP servers, and its pool offers no Docker provider, so no worker anywhere can run it
 * with MCP. The run blocks at once, naming the pool, rather than waiting for a worker that never
 * comes or failing on one that takes it.
 */
function mcpOutOfPlace(m: M, stage: AgentStage): { pool: string; detail: string } | undefined {
  const r = resolveAgent(m.s, m.config, m.deps, stage);
  const profile = r.profile === undefined ? undefined : m.config.profiles[r.profile];
  if ((profile?.mcp?.length ?? 0) === 0) return undefined;
  const pool = m.config.pools[r.pool];
  if (pool === undefined || poolRunsMcp(pool)) return undefined;
  const offers = pool.providers.map((p) => p.type).join(", ");
  return {
    pool: r.pool,
    detail:
      `${stage.id}'s task profile ${r.profile} names MCP servers, which run only in a Docker sandbox behind the egress gateway, and the pool ${r.pool} offers none (${offers}). Add a ${MCP_PROVIDER} provider to ${r.pool}, or route the stage to a pool that has one, then start the run again.`.slice(
        0,
        500,
      ),
  };
}

function startAgent(m: M, stage: AgentStage, attempt: number): "started" | "blocked" {
  const instance = { id: stage.id, attempt };
  const spent = budgetOf(m);
  if (spent.exceeded) {
    block(
      m,
      "budget_exceeded",
      `The run reached its ${spent.exceeded} budget before ${stage.id} could start.`,
      { stage: instance },
    );
    return "blocked";
  }
  const denied = stageDenied(m, stage);
  if (denied !== undefined) {
    block(m, "policy_denied", denied.slice(0, 500), { stage: instance });
    return "blocked";
  }
  const misplaced = mcpOutOfPlace(m, stage);
  if (misplaced) {
    block(m, "policy_denied", misplaced.detail, {
      stage: instance,
      blocked: { pool: misplaced.pool },
    });
    return "blocked";
  }
  // Phase 2: an attempt that needs connections is offered only once its check finds them all.
  if (connectionNeeds(m.s, m.config, m.deps, stage).length > 0) {
    requestCheck(m, stage, instance);
    return "started";
  }
  offerAttempt(m, instance);
  return "started";
}

/** The attempt is ready for a worker to claim. */
function offerAttempt(m: M, instance: StageInstance, detail = "Waiting for a free agent slot.") {
  status(m, "queued", { reason: "waiting_for_agent_slot", detail, stage: instance });
}

// ─── The connection preflight ─────────────────────────────────────────────────────────────────

/**
 * The connections an agent stage's attempt needs: its profile's MCP grants, each resolved through
 * the preflight's server table. Empty without a preflight, and for a profile that grants none.
 */
export function connectionNeeds(
  view: RunView,
  config: CompiledWorkflow,
  deps: DomainDeps,
  stage: AgentStage,
): ConnectionNeed[] {
  if (!deps.preflight) return [];
  const { profile } = resolveAgent(view, config, deps, stage);
  return needsOf(profile === undefined ? undefined : config.profiles[profile]?.mcp, deps.preflight);
}

/** Asks for the attempt's next connection check, `inMs` from now, replacing one still pending. */
function scheduleCheck(m: M, instance: StageInstance, inMs: number) {
  const before = m.s.preflight;
  const same = before !== undefined && sameStage(before.stage, instance);
  if (before && m.s.timers[before.timer]?.open)
    emit(m, "timer.canceled", { timerId: before.timer, reason: "superseded" });
  const n = (same ? before.checks : 0) + 1;
  setTimer(m, preflightTimerId(m.s.runId, instance, n), "wait", m.now + inMs, { stage: instance });
}

function requestCheck(m: M, stage: AgentStage, instance: StageInstance) {
  status(m, "queued", {
    reason: CHECKING_CONNECTIONS,
    detail: `Checking the connections ${stage.id} needs.`,
    stage: instance,
  });
  scheduleCheck(m, instance, 0);
}

/**
 * The run's place in its connection check, when it is in one: checking, or blocked on it. A block
 * names its server (`blockedOn`), and whose grant it needs (`scope`: the team's when a block from
 * before Wave 3b names none).
 */
function preflightAt(
  m: M,
): { stage: StageInstance; blockedOn?: string; scope?: "own" | "team" } | undefined {
  const cur = m.s.current;
  const p = m.s.preflight;
  if (!p || TERMINAL.has(m.s.status)) return undefined;
  if (cur.kind === "preflight" && sameStage(cur.stage, p.stage)) return { stage: p.stage };
  if (
    cur.kind === "blocked" &&
    cur.reason === "needs_connection" &&
    cur.stage !== undefined &&
    sameStage(cur.stage, p.stage)
  )
    return {
      stage: p.stage,
      blockedOn: cur.connection ?? "",
      scope: cur.connectionScope ?? "team",
    };
  return undefined;
}

/** One sentence for the person who can fix it: what is missing, and that the run goes on after. */
function missingDetail(stageId: string, name: string, first: MissingConnection, more: number) {
  const whose = first.subject === "" ? "" : ` for ${first.subject}`;
  const rest = more === 0 ? "" : ` (and ${more} more ${more === 1 ? "connection" : "connections"})`;
  const what =
    first.reason === "unknown_resource"
      ? `${stageId} needs the MCP server ${name}, which the broker doesn't have configured${rest}. The run continues once it is configured and connected.`
      : first.reason === "insufficient_scope"
        ? `${stageId} needs ${name} connected${whose} with ${(first.missingScopes ?? []).join(", ") || "more scopes"}${rest}. Reconnect it with ${(first.missingScopes?.length ?? 0) === 1 ? "that scope" : "those scopes"}, and the run continues.`
        : `${stageId} needs a connection to ${name}${whose}${rest}. Connect it, and the run continues.`;
  return what.slice(0, 500);
}

function onPreflight(m: M, cmd: Extract<RunCommand, { type: "preflight_result" }>) {
  const at = preflightAt(m);
  // Only the latest check counts: an older one answered a question nobody is asking any more.
  if (!at || m.s.preflight?.timer !== cmd.timerId) return;
  const r = cmd.result;
  if (r !== null && "skipped" in r) return;
  const def = stageDef(m, at.stage.id);
  // A fanout checks its branches' connections once, before it starts them (P2-37).
  const stage = def?.kind === "agent" ? def : def?.kind === "fanout" ? branchAgent(def) : undefined;
  if (stage === undefined) return;
  const rules = m.deps.preflight;
  // An answer that isn't a list of missing connections is no answer.
  const missing = r?.ok === true ? missingOf(r.missing) : undefined;
  if (missing === undefined) {
    // The check couldn't run. That says nothing about the connections, so the attempt doesn't
    // start and the run isn't blocked: the check is tried again. A blocked run keeps its pace.
    if (at.blockedOn !== undefined)
      return scheduleCheck(m, at.stage, rules?.recheckMs ?? PREFLIGHT_RECHECK_MS);
    const first = rules?.retryMs ?? PREFLIGHT_RETRY_MS;
    const waited = m.s.preflight?.delayMs ?? 0;
    const said = r?.ok === false ? r.error?.message : undefined;
    const error = typeof said === "string" && said !== "" ? said : "its answer couldn't be read";
    // Said once per run of failures; the retries after it are only timers.
    if (waited === 0)
      status(m, "queued", {
        reason: CHECKING_CONNECTIONS,
        detail:
          `The connection check for ${stage.id} couldn't run (${error}); it is tried again until it can.`.slice(
            0,
            500,
          ),
        stage: at.stage,
      });
    return scheduleCheck(
      m,
      at.stage,
      Math.min(Math.max(first, waited * 2), rules?.maxRetryMs ?? PREFLIGHT_MAX_RETRY_MS),
    );
  }
  const first = missing[0];
  if (first === undefined) {
    if (def?.kind === "fanout") return beginBranches(m, def, at.stage);
    return offerAttempt(
      m,
      at.stage,
      at.blockedOn === undefined
        ? "Waiting for a free agent slot."
        : `${at.blockedOn || "The connection"} is connected. Waiting for a free agent slot.`,
    );
  }
  const needs = connectionNeeds(m.s, m.config, m.deps, stage);
  const name =
    needs.find((n) => n.resource === first.resource)?.server ?? connectionName(first.resource);
  // Blocked once per missing server and grant. The block says whose grant the server needs (Wave
  // 3b): the first missing connection's scope, the team's when it names none. A recheck that finds
  // the same server under the same grant leaves the block, its owner and its deadline as they
  // are. One that finds it under the other grant (the requester's grant no longer eligible, say)
  // blocks again with that grant and the guidance for it, keeping the block's deadline, so the
  // Inbox and the run's summary never show the wrong Connect (P2-R3d M3).
  const scopeNow = first.scope ?? "team";
  if (at.blockedOn !== name || at.scope !== scopeNow) {
    const waiting = m.s.waitTimer === undefined ? undefined : m.s.timers[m.s.waitTimer];
    const kept =
      at.blockedOn === name && waiting?.open === true ? Date.parse(waiting.fireAt) : undefined;
    block(
      m,
      "needs_connection",
      missingDetail(stage.id, name, first, missing.length - 1),
      { stage: at.stage, blocked: { connection: name, connectionScope: scopeNow } },
      kept,
    );
  }
  scheduleCheck(m, at.stage, rules?.recheckMs ?? PREFLIGHT_RECHECK_MS);
}

/**
 * A connection changed: a waiting run checks again now. A check that is pending for later is
 * pulled in; one in flight may have looked before the change, so a new one replaces it (its
 * result is then the older one, and dropped). One already due sees the change by itself.
 */
function recheckConnections(m: M) {
  const at = preflightAt(m);
  const latest = m.s.preflight === undefined ? undefined : m.s.timers[m.s.preflight.timer];
  if (!at || !latest || (latest.open && Date.parse(latest.fireAt) <= m.now)) return;
  scheduleCheck(m, at.stage, 0);
}

function retryAgent(
  m: M,
  target: AgentStage,
  cause: "gate_failed" | "changes_requested" | "guidance" | "error",
  extra: { gate?: string; fingerprint?: string; feedback?: string; retriesUsed?: number } = {},
) {
  const attempt = (m.s.attempts[target.id] ?? 0) + 1;
  emit(m, "stage.retry_scheduled", {
    runId: m.s.runId,
    stage: { id: target.id, attempt },
    cause,
    ...(extra.gate === undefined ? {} : { gate: extra.gate }),
    ...(extra.fingerprint === undefined ? {} : { fingerprint: extra.fingerprint }),
    ...(extra.feedback === undefined ? {} : { feedback: extra.feedback }),
    retriesUsed: extra.retriesUsed ?? m.s.gateRetries[target.id]?.used ?? 0,
    retriesMax: maxGateRetries(m, target),
  });
  startAgent(m, target, attempt);
}

/**
 * The latest satisfied approval bound to `name` at `hash`. `byPerson`: only one a person gave,
 * not earned autonomy (`approval.auto_approved`), as a guarded effector needs (P2-R1 H2).
 */
function satisfiedFor(
  m: M,
  name: string,
  hash: string,
  byPerson = false,
): ApprovalRecord | undefined {
  return Object.values(m.s.approvals)
    .filter(
      (a) =>
        a.status === "satisfied" &&
        !(byPerson && a.auto === true) &&
        a.bindsTo.some((b) => b.name === name && b.hash === hash),
    )
    .at(-1);
}

/**
 * Whether a gate pass cleared, as the decider moves on from one: its outcome was `satisfied`, or a
 * person's waiver or resolution left every mandatory gate passed or waived (`reconsider`).
 */
function passCleared(m: M, pass: PassRecord): boolean {
  if (pass.outcome === "satisfied") return true;
  if (pass.outcome === undefined) return false;
  const blocking = (pass.gates ?? gatesOf(m, pass.stage)).filter((g) =>
    mandatory(enforcementOf(m, pass, g)),
  );
  return blocking.every((g) => {
    const r = pass.results[g]?.result;
    return r === "pass" || r === "waived";
  });
}

/** The gate kinds the pinned team policy requires on every applied change. */
const requiredKinds = (m: M): string[] =>
  (m.config.policy?.floors?.gates ?? []).filter((f) => f.required === true).map((f) => f.kind);

/**
 * Whether a gate's recorded result shows its kind checked the change (P2-R1b 1), by the
 * enforcement it ran with: a mandatory gate passed, or failed and a person waived it; an advisory
 * one returned a verdict, whatever it was. A gate that never ran, or ran and couldn't decide
 * (`error`, a waived `error`), checked nothing.
 *
 * `waived`: a person waived this gate on the change the result is over (P2-R1c 2). The verifier
 * honours a waiver on every later pass over that change and records the gate's raw result there,
 * so a soft-mandatory gate's raw `fail` or `inconclusive` under a waiver checked the change, as
 * the waiver's own record does; its `error` didn't.
 */
function checkedBy(r: GateRecord | undefined, waived = false): boolean {
  if (r === undefined) return false;
  if (r.result === "waived") return r.previous !== undefined && r.previous !== "error";
  if (r.result === "pass") return true;
  if (mandatory(r.enforcement))
    return (
      waived &&
      r.enforcement === "soft_mandatory" &&
      (r.result === "fail" || r.result === "inconclusive")
    );
  return r.result !== "error";
}

/**
 * The gates a person waived on the change at `hash` (`gate.waived`, which the reducer records on
 * the latest pass over that change): the verifier honours each on every pass over it.
 */
function waivedGates(m: M, hash: string): Set<string> {
  const waived = new Set<string>();
  for (const pass of Object.values(m.s.passes)) {
    if (pass.artifactHash !== hash) continue;
    for (const [g, r] of Object.entries(pass.results)) if (r.result === "waived") waived.add(g);
  }
  return waived;
}

/**
 * The kinds that checked the change at `hash`: results recorded on a cleared pass over it. A
 * result's kind is the one it recorded, and must be its gate's configured one (a waiver recorded
 * without an earlier result carries a placeholder kind, which checked nothing). A gate's raw
 * failure counts when a person waived that gate on this change (P2-R1c 2).
 */
function checkedKinds(m: M, hash: string): Set<string> {
  const checked = new Set<string>();
  const waived = waivedGates(m, hash);
  for (const pass of Object.values(m.s.passes)) {
    if (pass.artifactHash !== hash || !passCleared(m, pass)) continue;
    for (const [g, r] of Object.entries(pass.results)) {
      const configured = m.config.gates[g]?.kind;
      if (checkedBy(r, waived.has(g)) && (configured === undefined || configured === r.kind))
        checked.add(r.kind);
    }
  }
  return checked;
}

/**
 * The first gate kind the pinned team policy requires (`floors.gates[].required`) that no cleared
 * pass over the change at `hash` recorded a result of (P2-R1 H1), or undefined. Compile refuses a
 * workflow where none could; this checks the change actually applied, whichever stage's pass
 * checked it. Only a gate's own result counts, never the kind it is configured with: a pass can
 * stop, or be waived through, before one ran (P2-R1b 1).
 */
function uncheckedKind(m: M, hash: string): string | undefined {
  const required = requiredKinds(m);
  if (required.length === 0) return undefined;
  const checked = checkedKinds(m, hash);
  return required.find((k) => !checked.has(k));
}

/**
 * A gate of `pass` with no result whose kind the team policy requires and nothing has checked on
 * the pass's change yet (P2-R1b 1): a waiver cleared the pass before it ran, so it must still run.
 */
function requiredNotRun(m: M, pass: PassRecord, order: readonly string[]): string | undefined {
  const required = requiredKinds(m);
  if (required.length === 0) return undefined;
  const unrun = order.filter((g) => {
    const kind = m.config.gates[g]?.kind;
    return pass.results[g] === undefined && kind !== undefined && required.includes(kind);
  });
  if (unrun.length === 0) return undefined;
  const checked = checkedKinds(m, pass.artifactHash);
  return unrun.find((g) => !checked.has(m.config.gates[g]?.kind as string));
}

function startEffect(m: M, stage: EffectStage, attempt: number): "started" | "blocked" {
  const instance = { id: stage.id, attempt };
  const requires = m.deps.effectors.requiresApproval(stage.effector);
  if (requires === undefined) {
    block(m, "policy_denied", `The effector ${stage.effector} isn't installed.`, {
      stage: instance,
    });
    return "blocked";
  }
  const lastApproval = Object.values(m.s.approvals)
    .filter((a) => a.status === "satisfied")
    .at(-1);
  const inputName = stage.input ?? lastApproval?.bindsTo[0]?.name ?? "change";
  const artifact = m.s.artifacts[inputName];
  // Every gate kind the pinned team policy requires checked exactly this change (P2-R1 H1), by a
  // result of its own (P2-R1b 1).
  const unchecked = artifact?.type === "git/change" ? uncheckedKind(m, artifact.hash) : undefined;
  if (unchecked !== undefined) {
    block(
      m,
      "policy_denied",
      `Team policy v${m.config.teamPolicy?.version ?? 0} requires a ${unchecked} gate to check the change ${stage.effector} applies (${inputName}, ${artifact?.hash.slice(0, 19)}), and none has: no mandatory one passed or was waived on it, and no advisory one returned a verdict.`,
      { stage: instance },
    );
    return "blocked";
  }
  let approval: ApprovalRecord | undefined;
  // The pinned team policy wants a person's approval before this effector (ADR-0019 §4): one a
  // person gave, bound to exactly what it applies; earned autonomy's doesn't count (P2-R1 H2).
  const guarded = m.config.policy?.floors?.approvals?.before_effectors?.includes(stage.effector);
  if (guarded) {
    const approved = artifact ? satisfiedFor(m, inputName, artifact.hash, true) : undefined;
    if (!approved || !artifact) {
      block(
        m,
        "policy_denied",
        `Team policy v${m.config.teamPolicy?.version ?? 0} lets ${stage.effector} run only after a person's approval bound to the current ${inputName}${artifact ? ` (${artifact.hash.slice(0, 19)})` : ""}.`,
        { stage: instance },
      );
      return "blocked";
    }
    if (requires) approval = approved;
  }
  if (requires && approval === undefined) {
    approval = artifact ? satisfiedFor(m, inputName, artifact.hash) : undefined;
    if (!approval || !artifact) {
      block(
        m,
        "policy_denied",
        `${stage.effector} needs a satisfied approval bound to the current ${inputName}${artifact ? ` (${artifact.hash.slice(0, 19)})` : ""}.`,
        { stage: instance },
      );
      return "blocked";
    }
  }
  const params = renderValue(stage.with ?? {}, scope(m));
  if (!params.ok) {
    block(m, "policy_denied", `Stage ${stage.id}'s with could not be rendered: ${params.error}`, {
      stage: instance,
    });
    return "blocked";
  }
  if (requires) status(m, "approved", { reason: "approved", stage: instance });
  else status(m, "running", { reason: "stage_started", stage: instance });
  emit(m, "stage.started", { runId: m.s.runId, stage: instance, kind: "effect" });
  emit(m, "effect.requested", {
    runId: m.s.runId,
    stage: instance,
    idempotencyKey: `${m.s.runId}:${stage.id}:${attempt}:${stage.effector}`,
    effect: stage.effector,
    kind: requires ? "effector" : "outbox",
    ...(approval ? { approvalId: approval.approvalId } : {}),
    ...(artifact ? { artifactHash: artifact.hash } : {}),
    params: params.value as Record<string, unknown>,
  });
  return "started";
}

// ─── Agent outcomes ───────────────────────────────────────────────────────────────────────────

/**
 * An attempt's transcript, as evidence of the stage (never one of the run's named artifacts).
 * The catalog has no transcript field on `stage.completed`, so it is an `artifact.recorded` of
 * type `harness/transcript`, restricted, that the server lists as the stage's transcript.
 */
function recordTranscript(m: M, stage: StageInstance, transcript: EvidenceRef | undefined) {
  if (transcript === undefined) return;
  emit(m, "artifact.recorded", {
    manifest: {
      hash: transcript.hash,
      name: "transcript",
      type: TRANSCRIPT_TYPE,
      schemaVersion: 1,
      producedBy: { runId: m.s.runId, stage },
      derivedFrom: [],
      sizeBytes: 0,
      sensitivity: "restricted",
      mediaType: transcript.mediaType ?? "application/x-ndjson",
      createdAt: m.iso,
    },
  });
}

function stageCompleted(
  m: M,
  stage: StageInstance,
  outcome: "succeeded" | "failed" | "canceled",
  usage?: Usage,
  error?: ErrorInfo,
  resume?: string,
) {
  emit(m, "stage.completed", {
    runId: m.s.runId,
    stage,
    outcome,
    ...(usage === undefined ? {} : { usage }),
    ...(error === undefined ? {} : { error }),
    ...(resume === undefined ? {} : { resume }),
  });
}

const RISK = new Set(["low", "medium", "high"]);
function triageOf(content: unknown): TriageResult | undefined {
  if (typeof content !== "object" || content === null) return undefined;
  const t = content as Record<string, unknown>;
  if (typeof t.class !== "string" || typeof t.summary !== "string" || !RISK.has(String(t.risk)))
    return undefined;
  return t as unknown as TriageResult;
}

function pushRefFor(runId: string, stageId: string) {
  return `refs/heads/factory/${runId}/${stageId}`;
}

export function reviewOutput(view: RunView, stage: AgentStage, config: CompiledWorkflow) {
  const cur = view.current;
  // A ready attempt persisted by an older coordinator carries the decision on the attempt.
  const legacy =
    cur.kind === "agent" &&
    cur.stage.id === stage.id &&
    cur.feedback?.cause === "changes_requested" &&
    currentChange(view)?.stage.id === stage.id;
  if ((!view.reviewFeedback?.[stage.id] && !legacy) || pullNumberOf(view) === undefined)
    return undefined;
  const declared = config.definition.spec.artifacts ?? {};
  const existing = stage.outputs.find((name) => declared[name]?.type === REVIEW_RESPONSE.type);
  if (existing) return { ...REVIEW_RESPONSE, name: existing };
  let name: string = REVIEW_RESPONSE.name;
  for (let i = 2; Object.hasOwn(declared, name); i++) name = `${REVIEW_RESPONSE.name}_${i}`;
  return { ...REVIEW_RESPONSE, name };
}

/** Checks a submission against the stage's declared outputs. Returns why it is invalid, if it is. */
function invalidOutputs(
  m: M,
  stage: AgentStage,
  artifacts: ProducedArtifact[],
  response: ReturnType<typeof reviewOutput>,
  ref = pushRefFor(m.s.runId, stage.id),
): string | undefined {
  const decls = m.config.definition.spec.artifacts ?? {};
  const names = artifacts.map((a) => a.name);
  if (response && !names.includes(response.name)) return "the review needs a written response";
  for (const out of stage.outputs) if (!names.includes(out)) return `the stage must submit ${out}`;
  for (const a of artifacts) {
    if (a.name === response?.name) {
      if (
        a.type !== REVIEW_RESPONSE.type ||
        !Number.isSafeInteger(a.sizeBytes) ||
        a.sizeBytes === undefined ||
        a.sizeBytes <= 0 ||
        a.sizeBytes > REVIEW_RESPONSE_BYTES ||
        names.filter((n) => n === a.name).length !== 1
      )
        return "invalid review response";
      continue;
    }
    if (!stage.outputs.includes(a.name)) return `${a.name} isn't one of the stage's outputs`;
    if (names.filter((n) => n === a.name).length > 1) return `${a.name} was submitted twice`;
    const decl = decls[a.name];
    if (decl && decl.type !== a.type) return `${a.name} must be ${decl.type}, not ${a.type}`;
    if (a.type === "git/change") {
      if (!a.git) return `${a.name} has no git pointer`;
      if (gitChangeHash(a.git) !== a.hash) return `${a.name}'s hash doesn't match its commits`;
      if (a.git.ref !== ref)
        return `${a.name} was pushed to ${a.git.ref}, not the stage's own branch`;
      if (m.s.workItem.repo !== undefined && a.git.repo !== m.s.workItem.repo)
        return `${a.name} is in ${a.git.repo}, not ${m.s.workItem.repo}`;
    }
    if (a.type === "factory/triage" && !triageOf(m.deps.contents.get(a.hash)))
      return `${a.name} isn't a readable triage result`;
    if (a.type === TASKS_TYPE) {
      // What a spawn stage will plan from: refused here, while the agent can still fix it.
      const list = checkTaskList(m.deps.contents.get(a.hash));
      if (!list.ok) return `${a.name} isn't a valid task list (${list.problems[0]})`;
    }
  }
  return undefined;
}

function recordArtifact(m: M, a: ProducedArtifact, stage: StageInstance, derivedFrom: string[]) {
  const prev = m.s.artifacts[a.name];
  if (prev?.hash === a.hash) {
    // A reviewer may receive an explanation with the same code. The new submission
    // supersedes the previous review round even when the two head hashes match.
    for (const approval of Object.values(m.s.approvals)) {
      if (approval.status !== "open" || !approval.guidance?.length) continue;
      const stale = approval.bindsTo.find((b) => b.name === a.name && b.hash === a.hash);
      if (stale)
        emit(m, "approval.invalidated", {
          runId: m.s.runId,
          approvalId: approval.approvalId,
          cause: "new_artifact_version",
          stale,
          currentHash: a.hash,
        });
    }
    return;
  }
  const decl = m.config.definition.spec.artifacts?.[a.name];
  emit(m, "artifact.recorded", {
    manifest: {
      hash: a.hash,
      name: a.name,
      type: a.type,
      schemaVersion: 1,
      producedBy: { runId: m.s.runId, stage },
      derivedFrom,
      ...(prev ? { supersedes: prev.hash } : {}),
      sizeBytes: a.sizeBytes ?? 0,
      sensitivity: decl?.sensitivity ?? "normal",
      ...(a.mediaType === undefined ? {} : { mediaType: a.mediaType }),
      ...(a.git
        ? {
            git: {
              repo: a.git.repo,
              commit: a.git.headSha,
              branch: a.git.ref.replace(/^refs\/heads\//, ""),
              baseRef: a.git.baseRef,
              baseCommit: a.git.baseSha,
            },
          }
        : {}),
      createdAt: m.iso,
    },
  });
  if (!prev) return;
  // A new version strikes out the decisions made on the old one.
  for (const approval of Object.values(m.s.approvals)) {
    if (approval.status !== "open" && approval.status !== "satisfied") continue;
    const stale = approval.bindsTo.find((b) => b.name === a.name && b.hash === prev.hash);
    if (!stale) continue;
    emit(m, "approval.invalidated", {
      runId: m.s.runId,
      approvalId: approval.approvalId,
      cause: "new_artifact_version",
      stale,
      currentHash: a.hash,
    });
  }
}

function inputHashes(m: M, stage: AgentStage): string[] {
  const out: string[] = [];
  for (const ref of stage.inputs ?? []) {
    const name = ref.split(".").pop() as string;
    const a = m.s.artifacts[name];
    if (a) out.push(a.hash);
  }
  return out;
}

/**
 * The choices offered with a question, as `run.input_requested` carries them: trimmed, without
 * blanks or repeats, and at least two (one choice is no choice), else none: the answer is free text.
 */
export function questionOptions(options: readonly unknown[] | undefined): string[] | undefined {
  const choices = [
    ...new Set(
      (options ?? []).map((o) => (typeof o === "string" ? o.trim() : "")).filter((o) => o !== ""),
    ),
  ];
  return choices.length >= 2 ? choices : undefined;
}

function ask(
  m: M,
  stage: StageInstance,
  questionId: string,
  question: string,
  options?: string[],
  resume?: string,
) {
  const text = question.trim() === "" ? "The agent asked for input without saying what." : question;
  const choices = questionOptions(options);
  emit(m, "run.input_requested", {
    runId: m.s.runId,
    stage,
    questionId,
    question: text,
    ...(choices === undefined ? {} : { options: choices }),
    ...(resume === undefined ? {} : { resume }),
  });
  wait(m, "awaiting_input", m.s.workItem.requester, {
    reason: "question",
    detail: text.slice(0, 500),
    stage,
  });
}

function onOutcome(m: M, cmd: Extract<RunCommand, { type: "agent_outcome" }>) {
  const cur = m.s.current;
  if (
    cur.kind !== "agent" ||
    !sameStage(cur.stage, cmd.stage) ||
    cur.lease?.leaseId !== cmd.leaseId
  )
    return;
  const stage = stageDef(m, cmd.stage.id);
  if (stage?.kind !== "agent") return;
  const o = cmd.outcome;
  releaseLease(
    m,
    cur.lease,
    o.kind === "question" ? "waiting" : o.kind === "canceled" ? "canceled" : "completed",
  );
  if ("transcript" in o) recordTranscript(m, cmd.stage, o.transcript);
  // The resume bundle rides on the attempt's stage.completed (and a question's input_requested).
  const resume = "resume" in o ? o.resume : undefined;
  switch (o.kind) {
    case "submitted": {
      const expected = reviewOutput(m.s, stage, m.config);
      const invalid = invalidOutputs(m, stage, o.artifacts, expected);
      if (invalid)
        return failStage(
          m,
          stage,
          cmd.stage,
          o.usage,
          { code: "invalid_output", message: `The agent's submission was refused: ${invalid}.` },
          true,
          resume,
        );
      const derivedFrom = inputHashes(m, stage);
      for (const a of o.artifacts) recordArtifact(m, a, cmd.stage, derivedFrom);
      emit(m, "stage.submitted", {
        runId: m.s.runId,
        stage: cmd.stage,
        artifacts: o.artifacts.map((a): Binding => ({ name: a.name, hash: a.hash })),
      });
      stageCompleted(m, cmd.stage, "succeeded", o.usage, undefined, resume);
      const response = o.artifacts.find(
        (a) => a.name === expected?.name && a.type === REVIEW_RESPONSE.type,
      );
      const pull = pullNumberOf(m.s);
      if (response && pull !== undefined && o.artifacts.some((a) => a.type === "git/change"))
        emit(m, "effect.requested", {
          runId: m.s.runId,
          stage: cmd.stage,
          kind: "outbox",
          effect: "github.comment",
          idempotencyKey: `${m.s.runId}:review-response-${stage.id}:${cmd.stage.attempt}:github.comment`,
          params: { number: pull, responseHash: response.hash },
        });
      const triage = o.artifacts.find((a) => a.type === "factory/triage");
      if (triage) {
        const result = triageOf(m.deps.contents.get(triage.hash)) as TriageResult;
        // A spawned child is classified at least as high as its parent was (P2-40b).
        const floor = m.s.riskFloor;
        const raised = floor !== undefined && tierAbove(floor, result.risk);
        const c = classify(
          m.config.definition.spec.risk,
          scope(m),
          raised ? floor : result.risk,
          raised ? (m.s.risk?.rule ?? "default") : "triage",
        );
        const dup =
          result.duplicateOf !== undefined && /^w_[A-Za-z0-9]{1,40}$/.test(result.duplicateOf)
            ? result.duplicateOf
            : undefined;
        emit(m, "work_item.classified", {
          workItemId: m.s.workItem.id,
          class: result.class,
          riskTier: c.tier,
          ...(dup ? { duplicateOf: dup } : {}),
        });
        emit(m, "run.risk_classified", {
          runId: m.s.runId,
          tier: c.tier,
          ...(m.s.risk ? { previousTier: m.s.risk.tier } : {}),
          rule: c.rule,
        });
        if (result.duplicateOf !== undefined) {
          status(m, "no_op", {
            reason: "duplicate",
            detail: `Triage found a duplicate: ${result.duplicateOf}.`,
            stage: cmd.stage,
          });
          return;
        }
        if (result.question !== undefined && result.question.trim() !== "") {
          ask(m, cmd.stage, `${cmd.stage.id}:${cmd.stage.attempt}:triage`, result.question);
          return;
        }
      }
      const change = o.artifacts.find((a) => a.type === "git/change");
      if (change) {
        const floor = m.s.risk?.tier;
        // A change whose paths and size couldn't be read is not an empty diff: every rule that
        // reads it counts as matching, so the run gets the stricter review, never the ordinary one.
        const stats = cmd.change ?? m.deps.contents.stats(change.hash);
        // When nothing raises the tier, whatever set it before still did.
        const c = classify(
          m.config.definition.spec.risk,
          scope(m, stats ?? UNKNOWN_CHANGE),
          floor,
          m.s.risk?.rule,
        );
        emit(m, "run.risk_classified", {
          runId: m.s.runId,
          tier: c.tier,
          ...(floor ? { previousTier: floor } : {}),
          rule: c.rule,
        });
      }
      if (change && (stage.gates?.length ?? 0) > 0) {
        status(m, "verifying", { reason: "submitted", stage: cmd.stage });
        return;
      }
      advance(m, stage.id);
      return;
    }
    case "question":
      stageCompleted(m, cmd.stage, "succeeded", o.usage, undefined, resume);
      ask(m, cmd.stage, o.questionId, o.question, o.options, resume);
      return;
    case "no_op":
      stageCompleted(m, cmd.stage, "succeeded", o.usage);
      status(m, "no_op", {
        reason: "no_op",
        detail: o.reason.slice(0, 500) || "The agent found nothing to do.",
        stage: cmd.stage,
      });
      return;
    case "budget_exceeded":
      stageCompleted(
        m,
        cmd.stage,
        "failed",
        o.usage,
        { code: "budget_exceeded", message: "The attempt reached its budget." },
        resume,
      );
      block(m, "budget_exceeded", `${stage.id} stopped at its budget.`, { stage: cmd.stage });
      return;
    case "failed":
      return failStage(m, stage, cmd.stage, o.usage, o.error, o.retryable, resume);
    case "canceled":
      return failStage(
        m,
        stage,
        cmd.stage,
        o.usage,
        { code: "canceled", message: "The attempt stopped before it finished." },
        true,
      );
  }
}

/** An attempt failed: one more attempt when the failure is worth it, else the run fails. */
function failStage(
  m: M,
  stage: AgentStage,
  instance: StageInstance,
  usage: Usage,
  error: ErrorInfo,
  retryable: boolean,
  resume?: string,
) {
  stageCompleted(m, instance, "failed", usage, error, resume);
  if (retryable && (m.s.errorRetries[stage.id] ?? 0) < 1) {
    retryAgent(m, stage, "error");
    return;
  }
  status(m, "failed", {
    reason: "stage_failed",
    detail: error.message.slice(0, 500),
    stage: instance,
  });
}

// ─── Gate passes ──────────────────────────────────────────────────────────────────────────────

const mandatory = (enforcement: string) =>
  enforcement === "soft_mandatory" || enforcement === "hard_mandatory";

/** The gates of a pass over `stage`'s change: a fanout's branches and merge have their own. */
function gatesOf(m: M, stage: StageInstance): string[] {
  return passGatesOf(stages(m), stage);
}
function enforcementOf(m: M, pass: PassRecord, gate: string): string {
  return pass.results[gate]?.enforcement ?? m.config.gates[gate]?.enforcement ?? "hard_mandatory";
}
/** The first mandatory gate of a pass with one of `results`, in the stage's order. */
function firstGate(m: M, pass: PassRecord, results: readonly string[]): string | undefined {
  const order = pass.gates ?? gatesOf(m, pass.stage);
  if (pass.stoppedAt && results.includes(pass.results[pass.stoppedAt]?.result ?? ""))
    return pass.stoppedAt;
  return order.find(
    (g) => mandatory(enforcementOf(m, pass, g)) && results.includes(pass.results[g]?.result ?? ""),
  );
}

function passSatisfied(m: M, pass: PassRecord) {
  const st = stageDef(m, pass.stage.id);
  // A fanout's merge passed its gates again: the fanout is done (P2-37).
  if (st?.kind === "gate" || st?.kind === "verify_live" || st?.kind === "fanout")
    stageCompleted(m, pass.stage, "succeeded");
  advance(m, pass.stage.id);
}

function passFailed(m: M, pass: PassRecord, gate: string, fingerprint: string, feedback?: string) {
  const st = stageDef(m, pass.stage.id);
  // The merged branches failed a gate: no agent wrote the merge, so nothing takes the feedback.
  if (st?.kind === "fanout") {
    stageCompleted(m, pass.stage, "failed", undefined, {
      code: "gate_failed",
      message: `${gate} failed on the merged branches.`,
    });
    return block(m, "gate_failed", `${gate} failed on the merged branches of ${st.id}.`, {
      stage: pass.stage,
      blocked: { gate, retriesUsed: 0 },
    });
  }
  if (st?.kind === "gate") {
    stageCompleted(m, pass.stage, "failed", undefined, {
      code: "gate_failed",
      message: `${gate} failed.`,
    });
    if (st.on_fail === "no_op")
      return status(m, "no_op", {
        reason: "gate_failed",
        detail: `${gate} failed.`,
        stage: pass.stage,
      });
    if (st.on_fail === "fail")
      return status(m, "failed", {
        reason: "gate_failed",
        detail: `${gate} failed.`,
        stage: pass.stage,
      });
    return block(m, "gate_failed", `${gate} failed.`, {
      stage: pass.stage,
      blocked: { gate, retriesUsed: 0 },
    });
  }
  const targetId = st?.kind === "agent" ? st.on_gate_fail?.feedback_to : undefined;
  const target = targetId === undefined ? undefined : stageDef(m, targetId);
  const used = target ? (m.s.gateRetries[target.id]?.used ?? 0) : 0;
  if (target?.kind !== "agent") {
    return block(m, "gate_failed", `${gate} failed and the stage feeds failures back nowhere.`, {
      stage: pass.stage,
      blocked: { gate, retriesUsed: 0 },
    });
  }
  const max = maxGateRetries(m, target);
  const repeated = m.s.gateRetries[target.id]?.last === fingerprint;
  if (repeated || used >= max) {
    return block(
      m,
      "gate_failed",
      repeated
        ? `${gate} failed the same way twice in a row.`
        : `${gate} still fails after ${used} ${used === 1 ? "retry" : "retries"}.`,
      { stage: pass.stage, blocked: { gate, retriesUsed: used } },
    );
  }
  retryAgent(m, target, "gate_failed", {
    gate,
    fingerprint,
    ...(feedback === undefined ? {} : { feedback }),
    retriesUsed: used + 1,
  });
}

function onPassFinished(m: M, cmd: Extract<RunCommand, { type: "gate_pass_finished" }>) {
  const cur = m.s.current;
  if (m.s.passes[cmd.passId]?.stage.branch !== undefined) return onBranchPass(m, cmd);
  if (cur.kind !== "gates" || cur.passId !== cmd.passId) return;
  const pass = m.s.passes[cmd.passId] as PassRecord;
  const order = pass.gates ?? gatesOf(m, pass.stage);
  switch (cmd.outcome) {
    case "satisfied":
      return passSatisfied(m, pass);
    case "failed": {
      const gate =
        firstGate(m, pass, ["fail"]) ?? firstGate(m, pass, ["error"]) ?? order[0] ?? "gates";
      const fingerprint =
        pass.results[gate]?.fingerprint ?? `${gate}:${cmd.feedback?.hash ?? "fail"}`;
      return passFailed(m, pass, gate, fingerprint, cmd.feedback?.hash);
    }
    case "error": {
      const gate = firstGate(m, pass, ["error"]) ?? order[0] ?? "gates";
      return block(m, "gate_error", `${gate} could not run: the gate itself kept failing.`, {
        stage: pass.stage,
        blocked: { gate },
      });
    }
    case "inconclusive": {
      const gate = firstGate(m, pass, ["inconclusive"]);
      return wait(m, "awaiting_input", ownerOf(m), {
        reason: "gate_inconclusive",
        detail: `${gate ?? "A gate"} could not decide; a person settles it.`,
        stage: pass.stage,
      });
    }
  }
}

/** After a waiver or a resolution: continue, start a new pass, or stay put. */
function reconsider(m: M, pass: PassRecord) {
  const order = pass.gates ?? gatesOf(m, pass.stage);
  const blocking = order.filter((g) => mandatory(enforcementOf(m, pass, g)));
  const results = blocking.map((g) => pass.results[g]?.result);
  if (results.some((r) => r === undefined)) {
    // The pass stopped before some gates ran; a new pass runs them (cached results stay).
    return status(m, "verifying", { reason: "waived", stage: pass.stage });
  }
  if (results.every((r) => r === "pass" || r === "waived")) {
    // Every mandatory gate passed or was waived, but the pass stopped before a gate the team
    // policy requires ran (an advisory one, which the pass didn't wait on): a new pass runs it,
    // and what applies the change waits for its result (P2-R1b 1).
    if (requiredNotRun(m, pass, order) !== undefined)
      return status(m, "verifying", { reason: "waived", stage: pass.stage });
    return passSatisfied(m, pass);
  }
  if (results.some((r) => r === "inconclusive")) return;
  const gate = firstGate(m, pass, ["fail", "error"]) ?? order[0] ?? "gates";
  if (m.s.status !== "blocked") passFailed(m, pass, gate, `resolved:${gate}`);
}

// ─── After the merge: verify_live, rollback, the merge queue ─────────────────────────────────

/** A verify_live stage's window when it sets none. */
const LIVE_WINDOW_MS = 30 * 60_000;

/**
 * Starts watching the live gates on the commit that landed: `verifying_live`, a pass over the
 * merged change (`gate.pass_started`, trigger `post_effect`) and the window's timer. The
 * scheduler reports each gate's result; the window's end fails a gate still without one.
 */
function startLive(m: M, stage: VerifyLiveStage, attempt: number): "started" | "blocked" {
  const instance = { id: stage.id, attempt };
  const merged = m.s.merged;
  if (!merged) {
    block(m, "policy_denied", `Stage ${stage.id} watches a merged change, and nothing merged.`, {
      stage: instance,
    });
    return "blocked";
  }
  status(m, "verifying_live", {
    reason: "stage_started",
    detail: `Watching ${stage.gates.join(", ")} on ${merged.sha.slice(0, 12)}.`,
    stage: instance,
  });
  emit(m, "stage.started", { runId: m.s.runId, stage: instance, kind: "verify_live" });
  const cur = m.s.current as Extract<Current, { kind: "live" }>;
  const pass = m.s.passes[cur.passId] as PassRecord;
  emit(m, "gate.pass_started", {
    runId: m.s.runId,
    stage: instance,
    passId: pass.passId,
    trigger: "post_effect",
    artifactHash: pass.artifactHash,
    gates: stage.gates,
    plan: stage.gates.map((g) => ({
      gate: g,
      kind: m.config.gates[g]?.kind ?? "builtin.required_checks",
      enforcement: m.config.gates[g]?.enforcement ?? "hard_mandatory",
      tier: "external",
    })),
  });
  const window = durationMs(stage.window) ?? LIVE_WINDOW_MS;
  setTimer(m, windowTimerOf(pass.passId), "verify_live_window", m.now + window, {
    stage: instance,
  });
  return "started";
}

function recordLive(
  m: M,
  pass: PassRecord,
  gate: string,
  result: "pass" | "fail" | "error",
  summary: string,
) {
  const spec = m.config.gates[gate];
  emit(m, "gate.result_recorded", {
    runId: m.s.runId,
    stage: pass.stage,
    passId: pass.passId,
    gate,
    kind: spec?.kind ?? "builtin.required_checks",
    enforcement: spec?.enforcement ?? "hard_mandatory",
    result,
    artifactHash: pass.artifactHash,
    ...(m.s.merged ? { baseSha: m.s.merged.sha } : {}),
    definitionDigest: digestOf(spec ?? { gate }),
    cached: false,
    execution: 1,
    evidence: [],
    summary: summary.slice(0, 500) || `${gate}: ${result}`,
    ...(result === "fail" ? { fingerprint: `${gate}:${m.s.merged?.sha ?? "live"}` } : {}),
  });
}

function onLiveResult(m: M, cmd: Extract<RunCommand, { type: "live_result" }>) {
  const cur = m.s.current;
  if (cur.kind !== "live" || cur.passId !== cmd.passId) return;
  const pass = m.s.passes[cmd.passId] as PassRecord;
  if (!(pass.gates ?? []).includes(cmd.gate) || pass.results[cmd.gate] !== undefined) return;
  recordLive(m, pass, cmd.gate, cmd.result, cmd.summary);
  settleLive(m, cmd.passId);
}

/** The window closed: a gate still without a result fails (a check that never arrives fails). */
function windowClosed(m: M, timerId: string) {
  const cur = m.s.current;
  if (cur.kind !== "live" || windowTimerOf(cur.passId) !== timerId) return;
  const pass = m.s.passes[cur.passId] as PassRecord;
  const stage = stageDef(m, pass.stage.id) as VerifyLiveStage | undefined;
  for (const gate of pass.gates ?? [])
    if (pass.results[gate] === undefined)
      recordLive(
        m,
        m.s.passes[cur.passId] as PassRecord,
        gate,
        "fail",
        `No result before the ${stage?.window ?? "30m"} window closed.`,
      );
  settleLive(m, cur.passId);
}

/**
 * Once every live gate has a result: satisfied goes on (the window's timer is canceled); a
 * mandatory failure rolls back or blocks, as the stage's `on_fail` says; a mandatory gate that
 * couldn't be read blocks as `gate_error` (a broken check never reverts a merge).
 */
function settleLive(m: M, passId: string) {
  const pass = m.s.passes[passId] as PassRecord;
  if ((pass.gates ?? []).some((g) => pass.results[g] === undefined)) return;
  const timer = m.s.timers[windowTimerOf(passId)];
  if (timer?.open) emit(m, "timer.canceled", { timerId: timer.timerId, reason: "settled" });
  const failed = firstGate(m, pass, ["fail"]);
  const broken = failed === undefined ? firstGate(m, pass, ["error"]) : undefined;
  emit(m, "gate.pass_completed", {
    runId: m.s.runId,
    stage: pass.stage,
    passId,
    artifactHash: pass.artifactHash,
    outcome: failed ? "failed" : broken ? "error" : "satisfied",
    ...((failed ?? broken) ? { stoppedAt: failed ?? broken } : {}),
  });
  const after = m.s.passes[passId] as PassRecord;
  if (failed) return liveFailed(m, after, failed);
  if (broken) {
    stageCompleted(m, after.stage, "failed", undefined, {
      code: "gate_error",
      message: `${broken} couldn't be checked after the merge.`,
    });
    return block(m, "gate_error", `${broken} couldn't be checked after the merge.`, {
      stage: after.stage,
      blocked: { gate: broken },
    });
  }
  stageCompleted(m, after.stage, "succeeded");
  advance(m, after.stage.id);
}

function liveFailed(m: M, pass: PassRecord, gate: string) {
  const stage = stageDef(m, pass.stage.id) as VerifyLiveStage | undefined;
  stageCompleted(m, pass.stage, "failed", undefined, {
    code: "verify_live_failed",
    message: `${gate} failed after the merge.`,
  });
  if (stage?.on_fail === "block")
    return block(m, "gate_failed", `${gate} failed after the merge.`, {
      stage: pass.stage,
      blocked: { gate, retriesUsed: 0 },
    });
  rollback(m, pass.stage, gate);
}

/** The first mandatory live gate that failed in the latest live pass. */
function failedLiveGate(m: M): string | undefined {
  const pass = m.s.lastPassId === undefined ? undefined : m.s.passes[m.s.lastPassId];
  return pass ? (firstGate(m, pass, ["fail"]) ?? firstGate(m, pass, ["error"])) : undefined;
}

/**
 * `rolling_back`: the revert pull request is opened (`github.revert`, the run's one revert), and
 * it is a new review: people review and merge it on the forge like any pull request. The run is
 * `rolled_back` when it merges, and blocks if it is closed, can't be opened, or nobody merges it
 * before the wait's deadline.
 */
function rollback(m: M, stage: StageInstance, gate: string) {
  status(m, "rolling_back", {
    reason: "verify_live_failed",
    detail: `${gate} failed after the merge: a revert pull request is opened for review.`,
    stage,
  });
  const earlier = m.s.effects[revertKeyOf(m.s.runId)];
  if (earlier?.status === "failed" && !earlier.retryable)
    return block(
      m,
      "gate_failed",
      `${gate} failed after the merge, and the revert pull request couldn't be opened.`,
      { stage, blocked: { gate, retriesUsed: 0 } },
    );
  if (!earlier) requestRevert(m, `${gate} failed after the merge.`);
  setTimer(m, `${m.s.runId}:rollback:${stage.attempt}`, "wait", m.now + waitMs(m), { stage });
}

/** The run's revert: a person's `revert` action, or a rollback. One per run. */
function requestRevert(m: M, reason: string) {
  const merge = Object.values(m.s.effects).find(
    (fx) => fx.effect === "github.merge_pull_request" && fx.status === "succeeded",
  );
  const requires = m.deps.effectors.requiresApproval("github.revert") === true;
  const approvalId = requires ? merge?.approvalId : undefined;
  const hash = merge?.artifactHash ?? m.s.merged?.changeHash;
  const number = m.s.merged?.number ?? pullNumberOf(m.s);
  emit(m, "effect.requested", {
    runId: m.s.runId,
    stage: { id: "revert", attempt: 1 },
    idempotencyKey: revertKeyOf(m.s.runId),
    effect: "github.revert",
    kind: approvalId ? "effector" : "outbox",
    ...(approvalId ? { approvalId } : {}),
    ...(hash === undefined ? {} : { artifactHash: hash }),
    params: {
      reason,
      ...(number === undefined ? {} : { number }),
      ...(merge?.result ? { pullRequest: merge.result } : {}),
    },
  });
}

/** The pull request the run opened, from its effects. */
export function pullNumberOf(view: RunView): number | undefined {
  return latestPull(view)?.number;
}

function onObserved(m: M, cmd: Extract<RunCommand, { type: "observed" }>) {
  if (cmd.subject === "merge") return mergeObserved(m, cmd.key, cmd.pull);
  return revertObserved(m, cmd.key, cmd.pull);
}

/** The merge queue's verdict on a merge the effector queued. */
function mergeObserved(m: M, key: string, pull: PullState) {
  const cur = m.s.current;
  if (cur.kind !== "effect" || cur.key !== key || !cur.queued) return;
  const fx = m.s.effects[key] as EffectRecord;
  const change = m.s.versions.find((v) => v.hash === fx.artifactHash);
  const approved = change?.git?.commit;
  const n =
    cur.queued.number === undefined ? "The pull request" : `Pull request #${cur.queued.number}`;
  const resolved = (resolution: "merged" | "closed") =>
    emit(m, "change.resolved", {
      runId: m.s.runId,
      resolution,
      headSha: pull.headSha,
      ...(change && pull.headSha === approved ? { artifactHash: change.hash } : {}),
      ...(resolution === "merged" && pull.mergeSha ? { mergeSha: pull.mergeSha } : {}),
      ...(pull.by ? { by: pull.by } : {}),
      ...(pull.url ? { url: pull.url } : {}),
      observedVia: "poll",
    });
  const stop = (code: string, reason: string, detail: string) => {
    stageCompleted(m, fx.stage, "failed", undefined, { code, message: detail.slice(0, 500) });
    block(m, reason, detail, { stage: fx.stage });
  };
  if (pull.state === "open") {
    if (pull.queued !== false) return;
    // policy_denied: the catalog's `conflict` names another run, which a dropped merge has none of.
    return stop(
      "dequeued",
      "policy_denied",
      `${n} left the merge queue without merging (a failing merge-group check or a conflict). Fix it on the forge, then retry the merge.`,
    );
  }
  if (pull.state === "closed") {
    resolved("closed");
    return stop("closed", "policy_denied", `${n} was closed before the merge queue merged it.`);
  }
  resolved("merged");
  if (pull.headSha !== approved)
    return stop(
      "head_moved",
      "policy_denied",
      `${n} merged at ${pull.headSha.slice(0, 12)}, not the approved head ${(approved ?? "?").slice(0, 12)}.`,
    );
  if (!pull.mergeSha)
    return stop(
      "no_merge_commit",
      "policy_denied",
      `${n} merged, but the forge gave no merge commit.`,
    );
  stageCompleted(m, fx.stage, "succeeded");
  advance(m, fx.stage.id);
}

function queueTimedOut(m: M, timerId: string) {
  const cur = m.s.current;
  const t = m.s.timers[timerId];
  if (cur.kind !== "effect" || !cur.queued || !t?.stage || !sameStage(cur.stage, t.stage)) return;
  const hours = Math.round((m.deps.mergeQueueMs ?? DAY) / 3_600_000);
  stageCompleted(m, cur.stage, "failed", undefined, {
    code: "merge_queue_timeout",
    message: `Still in the merge queue after ${hours} h.`,
  });
  block(m, "policy_denied", `The pull request is still in the merge queue after ${hours} h.`, {
    stage: cur.stage,
  });
}

/** What happened to the revert pull request a rollback opened. */
function revertObserved(m: M, key: string, pull: PullState) {
  const cur = m.s.current;
  const fx = m.s.effects[key];
  if (cur.kind !== "rollback" || key !== revertKeyOf(m.s.runId) || fx?.status !== "succeeded")
    return;
  if (pull.state === "open") return;
  const gate = failedLiveGate(m) ?? "verify_live";
  const n = typeof fx.result?.number === "number" ? `#${fx.result.number}` : "";
  if (pull.state === "merged") {
    emit(m, "change.reverted", {
      runId: m.s.runId,
      ...(pull.mergeSha ? { revertSha: pull.mergeSha } : {}),
      ...(pull.by ? { by: pull.by } : {}),
      ...(pull.url ? { url: pull.url } : {}),
      detectedBy: "observer",
      reason: "verify_live_failed",
    });
    return status(m, "rolled_back", {
      reason: "reverted",
      detail: `The revert pull request ${n} merged after ${gate} failed.`.replace("  ", " "),
    });
  }
  block(
    m,
    "gate_failed",
    `The revert pull request ${n} was closed without merging; ${gate} still fails on the merged change.`.replace(
      "  ",
      " ",
    ),
    { stage: cur.stage, blocked: { gate, retriesUsed: 0 } },
  );
}

function rollbackTimedOut(m: M, timerId: string) {
  const cur = m.s.current;
  const t = m.s.timers[timerId];
  if (cur.kind !== "rollback" || !t?.stage || !sameStage(cur.stage, t.stage)) return;
  const gate = failedLiveGate(m) ?? "verify_live";
  block(
    m,
    "gate_failed",
    `Nobody merged the revert pull request before its deadline; ${gate} still fails on the merged change.`,
    { stage: cur.stage, blocked: { gate, retriesUsed: 0 } },
  );
}

/** The revert watch's search: a revert found is recorded; a failed search is tried again. */
function onRevertWatch(m: M, cmd: Extract<RunCommand, { type: "revert_watch_result" }>) {
  const watch = m.s.revertWatch;
  if (!watch || m.s.reverted) return;
  const r = cmd.result;
  if (r?.ok) {
    if (r.found)
      emit(m, "change.reverted", {
        runId: m.s.runId,
        revertSha: r.found.sha,
        ...(r.found.by ? { by: r.found.by } : {}),
        ...(r.found.url ? { url: r.found.url } : {}),
        detectedBy: "revert_watch",
      });
    return;
  }
  if (r !== null && !r.retryable) return;
  if (watch.tries >= 5) return;
  setTimer(
    m,
    `${m.s.runId}:revert_watch:${watch.tries + 1}`,
    "revert_watch",
    m.now + 3_600_000 * 2 ** (watch.tries - 1),
  );
}

// ─── Approvals ────────────────────────────────────────────────────────────────────────────────

function policyName(m: M, stage: ApprovalStage): string | undefined {
  if (!isTemplate(stage.policy)) return stage.policy;
  const r = renderTemplate(stage.policy, scope(m));
  return r.ok && typeof r.value === "string" ? r.value : undefined;
}

function openApproval(m: M, cmd: Extract<RunCommand, { type: "open_approval" }>) {
  const cur = m.s.current;
  if (cur.kind !== "approval" || cur.approvalId !== undefined || !sameStage(cur.stage, cmd.stage))
    return;
  const stage = stageDef(m, cmd.stage.id);
  if (stage?.kind !== "approval") return;
  const name = policyName(m, stage);
  const policy = name === undefined ? undefined : m.config.approvals[name];
  if (name === undefined || policy === undefined)
    return block(
      m,
      "policy_denied",
      `Stage ${stage.id}'s approval policy ${stage.policy} didn't resolve.`,
      { stage: cmd.stage },
    );
  const bindsTo: Binding[] = [];
  for (const b of Array.isArray(policy.binds_to) ? policy.binds_to : [policy.binds_to]) {
    const a = m.s.artifacts[b];
    if (!a)
      return block(
        m,
        "policy_denied",
        `Approval ${name} binds to ${b}, which no stage has produced.`,
        { stage: cmd.stage },
      );
    bindsTo.push({ name: b, hash: a.hash });
  }
  const approvalId = `${m.s.runId}:${stage.id}:${cmd.stage.attempt}:approval`;
  const autonomy = m.config.definition.spec.autonomy;
  const opened = m.approvals.open({
    runId: m.s.runId,
    stage: cmd.stage,
    approvalId,
    policyName: name,
    policy,
    bindsTo,
    parties: parties(m),
    // Earned autonomy, with the work as it stands: the risk tier and the triage agent's class.
    ...(autonomy?.mode === undefined
      ? {}
      : {
          autonomy: {
            mode: autonomy.mode,
            ...(autonomy.scope ? { scope: autonomy.scope } : {}),
            work: {
              ...(m.s.risk ? { risk: m.s.risk.tier } : {}),
              ...(m.s.workClass === undefined ? {} : { class: m.s.workClass }),
            },
          },
        }),
    resolverInputs: { ...cmd.resolver, ...rolesOf(m), owner: ownerOf(m) },
    now: m.now,
  });
  if (!opened.ok)
    return block(m, "policy_denied", `Approval ${name}: ${opened.error.message}`, {
      stage: cmd.stage,
    });
  const o = opened.value;
  const quorum = o.quorum.filter((q) => q.required >= 1);
  if (quorum.length === 0)
    return block(m, "policy_denied", `Approval ${name} has no quorum.`, { stage: cmd.stage });
  const mode = autonomy?.mode;
  // In shadow mode the policy says what auto mode would have done.
  const would = (o as ApprovalOpened & { wouldAutoApprove?: unknown }).wouldAutoApprove;
  emit(m, "approval.requested", {
    runId: m.s.runId,
    stage: cmd.stage,
    approvalId,
    policy: name,
    bindsTo,
    quorum: quorum.map((q) => ({ group: q.group, required: q.required, eligible: q.eligible })),
    excluded: o.excluded,
    ...(o.expiresAt === undefined ? {} : { expiresAt: iso(o.expiresAt) }),
    ...(mode === undefined ? {} : { autonomyMode: mode }),
    ...(mode === "shadow" && typeof would === "boolean" ? { wouldAutoApprove: would } : {}),
  });
  o.timers.forEach((t, i) => {
    setTimer(m, `${approvalId}:${t.purpose}:${i + 1}`, t.purpose, t.due, {
      approvalId,
      stage: cmd.stage,
    });
  });
  const approval = m.s.approvals[approvalId] as ApprovalRecord;
  // The pinned team policy's never_auto is checked again here: a person approves it.
  const notAuto = o.autoApprove ? neverAuto(m, bindsTo, stage.id) : undefined;
  if (o.autoApprove && notAuto === undefined && advisoryClean(m, bindsTo)) {
    emit(m, "approval.auto_approved", {
      runId: m.s.runId,
      stage: cmd.stage,
      approvalId,
      policy: name,
      bindsTo,
      sampledForAudit: false,
    });
    return closeApproval(m, approval, "satisfied");
  }
  const owner = quorum[0]?.eligible[0] ?? ownerOf(m);
  const hasExpiry = o.timers.some((t) => t.purpose === "approval_expiry");
  wait(
    m,
    "awaiting_approval",
    owner,
    {
      reason: "approval_requested",
      detail:
        `Waiting for ${name} on ${bindsTo.map((b) => b.name).join(", ")}.${notAuto === undefined ? "" : ` Autonomy would have approved it, but ${notAuto}.`}`.slice(
          0,
          500,
        ),
      stage: cmd.stage,
    },
    !hasExpiry,
    o.expiresAt ?? m.now + waitMs(m),
  );
}

/**
 * An advisory finding on a change the approval binds (the run's current change when it binds
 * none) sends an auto-approval to a person (§2.2). Each bound change is read by hash (P2-R1 H3).
 */
function advisoryClean(m: M, bindsTo: readonly Binding[]) {
  const bound = boundChanges(m, bindsTo);
  const current = currentChange(m.s);
  const changes = bound.length > 0 ? bound : current ? [current] : [];
  return changes.every((change) => {
    const pass = Object.values(m.s.passes)
      .filter((p) => p.artifactHash === change.hash)
      .at(-1);
    return (
      !pass ||
      Object.values(pass.results).every((r) => r.enforcement !== "advisory" || r.result === "pass")
    );
  });
}

function closeApproval(
  m: M,
  a: ApprovalRecord,
  closed: "satisfied" | "changes_requested" | "rejected",
  comment?: string,
) {
  for (const t of Object.values(m.s.timers))
    if (t.open && t.approvalId === a.approvalId)
      emit(m, "timer.canceled", { timerId: t.timerId, reason: "approval_closed" });
  if (closed === "satisfied") {
    emit(m, "approval.satisfied", {
      runId: m.s.runId,
      approvalId: a.approvalId,
      bindsTo: a.bindsTo,
    });
    stageCompleted(m, a.stage, "succeeded");
    status(m, "approved", { reason: "approved", stage: a.stage });
    advance(m, a.stage.id);
    return;
  }
  stageCompleted(m, a.stage, "failed", undefined, {
    code: closed,
    message: closed === "rejected" ? "The approval was rejected." : "Changes were requested.",
  });
  if (closed === "rejected") {
    status(m, "rejected", {
      reason: "rejected",
      detail: (comment ?? "Rejected.").slice(0, 500),
      stage: a.stage,
    });
    return;
  }
  const producer = m.s.artifacts[a.bindsTo[0]?.name ?? ""]?.stage.id;
  const target = producer === undefined ? undefined : stageDef(m, producer);
  if (target?.kind !== "agent")
    return block(
      m,
      "policy_denied",
      "Changes were requested, but no agent stage produced what the approval binds to.",
      { stage: a.stage },
    );
  retryAgent(m, target, "changes_requested");
}

const MIN_REASON = 10;
const DEFAULT_EXCLUDE: Exclusion[] = ["requester", "run_initiator", "agent", "last_pusher"];
const DEFAULT_DECISIONS: ApprovalDecision[] = ["approve", "request_changes", "reject"];

/** `ApprovalOpened` with the pinned policy's rules `approval.requested` has no fields for. */
type PolicyOpened = ApprovalOpened & {
  exclude?: Exclusion[];
  decisions?: ApprovalDecision[];
  channels?: ApprovalChannel[];
  order?: "any" | "sequential";
  require?: ApprovalRequirements;
};

/**
 * An open approval as its policy implementation decides it: the quorum, exclusions and expiry
 * that `approval.requested` (and any escalation) recorded, and the pinned policy's rules that
 * event can't carry: exclusions, offered decisions, channels, quorum order and requirements.
 * Rebuilt from the run's pinned configuration for every decision (and its preview), so a decision
 * after a restart is checked exactly like one before it.
 */
function openedOf(approval: ApprovalRecord, policy: ApprovalPolicySpec | undefined): PolicyOpened {
  const opened: PolicyOpened = {
    quorum: approval.quorum.map((q) => ({
      group: q.group,
      required: q.required,
      eligible: q.eligible ?? [],
    })),
    excluded: approval.excluded,
    ...(approval.expiresAt === undefined ? {} : { expiresAt: Date.parse(approval.expiresAt) }),
    timers: [],
  };
  if (!policy) return opened;
  opened.exclude = [...(policy.exclude ?? DEFAULT_EXCLUDE)];
  opened.decisions = [...(policy.decisions ?? DEFAULT_DECISIONS)];
  opened.order = policy.order ?? "any";
  if (policy.channels) opened.channels = [...policy.channels];
  if (policy.require) opened.require = { ...policy.require };
  return opened;
}

const REFUSAL: Record<string, string> = {
  not_eligible: "not_eligible",
  excluded: "separation_of_duties",
  stale_binding: "stale_binding",
  already_decided: "already_decided",
  not_open: "already_decided",
  comment_required: "reason_required",
};

/** Line comments as `approval.decided` carries them: trimmed, within the catalog's limits. */
function lineComments(given: readonly LineComment[] | undefined): LineComment[] {
  const out: LineComment[] = [];
  for (const c of given ?? []) {
    const text = typeof c?.text === "string" ? c.text.trim() : "";
    if (text === "") continue;
    if (text.length > 4000)
      refuse("invalid_decision", "A line comment is at most 4000 characters.");
    if (c.line !== undefined && !(Number.isSafeInteger(c.line) && c.line >= 1))
      refuse("invalid_decision", "A line comment's line is a positive whole number.");
    const quote = typeof c.quote === "string" ? c.quote.trim().slice(0, 500) : "";
    out.push({
      text,
      ...(c.line === undefined ? {} : { line: c.line }),
      ...(quote === "" ? {} : { quote }),
    });
  }
  if (out.length > 200) refuse("invalid_decision", "A decision carries at most 200 line comments.");
  return out;
}

function sameBindings(a: readonly Binding[], b: readonly Binding[]) {
  return (
    a.length === b.length && a.every((x) => b.some((y) => y.name === x.name && y.hash === x.hash))
  );
}

function excludedReviewer(m: M, a: ApprovalRecord, actor: Principal): boolean {
  const p = parties(m);
  const declared = m.config.approvals[a.policy]?.exclude ?? DEFAULT_EXCLUDE;
  return (
    a.excluded.some((x) => sameParty(m, x, actor)) ||
    sameParty(m, actor, p.agent) ||
    (declared.includes("requester") && sameParty(m, actor, p.requester)) ||
    (declared.includes("run_initiator") && sameParty(m, actor, p.initiator)) ||
    ((declared.includes("last_pusher") ||
      a.bindsTo.some((b) => m.s.artifacts[b.name]?.type === "git/change")) &&
      sameParty(m, actor, p.lastPusher))
  );
}

function decideApproval(
  m: M,
  action: Extract<RunActionRequest, { kind: "decide" }>,
  actor: Principal,
  via: ApprovalChannel = "web",
  collect = false,
  proof?: DirectoryAuthentication,
) {
  const a = m.s.approvals[action.approvalId];
  if (!a) refuse("not_applicable", `This run has no approval ${action.approvalId}.`);
  const approval = a as ApprovalRecord;
  if (
    m.s.current.kind !== "approval" ||
    m.s.current.approvalId !== approval.approvalId ||
    (approval.status !== "open" && !(collect && approval.status === "changes_requested"))
  )
    refuse("already_decided", `Approval ${approval.approvalId} is ${approval.status}.`);
  if (!collect && approval.guidance?.length)
    refuse("not_applicable", "Review guidance is waiting for the agent.");
  const current = approval.bindsTo.every((b) => m.s.artifacts[b.name]?.hash === b.hash);
  if (!sameBindings(action.bindsTo, approval.bindsTo) || !current)
    refuse(
      "stale_binding",
      "What you reviewed is no longer the current version: reload and look again.",
    );
  const policy = m.config.approvals[approval.policy];
  const comment = action.comment?.trim() ?? "";
  const comments = lineComments(action.comments);
  // What the policy and the agent read: the comment, then each line comment.
  const said = feedbackText(comment, comments, via);
  if ((action.decision === "request_changes" || action.decision === "reject") && said === "")
    refuse("reason_required", "Requesting changes or rejecting needs a comment.");
  if (action.decision === "reject" && said.length < MIN_REASON)
    refuse(
      "reason_required",
      `A rejection needs a written reason of at least ${MIN_REASON} characters.`,
    );
  // The pinned policy's own rules are a floor too, whatever the policy implementation does.
  if (policy?.channels && !policy.channels.includes(via))
    refuse("invalid_decision", `Approval ${approval.policy} isn't decided through ${via}.`);
  if (!(policy?.decisions ?? DEFAULT_DECISIONS).includes(action.decision))
    refuse("invalid_decision", `Approval ${approval.policy} doesn't offer ${action.decision}.`);
  if (policy?.require?.reason && said === "")
    refuse("reason_required", `Approval ${approval.policy} needs a written reason.`);
  const p = parties(m);
  // The requester may withdraw their own request (reject) even where separation of duties keeps
  // them from approving: a rejection can't satisfy anything. @agentrail/approvals has the same rule.
  // In team mode the requester is exactly the principal recorded on the run, never an alias.
  const withdrawing =
    action.decision === "reject" &&
    (m.directory ? samePrincipal(actor, p.requester) : sameAccount(actor, p.requester));
  // The workflow's own exclusions are a floor, whatever the policy implementation returned. The
  // agent (the factory's own forge account, under any kind) is always excluded.
  if (!withdrawing && excludedReviewer(m, approval, actor))
    refuse("separation_of_duties", "Separation of duties: you can't decide this approval.");
  // While a quorum is still open, a reviewer can replace their GitHub vote on the same
  // head. Keep both events in the audit log and evaluate their new request against the
  // other votes. A repeated approval must still go through the normal duplicate guard.
  const prior = collect
    ? approval.decisions.filter(
        (d) => d.channel !== "github_review" || !sameAccount(d.actor, actor),
      )
    : approval.decisions;
  const state: ApprovalState = {
    approvalId: approval.approvalId,
    bindsTo: approval.bindsTo,
    opened: openedOf(approval, policy),
    decisions: prior.map((d) => ({
      actor: d.actor,
      decision: d.decision,
      channel: d.channel,
      ...(d.group === undefined ? {} : { group: d.group }),
      ...(d.comment === undefined ? {} : { comment: d.comment }),
      at: Date.parse(d.at),
    })),
    status: "open",
  };
  const channel: ApprovalChannel = via;
  const verdict = m.approvals.decide(
    state,
    {
      approvalId: approval.approvalId,
      actor,
      decision: action.decision,
      channel,
      ...(proof === undefined ? {} : { authenticatedBy: proof }),
      bindsTo: action.bindsTo,
      ...(said === "" ? {} : { comment: said }),
      at: m.now,
    },
    p,
  );
  if (!verdict.accepted) refuse(REFUSAL[verdict.code] ?? "not_eligible", verdict.message);
  const accepted = verdict as Extract<typeof verdict, { accepted: true }>;
  const group = accepted.state.decisions.at(-1)?.group;
  emit(m, "approval.decided", {
    runId: m.s.runId,
    approvalId: approval.approvalId,
    decision: action.decision,
    bindsTo: approval.bindsTo,
    ...(group === undefined ? {} : { group }),
    channel,
    ...(comment === "" ? {} : { comment }),
    ...(comments.length === 0 ? {} : { comments }),
  });
  if (accepted.closed && !collect)
    closeApproval(m, m.s.approvals[approval.approvalId] as ApprovalRecord, accepted.closed, said);
}

// ─── Effects ──────────────────────────────────────────────────────────────────────────────────

function effectStarted(m: M, key: string) {
  const fx = m.s.effects[key];
  // Every delivery attempt is recorded (ADR-0018): a redelivery starts an effect already started.
  if (fx?.status !== "requested" && fx?.status !== "started") return;
  const revert = fx.stage.id === "revert";
  if (TERMINAL.has(m.s.status) && !revert && !isIssueStatus(fx, m.s.runId)) return;
  if (
    fx.kind === "effector" &&
    (m.actor.kind !== "effector" || m.actor.approvalId !== fx.approvalId)
  )
    return;
  emit(m, "effect.started", {
    runId: m.s.runId,
    idempotencyKey: key,
    effect: fx.effect,
    kind: fx.kind,
  });
  const cur = m.s.current;
  if (fx.kind === "effector" && cur.kind === "effect" && cur.key === key)
    status(m, "applying", { reason: "effect_started", stage: fx.stage });
}

const mergeChecksTimerPrefix = (key: string) => `${key}:retry:checks:`;

function mergeChecksWait(m: M, fx: EffectRecord) {
  if (fx.effect !== "github.merge_pull_request") return undefined;
  // Closed timers stay in the folded run, so a restart can recover the original start
  // and exclude these polls from the ordinary retry budget.
  const prefix = mergeChecksTimerPrefix(fx.key);
  const timers = Object.keys(m.s.timers).filter((id) => id.startsWith(prefix));
  const first = timers[0];
  if (!first) return undefined;
  const startedAt = Number(first.slice(prefix.length).split(":")[0]);
  return { startedAt, polls: timers.length };
}

const mergeChecksDeadline = (m: M, startedAt: number) =>
  startedAt + (m.deps.mergeChecksMs ?? 3_600_000);

function mergeChecksTimeout(error?: ErrorInfo): ErrorInfo {
  return {
    code: "checks_timeout",
    message: `Timed out waiting for required checks. ${error?.message ?? ""}`.trim().slice(0, 500),
  };
}

function failCurrentEffect(m: M, fx: EffectRecord, error: ErrorInfo) {
  stageCompleted(m, fx.stage, "failed", undefined, error);
  status(m, "failed", {
    reason: "effect_failed",
    detail: `${fx.effect}: ${error.message}`.slice(0, 500),
    stage: fx.stage,
  });
}

function effectResult(m: M, cmd: Extract<RunCommand, { type: "effect_result" }>) {
  const fx = m.s.effects[cmd.key];
  if (!fx || (fx.status !== "started" && fx.status !== "requested")) return;
  const r = cmd.result;
  if (r !== null && "skipped" in r) return;
  const current = m.s.current.kind === "effect" && m.s.current.key === cmd.key;
  if (r !== null && !r.ok && unsettled(m, fx, r, current)) return;
  if (r?.ok) {
    emit(m, "effect.succeeded", {
      runId: m.s.runId,
      idempotencyKey: cmd.key,
      effect: fx.effect,
      kind: fx.kind,
      result: r.result,
      ...(r.externalUrl === undefined ? {} : { externalUrl: r.externalUrl }),
    });
    if (current) {
      // The merge joined the merge queue: the stage ends when the queue merges it (observed).
      const cur = m.s.current;
      if (cur.kind === "effect" && cur.queued) {
        const wait = m.deps.mergeQueueMs ?? DAY;
        setTimer(m, `${m.s.runId}:queue:${fx.stage.attempt}`, "wait", m.now + wait, {
          stage: fx.stage,
        });
        return;
      }
      stageCompleted(m, fx.stage, "succeeded");
      advance(m, fx.stage.id);
    }
    return;
  }
  let error: ErrorInfo =
    r === null
      ? { code: "invalid_result", message: "The effector returned a result JSON can't carry." }
      : r.error;
  const retryable = r?.retryable;
  const checks = current && fx.effect === "github.merge_pull_request";
  const pending = checks && retryable && error.code === "checks_pending";
  const wait = checks ? mergeChecksWait(m, fx) : undefined;
  const startedAt = wait?.startedAt ?? m.now;
  const deadline = wait || pending ? mergeChecksDeadline(m, startedAt) : undefined;
  const timedOut = deadline !== undefined && m.now >= deadline && retryable;
  if (timedOut) error = mergeChecksTimeout(error);
  const policy = m.deps.effectRetries ?? { max: 3, backoffMs: 30_000 };
  const tries = fx.tries - (wait?.polls ?? 0);
  const again =
    !timedOut &&
    retryable &&
    (pending || tries < policy.max) &&
    (current || fx.stage.id === "revert" || isReviewResponse(fx, m.s.runId));
  emit(m, "effect.failed", {
    runId: m.s.runId,
    idempotencyKey: cmd.key,
    effect: fx.effect,
    kind: fx.kind,
    error,
    retryable: again,
  });
  if (again) {
    const delay = pending
      ? (m.deps.mergeChecksPollMs ?? 60_000)
      : policy.backoffMs * 2 ** (tries - 1);
    setTimer(
      m,
      pending
        ? `${mergeChecksTimerPrefix(cmd.key)}${startedAt}:${fx.tries}`
        : `${cmd.key}:retry:${fx.tries}`,
      "wait",
      Math.min(m.now + delay, deadline ?? Infinity),
      { stage: fx.stage },
    );
    return;
  }
  if (current) {
    failCurrentEffect(m, fx, error);
    return;
  }
  // A rollback whose revert couldn't be opened: the merged change still fails its live gate.
  const cur = m.s.current;
  if (cur.kind === "rollback" && cmd.key === revertKeyOf(m.s.runId)) {
    const gate = failedLiveGate(m) ?? "verify_live";
    block(
      m,
      "gate_failed",
      `${gate} failed after the merge, and the revert pull request couldn't be opened: ${error.message}`.slice(
        0,
        500,
      ),
      { stage: cur.stage, blocked: { gate, retriesUsed: 0 } },
    );
  }
}

function requestAgain(m: M, fx: EffectRecord) {
  emit(m, "effect.requested", {
    runId: m.s.runId,
    stage: fx.stage,
    idempotencyKey: fx.key,
    effect: fx.effect,
    kind: fx.kind,
    ...(fx.approvalId === undefined ? {} : { approvalId: fx.approvalId }),
    ...(fx.artifactHash === undefined ? {} : { artifactHash: fx.artifactHash }),
    ...(fx.params === undefined ? {} : { params: fx.params }),
  });
}

/** The `ErrorInfo.code` of an effect whose outcome a lookup couldn't settle (ADR-0018). */
export const OUTCOME_UNKNOWN: OutcomeUnknown = "outcome_unknown";
/** How long a redelivered `lookup` effect waits, on the delivering process's own clock. */
export const EFFECT_AMBIGUITY_MS: EffectAmbiguityMs = 120_000;

/**
 * What a repeated delivery of the effector may do. Undeclared: `lookup`, the cautious reading,
 * whether or not the effector requires approval (M6). An effector that requires approval must
 * declare itself `idempotent` (ADR-0018): the scheduler refuses to start with one that declares
 * anything else or nothing, so no approved write is quietly redelivered at once on a guess. The
 * composition roots pass the GitHub merge's declaration (`EFFECTOR_SHAPES` in `factory up`).
 */
export const guaranteeOf = (deps: Pick<DomainDeps, "effectors">, effect: string): EffectGuarantee =>
  deps.effectors.guarantee?.(effect) ?? "lookup";

/**
 * A `lookup` effect's failure that may have left its call landed (ADR-0018, problem 5): a
 * retryable one, or the effector's own `outcome_unknown`. While tries are left it is retried, no
 * sooner than `EffectAmbiguityMs` after the failure, and every retry looks first. Once they are spent nobody knows whether the
 * first call landed, so the effect fails with `outcome_unknown` instead of failing the run: a
 * current effect (and a rollback's revert) blocks the run, naming the effect's key; any other is
 * recorded for the Inbox. A person's `retry` with `effect` re-requests it under the same key, and
 * its tries count again from there. Returns whether it decided the result.
 *
 * A failure that isn't retryable settles nothing either once an earlier try may have landed
 * (P2-F38): a lookup effect is requested again only after a try that ended so (a retryable
 * failure, or `outcome_unknown` and a person's retry), so any try after the first follows one.
 * A refusal then (a read refused before it could look, P2-F33's `linear_refused`) says nothing
 * about that earlier call, so the effect is `outcome_unknown`, never retried on its own, and a
 * person checks and retries it. A first try's refusal fails as before.
 */
function unsettled(
  m: M,
  fx: EffectRecord,
  r: Extract<EffectResultBody, { ok: false }>,
  current: boolean,
): boolean {
  if (guaranteeOf(m.deps, fx.effect) !== "lookup") return false;
  const said = r.error.code === OUTCOME_UNKNOWN;
  // An earlier try (a retry follows one), or an earlier delivery of this try (redelivered after
  // the delivering process died), may have landed.
  const earlier = fx.tries > 1 || (fx.starts ?? 0) > 1;
  if (!r.retryable && !said && !earlier) return false;
  const revert = fx.stage.id === "revert";
  const retried = current || revert || isReviewResponse(fx, m.s.runId);
  const tries = fx.tries - (fx.unknownAfter ?? 0);
  const policy = m.deps.effectRetries ?? { max: 3, backoffMs: 30_000 };
  const base = { runId: m.s.runId, idempotencyKey: fx.key, effect: fx.effect, kind: fx.kind };
  if (r.retryable && !said && retried && tries < policy.max) {
    emit(m, "effect.failed", { ...base, error: r.error, retryable: true });
    // The call may have landed (a timeout, a 5xx, a reset connection), and may still be landing
    // now, after the failure came back. So the retry, which looks first, waits at least the
    // ambiguity window from the failure itself, whatever the configured backoff. Core's hold
    // counts from the start of the call (ADR-0018), which a slow failure has mostly used up.
    setTimer(
      m,
      `${fx.key}:retry:${fx.tries}`,
      "wait",
      m.now + Math.max(policy.backoffMs * 2 ** (tries - 1), EFFECT_AMBIGUITY_MS),
      { stage: fx.stage },
    );
    return true;
  }
  const error = {
    code: OUTCOME_UNKNOWN,
    message:
      `Nobody can tell whether ${fx.effect} landed: ${tries} ${tries === 1 ? "try" : "tries"} ended without settling it. Last error: ${r.error.message}`.slice(
        0,
        500,
      ),
  };
  emit(m, "effect.failed", { ...base, error, retryable: false });
  const cur = m.s.current;
  if (current || (cur.kind === "rollback" && fx.key === revertKeyOf(m.s.runId)))
    block(
      m,
      OUTCOME_UNKNOWN,
      `Check whether ${fx.effect} happened, then retry it: a retry looks for it first.`,
      { stage: fx.stage, blocked: { effect: fx.key } },
    );
  return true;
}

/**
 * A person's `retry` of an effect whose outcome is unknown: the same idempotency key, so its
 * lookup finds the first call's result if it landed. A run blocked on it resumes where it was.
 */
function retryEffect(m: M, key: string) {
  const fx = m.s.effects[key];
  if (fx?.status !== "failed" || fx.error?.code !== OUTCOME_UNKNOWN)
    refuse("not_applicable", "Only an effect whose outcome is unknown is retried by its key.");
  const effect = fx as EffectRecord;
  // A run that ended still records its revert and its issue status, and nothing else.
  if (TERMINAL.has(m.s.status) && effect.stage.id !== "revert" && !isIssueStatus(effect, m.s.runId))
    refuse("not_applicable", `The run has ended (${m.s.status}).`);
  const cur = m.s.current;
  if (cur.kind === "blocked" && cur.reason === OUTCOME_UNKNOWN) {
    if (cur.effect !== key) refuse("stale_binding", "The run is blocked on another effect.");
    const detail = `${effect.effect} is requested again under the same key; it looks for the first call's result first.`;
    status(m, effect.stage.id === "revert" ? "rolling_back" : "running", {
      reason: "effect_retried",
      detail,
      stage: effect.stage,
    });
  }
  requestAgain(m, effect);
}

// ─── Spawn (P2-40b) ───────────────────────────────────────────────────────────────────────────

/** Whether the run is a spawned child waiting for what it depends on, not yet started. */
function waitsOnDependency(m: M): boolean {
  const cur = m.s.current;
  return cur.kind === "blocked" && cur.reason === "waiting_on_dependency";
}

/**
 * The first run a spawned child depends on whose change hasn't merged, with the sentence its
 * block says; undefined when none is in its way. A child whose lineage the engine couldn't read
 * waits: it never starts ahead of a dependency it can't see.
 */
function unmetDependency(m: M): { workItemId?: string; sentence: string } | undefined {
  if (m.s.parentRunId === undefined) return undefined;
  const lineage = m.deps.lineage?.get(m.s.runId);
  if (!lineage)
    return {
      sentence: "What this spawned run depends on couldn't be read yet; it is looked at again.",
    };
  const first = lineage.dependencies.find((d) => d.state !== "merged");
  if (!first) return undefined;
  const name = `${first.title.slice(0, 120)} (${first.workItemId})`;
  return {
    workItemId: first.workItemId,
    sentence:
      first.state === "ended"
        ? `It depends on ${name}, whose run ended without merging its change.`
        : `It starts once ${name} has merged its change.`,
  };
}

/**
 * Starts a run's first stage, once nothing it depends on is in its way: a spawned child waits
 * blocked as `waiting_on_dependency`, naming the first dependency that hasn't merged, and is
 * looked at again whenever one of them merges or a person retries.
 */
function startRun(m: M) {
  const waiting = unmetDependency(m);
  if (!waiting) return advance(m, "");
  const cur = m.s.current;
  // Waiting on the same one as before: nothing new to say.
  if (
    cur.kind === "blocked" &&
    cur.reason === "waiting_on_dependency" &&
    cur.dependsOn === waiting.workItemId
  )
    return;
  block(m, "waiting_on_dependency", waiting.sentence.slice(0, 500), {
    blocked: waiting.workItemId === undefined ? {} : { dependsOn: waiting.workItemId },
  });
}

/** Asks for a planned stage's children to be created, `inMs` from now (domain.ts). */
function requestChildren(m: M, instance: StageInstance, n: number, inMs: number) {
  setTimer(m, spawnTimerId(m.s.runId, instance, n), "wait", m.now + inMs, { stage: instance });
}

/**
 * Enters a spawn stage: its children are planned, whole, before any is created. The task list is
 * checked in this transaction (its schema, its ids, every `dependsOn`, cycles, the stage's cap,
 * each task's params against the child workflow's) with the lineage's depth; a list that fails
 * any of it creates nothing and blocks the run, saying why. A list that passes is recorded once
 * (`spawn.planned`), with the ids each child's dedupe key gives it, and its children are asked
 * of the outbox. A stage entered again (a retry after its children couldn't be created) asks for
 * the same plan's children again: it never plans twice.
 *
 * The plan pins what its children are made from (P2-F77, M4): the list by its hash, read from the
 * stage `from` names when it names one (`taskListOf`), and the child workflow by the version this
 * run's configuration resolved.
 */
function startSpawn(m: M, stage: SpawnStage, attempt: number): "started" | "blocked" {
  const instance = { id: stage.id, attempt };
  status(m, "running", { reason: "stage_started", stage: instance });
  emit(m, "stage.started", { runId: m.s.runId, stage: instance, kind: "spawn" });
  const refused = (detail: string): "blocked" => {
    const message = detail.slice(0, 500);
    stageCompleted(m, instance, "failed", undefined, { code: "spawn_refused", message });
    block(m, "policy_denied", message, { stage: instance });
    return "blocked";
  };
  // The list the stage names: for `<stage>.<output>`, the one that stage wrote, whatever a later
  // stage wrote under the same name (P2-F77, M4).
  const list = stage.from === undefined ? undefined : taskListOf(m.s, stage.from);
  const planned = m.s.spawned?.[stage.id];
  if (planned) {
    if (planned.tasks !== list?.hash)
      return refused(
        `${stage.id} planned its children from another version of ${stage.from ?? "its work item"}; a stage plans once.`,
      );
    requestChildren(m, instance, 1, 0);
    return "started";
  }
  // How deep the lineage is already: a run intake started is at 0.
  const depth = m.s.parentRunId === undefined ? 0 : m.deps.lineage?.get(m.s.runId)?.depth;
  if (depth === undefined)
    return refused(`${stage.id} can't spawn: this run's lineage couldn't be read. Retry.`);
  if (depth >= SPAWN_LIMITS.maxDepth)
    return refused(
      `${stage.id} can't spawn: this run is ${depth} spawns deep, and a lineage goes at most ${SPAWN_LIMITS.maxDepth} deep.`,
    );
  let tasks: ReturnType<typeof singleTask>[];
  if (stage.from === undefined) tasks = [singleTask(m.s, stage)];
  else {
    if (!list || list.type !== TASKS_TYPE)
      return refused(`${stage.id} spawns from ${stage.from}, and the run has no such task list.`);
    const checked = checkTaskList(
      m.deps.contents.get(list.hash),
      childCap(stage),
      m.config.spawns?.[stage.id]?.params,
    );
    if (!checked.ok)
      return refused(
        `${stage.id} creates no child: ${checked.problems.slice(0, 3).join("; ")}${checked.problems.length > 3 ? `; and ${checked.problems.length - 3} more` : ""}.`,
      );
    tasks = checked.tasks;
  }
  emit(m, "spawn.planned", {
    runId: m.s.runId,
    stage: instance,
    // The child workflow as this run's configuration resolved it (`name@version`, `RunConfig
    // .spawns`), never the stage's selector: every child of the plan runs that version, whatever
    // version is the latest when each is created (P2-F77, M4).
    template: m.config.spawns?.[stage.id]?.workflow ?? stage.template,
    ...(list === undefined ? {} : { tasks: list.hash }),
    children: tasks.map((t) => ({
      task: t.id,
      title: t.title.slice(0, 200) || t.id,
      ...spawnedIds(spawnKey(m.s.runId, stage.id, t.id)),
      dependsOn: [...(t.dependsOn ?? [])],
    })),
  });
  requestChildren(m, instance, 1, 0);
  return "started";
}

/**
 * The creation's answer: every planned child exists (the stage completes, and the run goes on:
 * it doesn't wait for its children), or it couldn't run and is asked for again, or it can't be
 * done as planned and the run blocks, saying why.
 */
function onSpawned(m: M, cmd: Extract<RunCommand, { type: "spawn_result" }>) {
  const cur = m.s.current;
  if (cur.kind !== "spawn") return;
  const plan = m.s.spawned?.[cur.stage.id];
  const request = plan?.request;
  if (!plan || !request || request.timer !== cmd.timerId) return;
  const r: SpawnResultBody = cmd.result ?? {
    ok: false,
    error: { code: "invalid_result", message: "the creation gave no answer" },
    retryable: true,
  };
  if ("skipped" in r) return;
  const made = r.ok ? new Set(r.children.map((c) => c.runId)) : undefined;
  const missing = made ? plan.children.filter((c) => !made.has(c.runId)) : [];
  if (r.ok && missing.length === 0) {
    stageCompleted(m, cur.stage, "succeeded");
    return advance(m, cur.stage.id);
  }
  const error = r.ok
    ? { code: "spawn_incomplete", message: `${missing.length} planned children weren't created` }
    : r.error;
  const again = r.ok || r.retryable;
  if (again && request.n < SPAWN_TRIES)
    return requestChildren(m, cur.stage, request.n + 1, SPAWN_RETRY_MS * 2 ** (request.n - 1));
  const detail =
    `The children of ${cur.stage.id} couldn't be created: ${error.message}. Retry asks for them again.`.slice(
      0,
      500,
    );
  stageCompleted(m, cur.stage, "failed", undefined, { code: error.code, message: detail });
  block(m, "policy_denied", detail, { stage: cur.stage });
}

// ─── Fanout (P2-37) ───────────────────────────────────────────────────────────────────────────

/** The run's fanout while it is the run's current stage, with its definition. */
function liveFanout(m: M): { f: FanoutRecord; def: FanoutStage } | undefined {
  const cur = m.s.current;
  const f = m.s.fanout;
  if (cur.kind !== "fanout" || !f || !sameStage(cur.stage, f.stage) || TERMINAL.has(m.s.status))
    return undefined;
  const def = fanoutOf(stages(m), f.stage.id);
  return def ? { f, def } : undefined;
}

/** The live fanout's branch that `stage` names, at exactly that attempt. */
function branchIn(
  m: M,
  stage: StageInstance,
): { f: FanoutRecord; def: FanoutStage; b: BranchRecord } | undefined {
  const live = liveFanout(m);
  if (!live || stage.branch === undefined || live.f.stage.id !== stage.id) return undefined;
  const b = live.f.branches.find((x) => x.branch === stage.branch);
  return b && b.attempt === stage.attempt ? { ...live, b } : undefined;
}

const oneLine = (text: string | undefined) => {
  const line = text?.split("\n").find((l) => l.trim() !== "");
  return line === undefined ? undefined : line.trim().slice(0, 200);
};

/** Enters a fanout: its stage starts, its connections are checked once, then its branches. */
function startFanout(m: M, stage: FanoutStage, attempt: number): "started" | "blocked" {
  const instance = { id: stage.id, attempt };
  const spent = budgetOf(m);
  if (spent.exceeded) {
    block(
      m,
      "budget_exceeded",
      `The run reached its ${spent.exceeded} budget before ${stage.id} could start.`,
      { stage: instance },
    );
    return "blocked";
  }
  // The pinned team policy, and the profile its branches get (ADR-0019 §4, §7).
  const denied = stageDenied(m, branchAgent(stage));
  if (denied !== undefined) {
    block(m, "policy_denied", denied.slice(0, 500), { stage: instance });
    return "blocked";
  }
  // Its branches run in one pool, with one profile (P2-R3d M6).
  const misplaced = mcpOutOfPlace(m, branchAgent(stage));
  if (misplaced) {
    block(m, "policy_denied", misplaced.detail, {
      stage: instance,
      blocked: { pool: misplaced.pool },
    });
    return "blocked";
  }
  status(m, "running", { reason: "stage_started", stage: instance });
  emit(m, "stage.started", { runId: m.s.runId, stage: instance, kind: "fanout" });
  const body = branchAgent(stage);
  if (connectionNeeds(m.s, m.config, m.deps, body).length > 0) {
    requestCheck(m, body, instance);
    return "started";
  }
  beginBranches(m, stage, instance);
  return "started";
}

/** `fanout.started`: every branch, with its git branch and partition, waits for a worker. */
function beginBranches(m: M, stage: FanoutStage, instance: StageInstance) {
  const n = widthOf(stage);
  status(m, "running", {
    reason: "stage_started",
    detail: `${stage.id} starts ${n} branches.`,
    stage: instance,
  });
  emit(m, "fanout.started", {
    runId: m.s.runId,
    stage: instance,
    share: stage.share ?? "none",
    branches: Array.from({ length: n }, (_, i) => {
      const partition = stage.partitions?.[i];
      return {
        branch: branchName(i),
        gitBranch: branchGitBranch(m.s.runId, branchName(i)),
        ...(partition ? { partition: partition.id } : {}),
      };
    }),
  });
}

/** A branch's lease: its attempt starts with its first one; a reclaimed one replaces the last. */
function branchLeaseGranted(m: M, body: Extract<RunCommand, { type: "lease_granted" }>) {
  const at = branchIn(m, body.stage);
  if (!at) return;
  const { b, def } = at;
  if (b.phase === "leased") {
    const old = b.lease;
    if (!old || old.leaseId !== body.replaces) return;
    expireLease(m, old);
  } else if (b.phase !== "ready") return;
  const r = resolveAgent(m.s, m.config, m.deps, branchAgent(def));
  const pool = b.pool ?? r.pool;
  const bundle = bundleOf(m.config, r.profile);
  if (b.started !== body.stage.attempt)
    emit(m, "stage.started", {
      runId: m.s.runId,
      stage: body.stage,
      kind: "agent",
      ...(r.profile === undefined ? {} : { profile: r.profile }),
      ...(r.profileBy === undefined ? {} : { profileBy: r.profileBy }),
      ...(bundle === undefined ? {} : { bundleDigest: bundle }),
      harness: r.harness,
      ...(r.model === undefined ? {} : { model: r.model }),
      pool,
      runner: r.runner,
      ...(r.isolation === undefined ? {} : { isolation: r.isolation }),
    });
  emit(m, "lease.granted", {
    leaseId: body.leaseId,
    runId: m.s.runId,
    stage: body.stage,
    worker: body.worker,
    pool,
    epoch: body.epoch,
    expiresAt: iso(body.expiresAt),
    heartbeatSeconds: body.heartbeatSeconds,
  });
  // The lease was granted with the branch's paths reserved (P2-40b): once no branch waits on a
  // path conflict any more, the run is no longer blocked on one.
  if (
    m.s.status === "blocked" &&
    m.s.reason === "conflict" &&
    !m.s.fanout?.branches.some((x) => x.conflict !== undefined)
  )
    status(m, "running", {
      reason: "conflict_cleared",
      detail: `${def.id}'s branch ${b.branch} has its paths; the fanout goes on.`,
      stage: at.f.stage,
    });
}

/** An artifact a branch submitted: the branch's own until selection or integration. */
function recordBranchArtifact(
  m: M,
  a: ProducedArtifact,
  stage: StageInstance,
  b: BranchRecord,
  derivedFrom: string[],
) {
  const prev = b.artifacts[a.name];
  if (prev?.hash === a.hash) return;
  const decl = m.config.definition.spec.artifacts?.[a.name];
  emit(m, "artifact.recorded", {
    manifest: {
      hash: a.hash,
      name: a.name,
      type: a.type,
      schemaVersion: 1,
      producedBy: { runId: m.s.runId, stage },
      derivedFrom,
      ...(prev ? { supersedes: prev.hash } : {}),
      sizeBytes: a.sizeBytes ?? 0,
      sensitivity: decl?.sensitivity ?? "normal",
      ...(a.mediaType === undefined ? {} : { mediaType: a.mediaType }),
      ...(a.git
        ? {
            git: {
              repo: a.git.repo,
              commit: a.git.headSha,
              branch: a.git.ref.replace(/^refs\/heads\//, ""),
              baseRef: a.git.baseRef,
              baseCommit: a.git.baseSha,
            },
          }
        : {}),
      createdAt: m.iso,
    },
  });
}

/**
 * A branch's attempt reported. Its lease goes; what happens next is the branch's alone. Core
 * admitted the report under the branch's lease row in this transaction (its fence and its current
 * expiry); a branch that no longer holds that lease here (a cancel, a reclaim, a newer lease)
 * records nothing, and no receipt says it did (P2-R3d H3).
 */
function onBranchOutcome(m: M, cmd: Extract<RunCommand, { type: "agent_outcome" }>) {
  const at = branchIn(m, cmd.stage);
  if (at?.b.phase !== "leased" || at.b.lease?.leaseId !== cmd.leaseId)
    return refuse(
      LEASE_LAPSED,
      `The branch no longer holds the lease ${cmd.leaseId}, so its report isn't recorded.`,
    );
  const { def, b } = at;
  const body = branchAgent(def);
  const o = cmd.outcome;
  releaseLease(m, at.b.lease, o.kind === "canceled" ? "canceled" : "completed");
  if ("transcript" in o) recordTranscript(m, cmd.stage, o.transcript);
  const resume = "resume" in o ? o.resume : undefined;
  switch (o.kind) {
    case "submitted": {
      const invalid = invalidOutputs(
        m,
        body,
        o.artifacts,
        undefined,
        branchPushRef(m.s.runId, b.branch),
      );
      if (invalid)
        return failBranch(
          m,
          cmd.stage,
          o.usage,
          { code: "invalid_output", message: `The agent's submission was refused: ${invalid}.` },
          true,
          resume,
        );
      const derivedFrom = inputHashes(m, body);
      for (const a of o.artifacts) recordBranchArtifact(m, a, cmd.stage, b, derivedFrom);
      emit(m, "stage.submitted", {
        runId: m.s.runId,
        stage: cmd.stage,
        artifacts: o.artifacts.map((a): Binding => ({ name: a.name, hash: a.hash })),
      });
      stageCompleted(m, cmd.stage, "succeeded", o.usage, undefined, resume);
      const change = o.artifacts.find((a) => a.type === "git/change");
      const primary = (change ?? o.artifacts[0]) as ProducedArtifact;
      const stats = change ? (cmd.change ?? m.deps.contents.stats(change.hash)) : undefined;
      const summary = oneLine(o.summary);
      // A partition's branch changes only its own paths (its reservation, §5.8): none outside
      // its partition, and none another partition's globs match too (P2-R3a H7). A configuration
      // compiled before the compiler refused overlapping partitions can still have them; a path
      // two partitions match is neither's, so the branch that changed it is disqualified.
      const partition = def.partitions?.find((p) => p.id === b.partition);
      if (partition && change) {
        const violation = stats
          ? partitionViolation(def, partition, stats.paths)
          : `Its changed paths couldn't be read, so its partition ${partition.id} can't be checked.`;
        if (violation !== undefined)
          return completeBranch(m, cmd.stage, "disqualified", {
            artifactHash: change.hash,
            disqualifiedBy: "partition_paths",
            summary: violation.slice(0, 200),
          });
      }
      const now = branchIn(m, cmd.stage)?.b;
      // Its gates run on its change (the scheduler starts the pass the fold opened).
      if (now?.phase === "gates" && branchGates(def).length > 0) return;
      return completeBranch(m, cmd.stage, "candidate", {
        artifactHash: primary.hash,
        ...(summary === undefined ? {} : { summary }),
        metrics: metricsOf({}, stats),
      });
    }
    case "question":
      // A branch runs on its own: nobody answers one of several attempts mid-way.
      stageCompleted(m, cmd.stage, "succeeded", o.usage, undefined, resume);
      return completeBranch(m, cmd.stage, "failed", {
        summary: `It asked a question a branch can't wait for: ${o.question}`.slice(0, 200),
      });
    case "no_op":
      stageCompleted(m, cmd.stage, "succeeded", o.usage);
      return completeBranch(m, cmd.stage, "failed", {
        summary: `It found nothing to do: ${o.reason}`.slice(0, 200),
      });
    case "budget_exceeded":
      stageCompleted(
        m,
        cmd.stage,
        "failed",
        o.usage,
        { code: "budget_exceeded", message: "The attempt reached its budget." },
        resume,
      );
      return completeBranch(m, cmd.stage, "failed", { summary: "It stopped at its budget." });
    case "failed":
      return failBranch(m, cmd.stage, o.usage, o.error, o.retryable, resume);
    case "canceled":
      return failBranch(
        m,
        cmd.stage,
        o.usage,
        { code: "canceled", message: "The attempt stopped before it finished." },
        true,
      );
  }
}

/** A branch's attempt failed: one more when it is worth it, else the branch has failed. */
function failBranch(
  m: M,
  instance: StageInstance,
  usage: Usage,
  error: ErrorInfo,
  retryable: boolean,
  resume?: string,
) {
  stageCompleted(m, instance, "failed", usage, error, resume);
  const at = branchIn(m, instance);
  if (!at) return;
  if (retryable && at.b.errorRetries < 1) {
    emit(m, "stage.retry_scheduled", {
      runId: m.s.runId,
      stage: { ...instance, attempt: (m.s.branchAttempts?.[at.b.branch] ?? instance.attempt) + 1 },
      cause: "error",
      retriesUsed: 0,
      retriesMax: maxGateRetries(m, branchAgent(at.def)),
    });
    return;
  }
  completeBranch(m, instance, "failed", {
    summary: (oneLine(error.message) ?? error.code).slice(0, 200),
  });
}

/** `fanout.branch_completed`; once every branch has, the fanout selects or integrates. */
function completeBranch(
  m: M,
  instance: StageInstance,
  outcome: "candidate" | "disqualified" | "failed" | "canceled",
  extra: {
    artifactHash?: string;
    summary?: string;
    metrics?: Record<string, number>;
    disqualifiedBy?: string;
  } = {},
) {
  emit(m, "fanout.branch_completed", {
    runId: m.s.runId,
    stage: instance,
    branch: instance.branch,
    outcome,
    ...(extra.artifactHash === undefined ? {} : { artifactHash: extra.artifactHash }),
    ...(extra.summary === undefined || extra.summary === "" ? {} : { summary: extra.summary }),
    ...(extra.disqualifiedBy === undefined ? {} : { disqualifiedBy: extra.disqualifiedBy }),
    ...(extra.metrics === undefined || Object.keys(extra.metrics).length === 0
      ? {}
      : { metrics: extra.metrics }),
  });
  const live = liveFanout(m);
  if (live?.f.branches.every((x) => x.phase === "done")) settleFanout(m, live.f, live.def);
}

/** A branch's gates: satisfied makes it a candidate; anything else disqualifies it. */
function onBranchPass(m: M, cmd: Extract<RunCommand, { type: "gate_pass_finished" }>) {
  const live = liveFanout(m);
  const b = live?.f.branches.find((x) => x.passId === cmd.passId && x.phase === "gates");
  const pass = m.s.passes[cmd.passId];
  if (!live || !b || !pass) return;
  const instance = branchStage(live.f, b);
  const metrics = metricsOf(pass.results, m.deps.contents.stats(pass.artifactHash));
  if (cmd.outcome === "satisfied")
    return completeBranch(m, instance, "candidate", { artifactHash: pass.artifactHash, metrics });
  const order = pass.gates ?? gatesOf(m, pass.stage);
  const gate =
    firstGate(m, pass, ["fail"]) ??
    firstGate(m, pass, ["error"]) ??
    firstGate(m, pass, ["inconclusive"]) ??
    order[0] ??
    "gates";
  completeBranch(m, instance, "disqualified", {
    artifactHash: pass.artifactHash,
    disqualifiedBy: gate,
    metrics,
  });
}

function candidateOf(m: M, def: FanoutStage, b: BranchRecord): Candidate {
  const judge = def.select?.strategy === "judge" ? def.select.judge : undefined;
  const pass = b.passId === undefined ? undefined : m.s.passes[b.passId];
  const verdict = judge === undefined ? undefined : pass?.results[judge];
  return {
    branch: b.branch,
    artifactHash: b.artifactHash ?? "",
    metrics: { ...(b.metrics ?? {}) },
    ...(verdict
      ? {
          judge: {
            result: verdict.result,
            ...(verdict.confidence === undefined ? {} : { confidence: verdict.confidence }),
          },
        }
      : {}),
  };
}

const names = (bs: readonly BranchRecord[]) =>
  bs
    .map(
      (b) =>
        `${b.branch}${b.partition ? ` (${b.partition})` : ""} ${b.outcome === "disqualified" ? `disqualified by ${b.disqualifiedBy ?? "a gate"}` : (b.outcome ?? "unfinished")}`,
    )
    .join(", ");

/** Every branch has settled: partitions are merged; attempts are selected among. */
function settleFanout(m: M, f: FanoutRecord, def: FanoutStage) {
  if (f.selected || f.integration) return;
  if (f.partitioned) {
    const missing = f.branches.filter((b) => b.outcome !== "candidate");
    if (missing.length > 0) {
      const detail =
        `${def.id} can't integrate: ${names(missing)}. Retry runs the fanout again.`.slice(0, 500);
      stageCompleted(m, f.stage, "failed", undefined, {
        code: "partition_failed",
        message: detail,
      });
      return block(m, "policy_denied", detail, { stage: f.stage });
    }
    return requestIntegration(m, f.stage, 1, 0);
  }
  const candidates = f.branches.filter((b) => b.outcome === "candidate");
  if (candidates.length === 0) {
    const detail =
      `No branch of ${def.id} is a candidate: ${names(f.branches)}. Retry runs the fanout again.`.slice(
        0,
        500,
      );
    stageCompleted(m, f.stage, "failed", undefined, { code: "no_candidate", message: detail });
    return block(m, "policy_denied", detail, { stage: f.stage });
  }
  const select = def.select ?? { strategy: "best_by" as const };
  const ranked = candidates.map((b) => candidateOf(m, def, b));
  if (select.strategy === "human") {
    const options = candidates.map((b, i) => selectionOption(ranked[i] as Candidate, b.summary));
    return ask(
      m,
      f.stage,
      selectionQuestionId(m.s.runId, f.stage),
      `Which branch of ${def.id} should the run keep? ${candidates.length} of ${f.branches.length} passed their gates. Answer with its branch, such as ${candidates[0]?.branch}.`,
      options,
    );
  }
  keepBranches(m, f, def, select.strategy, rankCandidates(select, ranked));
}

/**
 * `fanout.selected`, then the first kept branch's outputs become the run's: recorded again under
 * the fanout's own stage, so approvals and effects bind to them as to any stage's outputs.
 */
function keepBranches(
  m: M,
  f: FanoutRecord,
  def: FanoutStage,
  strategy: "best_by" | "pareto" | "judge" | "human",
  ranking: Ranking,
) {
  const order = (branch: string) => Number(branch.slice(1));
  const dropped = [
    ...ranking.dropped,
    ...f.branches
      .filter((b) => b.outcome !== "candidate")
      .map((b) => ({ branch: b.branch, reason: b.outcome ?? "failed" })),
  ].sort((a, b) => order(a.branch) - order(b.branch));
  emit(m, "fanout.selected", {
    runId: m.s.runId,
    stage: f.stage,
    strategy,
    ...(ranking.objectives && ranking.objectives.length > 0
      ? { objectives: ranking.objectives }
      : {}),
    kept: ranking.kept.map((c) => ({
      branch: c.branch,
      artifactHash: c.artifactHash,
      ...(Object.keys(c.metrics).length === 0 ? {} : { metrics: c.metrics }),
    })),
    dropped,
  });
  const best = f.branches.find((b) => b.branch === ranking.kept[0]?.branch);
  if (!best) return;
  const body = branchAgent(def);
  const derivedFrom = inputHashes(m, body);
  const outputs = Object.values(best.artifacts).sort(
    (a, b) => body.outputs.indexOf(a.name) - body.outputs.indexOf(b.name),
  );
  for (const a of outputs) recordArtifact(m, producedOf(a), f.stage, derivedFrom);
  const change = outputs.find((a) => a.type === "git/change");
  if (change) classifyChange(m, change.hash);
  stageCompleted(m, f.stage, "succeeded");
  advance(m, def.id);
}

/** A recorded artifact as a stage's output again. */
function producedOf(a: ArtifactRecord): ProducedArtifact {
  return {
    name: a.name,
    type: a.type as ProducedArtifact["type"],
    hash: a.hash,
    ...(a.mediaType === undefined ? {} : { mediaType: a.mediaType }),
    sizeBytes: a.sizeBytes,
    ...(a.git
      ? {
          git: {
            repo: a.git.repo,
            ref: `refs/heads/${a.git.branch ?? ""}`,
            baseRef: a.git.baseRef ?? "",
            baseSha: a.git.baseCommit ?? "",
            headSha: a.git.commit,
          },
        }
      : {}),
  };
}

/** Change statistics a command carried, when they are well formed. */
function statsOf(value: unknown): ChangeStats | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Record<string, unknown>;
  const count = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  if (!Array.isArray(v.paths) || !v.paths.every((p) => typeof p === "string")) return undefined;
  if (!count(v.linesChanged) || !count(v.filesChanged)) return undefined;
  return {
    paths: [...(v.paths as string[])],
    linesChanged: v.linesChanged as number,
    filesChanged: v.filesChanged as number,
  };
}

/** The most paths a merge's recorded statistics name (`fanout.integrated.stats`). */
export const MERGE_STATS_PATHS = 10_000;

/**
 * The most bytes a merge's recorded statistics take, as JSON in UTF-8 (R3f M3): a quarter of the
 * 4 MiB an effect's result and a commit may be (`COMMIT_LIMITS.commitBytes`), so the merge's
 * answer, which carries them, and the commit that records them, with the merge's change and the
 * events that follow it, stay well inside that limit.
 */
export const MERGE_STATS_BYTES = 1024 * 1024;

/**
 * A merge's statistics as `fanout.integrated` records them: `unknown` for a merge touching more
 * than `MERGE_STATS_PATHS` paths, whose statistics take more than `MERGE_STATS_BYTES` (long
 * paths), or naming an empty one, which the event can't carry. The scheduler bounds them so
 * before the merge's answer is serialized (R3f M3), and the decider again whatever it reads.
 */
export function recordableStats(
  stats: ChangeStats | typeof UNKNOWN_CHANGE,
): ChangeStats | typeof UNKNOWN_CHANGE {
  if (stats === UNKNOWN_CHANGE) return stats;
  if (stats.paths.length > MERGE_STATS_PATHS || stats.paths.some((p) => p === ""))
    return UNKNOWN_CHANGE;
  if (new TextEncoder().encode(JSON.stringify(stats)).byteLength > MERGE_STATS_BYTES)
    return UNKNOWN_CHANGE;
  return stats;
}

/**
 * The risk rules over a change that became the run's: they can raise the tier, never lower it.
 * Its paths and size as the log records them (a merge's), else this process's description.
 */
function classifyChange(m: M, hash: string) {
  const floor = m.s.risk?.tier;
  const stats = changeStats(m.s, m.deps, hash, m.reread);
  const c = classify(
    m.config.definition.spec.risk,
    scope(m, stats ?? UNKNOWN_CHANGE),
    floor,
    m.s.risk?.rule,
  );
  emit(m, "run.risk_classified", {
    runId: m.s.runId,
    tier: c.tier,
    ...(floor ? { previousTier: floor } : {}),
    rule: c.rule,
  });
}

/** The branch a person's answer picks, or a refusal that names the choices. */
function pickOf(
  m: M,
  def: FanoutStage,
  q: Extract<Current, { kind: "question" }>,
  text: string,
): string {
  const f = m.s.fanout;
  if (!f || !sameStage(f.stage, q.stage) || f.selected)
    return refuse("not_applicable", `${def.id}'s branches are no longer waiting for a pick.`);
  const candidates = f.branches.filter((b) => b.outcome === "candidate").map((b) => b.branch);
  const pick = parseSelection(text, candidates);
  if (pick === undefined)
    return refuse(
      "invalid_decision",
      `Answer with the branch to keep: ${candidates.join(", ")}.`.slice(0, 500),
    );
  return pick;
}

function keepPicked(m: M, def: FanoutStage, pick: string) {
  const f = m.s.fanout as FanoutRecord;
  const candidates = f.branches.filter((b) => b.outcome === "candidate");
  const chosen = candidates.find((b) => b.branch === pick) as BranchRecord;
  keepBranches(m, f, def, "human", {
    kept: [candidateOf(m, def, chosen)],
    dropped: candidates
      .filter((b) => b.branch !== pick)
      .map((b) => ({ branch: b.branch, reason: "not_selected" as const })),
  });
}

/** Asks the outbox to merge the branches, `inMs` from now (domain.ts delivers it). */
function requestIntegration(m: M, instance: StageInstance, n: number, inMs: number) {
  setTimer(m, integrateTimerId(m.s.runId, instance, n), "wait", m.now + inMs, {
    stage: instance,
  });
}

/** The merge's answer: merged (its gates run again), a conflict, or a failure to retry. */
function onIntegrated(m: M, cmd: Extract<RunCommand, { type: "integrate_result" }>) {
  const live = liveFanout(m);
  if (!live || live.f.integration?.timer !== cmd.timerId || live.f.integrated) return;
  const r = cmd.result;
  if (r !== null && "skipped" in r) return;
  const { f, def } = live;
  const n = live.f.integration.n;
  const stop = (code: string, detail: string) => {
    stageCompleted(m, f.stage, "failed", undefined, { code, message: detail.slice(0, 500) });
    block(m, "policy_denied", detail.slice(0, 500), { stage: f.stage });
  };
  if (r === null || !r.ok) {
    const error =
      r === null
        ? { code: "invalid_result", message: "the integrator's answer couldn't be read" }
        : r.error;
    const retryable = r === null || r.error.retryable === true;
    if (retryable && n < INTEGRATE_TRIES)
      return requestIntegration(m, f.stage, n + 1, INTEGRATE_RETRY_MS * 2 ** (n - 1));
    return stop(
      "integrate_failed",
      `The branches of ${def.id} couldn't be merged: ${error.message}. Retry runs the fanout again.`,
    );
  }
  const branches = f.branches.map((b) => b.branch);
  const v = r.value;
  if (v.outcome === "conflict") {
    const paths = (Array.isArray(v.conflictPaths) ? v.conflictPaths : [])
      .filter((p): p is string => typeof p === "string" && p !== "")
      .slice(0, 100);
    if (paths.length === 0)
      return stop(
        "integrate_failed",
        `The integrator reported a conflict in ${def.id} naming no path.`,
      );
    emit(m, "fanout.integrated", {
      runId: m.s.runId,
      stage: f.stage,
      outcome: "conflict",
      branches,
      conflictPaths: paths,
    });
    const detail =
      `The branches of ${def.id} conflict in ${paths.slice(0, 3).join(", ")}${paths.length > 3 ? ` and ${paths.length - 3} more` : ""}.`.slice(
        0,
        500,
      );
    stageCompleted(m, f.stage, "failed", undefined, { code: "conflict", message: detail });
    if (def.integrate?.on_conflict === "fail")
      return status(m, "failed", { reason: "conflict", detail, stage: f.stage });
    // A merge of one run's own branches names the paths it conflicts in (`blocked.paths`), not
    // another run: the catalog's `conflict` takes either.
    return block(
      m,
      "conflict",
      `${detail} Resolve it on the branches, or retry the fanout.`.slice(0, 500),
      { stage: f.stage, blocked: { paths } },
    );
  }
  // The merge is checked against what the coordinator asked for, never taken at its word.
  const changes = f.branches.map((b) =>
    Object.values(b.artifacts).find((a) => a.type === "git/change"),
  );
  const first = changes[0];
  const change = v.change;
  const output = first?.name ?? "change";
  const expected = integrateRef(m.s.runId, def.id);
  const git = change?.git;
  const wrong =
    !git || change.type !== "git/change"
      ? "it isn't a git change"
      : git.ref !== expected
        ? `it was pushed to ${git.ref}, not ${expected}`
        : gitChangeHash(git) !== change.hash
          ? "its hash doesn't match its commits"
          : git.repo !== first?.git?.repo || git.baseSha !== first?.git?.baseCommit
            ? "it isn't on the branches' repository and base"
            : undefined;
  if (wrong !== undefined)
    return stop("integrate_invalid", `The integrator's merge of ${def.id} was refused: ${wrong}.`);
  // The merge's paths and size as the scheduler read them before this decision (P2-R3a H8), or
  // `unknown` when they couldn't be read, never an empty change. Recorded with the merge (P2-R3d
  // M1): the risk rules and any `when` decided below see them, and so does every later decision,
  // in this process or after a restart, whatever a cache holds. A row delivered before Wave 3b
  // carries none: they are read from the cache once, here, and recorded.
  const stats = recordableStats(
    statsOf(r.stats) ?? m.deps.contents.stats(change.hash) ?? UNKNOWN_CHANGE,
  );
  emit(m, "fanout.integrated", {
    runId: m.s.runId,
    stage: f.stage,
    outcome: "merged",
    artifactHash: change.hash,
    branches,
    stats,
  });
  recordArtifact(
    m,
    { ...change, name: output },
    f.stage,
    changes.flatMap((c) => (c ? [c.hash] : [])),
  );
  classifyChange(m, change.hash);
  if (mergedGates(def).length > 0)
    return status(m, "verifying", { reason: "submitted", stage: f.stage });
  stageCompleted(m, f.stage, "succeeded");
  advance(m, def.id);
}

const RUN_ID = /^r_[A-Za-z0-9]{1,40}$/;

/**
 * A branch's partition's paths are held by someone else (P2-40b): the branch waits and the run is
 * `blocked` as `conflict`, naming the paths and, when a run holds them, that run. The fanout stays
 * the run's position, so its other branches go on. A timer offers the branch again when the
 * reservations in its way end; found in the way again, only the timer is set anew, and the block
 * and its deadline stay as they are.
 */
function onReservationConflict(m: M, cmd: Extract<RunCommand, { type: "reservation_conflict" }>) {
  const at = branchIn(m, cmd.stage);
  // Leased, waiting already, settled, or no longer the run's: nothing waits on this.
  if (at?.b.phase !== "ready") return;
  const { b, def } = at;
  const paths = (Array.isArray(cmd.paths) ? cmd.paths : [])
    .filter((p): p is string => typeof p === "string" && p !== "")
    .slice(0, 50);
  const own = def.partitions?.find((p) => p.id === b.partition)?.paths ?? [];
  const mine = paths.length > 0 ? paths : own.slice(0, 50);
  const other =
    typeof cmd.conflictsWith === "string" &&
    RUN_ID.test(cmd.conflictsWith) &&
    cmd.conflictsWith !== m.s.runId
      ? cmd.conflictsWith
      : undefined;
  const retryAt = Number.isFinite(cmd.retryAt) ? Math.max(cmd.retryAt, m.now + 1) : m.now + DAY;
  const known = b.conflict;
  const same =
    m.s.status === "blocked" &&
    m.s.reason === "conflict" &&
    known !== undefined &&
    known.conflictsWith === other &&
    known.paths.length === mine.length &&
    known.paths.every((p, i) => p === mine[i]);
  if (!same && mine.length > 0) {
    const holders = (Array.isArray(cmd.holders) ? cmd.holders : [])
      .filter((h): h is string => typeof h === "string" && h !== "")
      .slice(0, 3);
    const who = holders.length > 0 ? holders.join(", ") : "another holder";
    const shown = `${mine.slice(0, 3).join(", ")}${mine.length > 3 ? ` and ${mine.length - 3} more` : ""}`;
    block(
      m,
      "conflict",
      `${def.id}'s branch ${b.branch}${b.partition === undefined ? "" : ` (partition ${b.partition})`} reserves ${shown}, which ${who} holds until ${iso(retryAt)}. It is tried again then; retry tries it now.`.slice(
        0,
        500,
      ),
      { stage: cmd.stage, blocked: { paths: mine, ...(other ? { conflictsWith: other } : {}) } },
    );
  }
  setTimer(m, conflictTimerId(m.s.runId, b.branch, m.s.timerSeq + 1), "wait", retryAt, {
    stage: cmd.stage,
  });
}

/**
 * A person's retry of a run whose branch waits on someone else's paths (P2-40b): each waiting
 * branch is offered again now. The run stays `blocked` until one is granted its lease, which
 * takes its reservation first. False: the run waits on no path conflict.
 */
function retryPaths(m: M): boolean {
  const live = liveFanout(m);
  if (!live || m.s.status !== "blocked" || m.s.reason !== "conflict") return false;
  const waiting = live.f.branches.filter((b) => b.phase === "blocked" && b.conflict?.timer);
  if (waiting.length === 0)
    refuse("not_applicable", "The run's branches are already being offered to workers again.");
  for (const b of waiting)
    emit(m, "timer.canceled", { timerId: b.conflict?.timer, reason: "retry" });
  return true;
}

/** A cancel stops every branch still going; the fanout selects nothing. */
function cancelBranches(m: M) {
  const f = m.s.fanout;
  if (!f) return;
  for (const b of f.branches) {
    if (b.phase === "done") continue;
    const instance = branchStage(f, b);
    if (b.lease) releaseLease(m, b.lease, "canceled");
    if (b.started === b.attempt) stageCompleted(m, instance, "canceled");
    emit(m, "fanout.branch_completed", {
      runId: m.s.runId,
      stage: instance,
      branch: b.branch,
      outcome: "canceled",
    });
  }
}

/**
 * A note on the run's blackboard, from a branch's live lease. The writer names the revision it
 * read; a note written over a newer one is refused, so no sibling's note is lost unseen.
 */
function appendNote(m: M, cmd: Extract<RunCommand, { type: "blackboard_append" }>) {
  const at = branchIn(m, cmd.stage);
  // A branch that isn't running any more (its run ended, its fanout moved on) holds no lease.
  if (at === undefined)
    return refuse(
      LEASE_LAPSED,
      `The branch no longer holds the lease ${cmd.leaseId}, so its note isn't recorded.`,
    );
  if (at.def.share !== "blackboard")
    refuse("not_applicable", "Only a branch of a fanout that shares a blackboard writes to it.");
  const { b } = at;
  // Core admitted the note under the branch's lease row in this transaction (P2-R3d H3); the
  // branch must still hold that lease here, or nothing is recorded and no receipt is written.
  if (b.phase !== "leased" || b.lease?.leaseId !== cmd.leaseId)
    refuse(
      LEASE_LAPSED,
      `The branch no longer holds the lease ${cmd.leaseId}, so its note isn't recorded.`,
    );
  const text = typeof cmd.text === "string" ? cmd.text.trim() : "";
  if (text === "") refuse("reason_required", "A note needs text.");
  if (text.length > 2000) refuse("invalid_decision", "A note is at most 2000 characters.");
  const board = m.s.blackboard;
  if ((cmd.previousDigest ?? undefined) !== board?.digest)
    refuse("stale_binding", "The blackboard changed since you read it: read it again.");
  const noteId = noteIdOf((board?.notes.length ?? 0) + 1);
  emit(m, "blackboard.note_appended", {
    runId: m.s.runId,
    stage: cmd.stage,
    noteId,
    branch: b.branch,
    text,
    ...(board?.digest === undefined ? {} : { previousDigest: board.digest }),
    digest: noteDigest(board?.digest, noteId, b.branch, text),
  });
}

// ─── Timers ───────────────────────────────────────────────────────────────────────────────────

function timerFired(m: M, cmd: Extract<RunCommand, { type: "timer_fired" }>) {
  const t = m.s.timers[cmd.timerId];
  if (!t) return;
  // A connection check's timer: the check itself goes through the outbox (domain.ts), and its
  // result is decided on its own.
  if (parsePreflightTimer(cmd.timerId)) return;
  // A merge's timer: the merge goes through the outbox too (domain.ts, P2-37).
  if (parseIntegrateTimer(cmd.timerId)) return;
  // A path conflict's timer: its firing alone offers the branch again (the fold, P2-40b).
  if (parseConflictTimer(cmd.timerId)) return;
  // A spawn stage's timer: its children are created through the outbox (domain.ts, P2-40b).
  if (parseSpawnTimer(cmd.timerId)) return;
  // The end of the window that refused the run's admission: admitted again by the same rule.
  if (isAdmitTimer(cmd.timerId)) {
    const refused = admissionBlock(m);
    if (refused) readmit(m, refused);
    return;
  }
  const retry = /^(.*):retry:(?:checks:-?\d+:)?\d+$/.exec(cmd.timerId);
  if (retry) {
    const fx = m.s.effects[retry[1] as string];
    const current = m.s.current.kind === "effect" && m.s.current.key === fx?.key;
    if (
      fx &&
      fx.status === "failed" &&
      fx.retryable &&
      (current || fx.stage.id === "revert" || isReviewResponse(fx, m.s.runId))
    ) {
      const wait = current ? mergeChecksWait(m, fx) : undefined;
      if (wait && m.now >= mergeChecksDeadline(m, wait.startedAt))
        failCurrentEffect(m, fx, mergeChecksTimeout(fx.error));
      else requestAgain(m, fx);
    }
    return;
  }
  if (t.purpose === "verify_live_window") return windowClosed(m, t.timerId);
  // The search itself goes through the outbox (domain.ts); its result is decided on its own.
  if (t.purpose === "revert_watch") return;
  const phase = /:(queue|rollback):\d+$/.exec(cmd.timerId);
  if (phase?.[1] === "queue") return queueTimedOut(m, t.timerId);
  if (phase?.[1] === "rollback") return rollbackTimedOut(m, t.timerId);
  if (t.approvalId !== undefined) {
    const a = m.s.approvals[t.approvalId];
    if (a?.status !== "open") return;
    const eligible = a.quorum.flatMap((q) => q.eligible ?? []);
    const to = eligible.length > 0 ? eligible : [ownerOf(m)];
    if (t.purpose === "approval_reminder")
      emit(m, "approval.reminder_sent", { runId: m.s.runId, approvalId: a.approvalId, to });
    else if (t.purpose === "approval_escalation")
      emit(m, "approval.escalated", {
        runId: m.s.runId,
        approvalId: a.approvalId,
        to: escalationTargets(m, a) ?? to,
      });
    else if (t.purpose === "approval_expiry") {
      const policy = m.config.approvals[a.policy];
      const outcome = policy?.timeout?.on_expire === "reject" ? "rejected" : "expired";
      emit(m, "approval.expired", { runId: m.s.runId, approvalId: a.approvalId, outcome });
      for (const other of Object.values(m.s.timers))
        if (other.open && other.approvalId === a.approvalId)
          emit(m, "timer.canceled", { timerId: other.timerId, reason: "approval_closed" });
      stageCompleted(m, a.stage, "failed", undefined, {
        code: "approval_expired",
        message: `Approval ${a.policy} ran out of time.`,
      });
      status(m, outcome, {
        reason: "approval_expired",
        detail: `Approval ${a.policy} ran out of time.`,
        stage: a.stage,
      });
    }
    return;
  }
  // A wait's timer is canceled when the wait ends, so one that fires ends the run.
  if (WAITING.has(m.s.status))
    status(m, "expired", {
      reason: "wait_expired",
      detail: "Nobody acted before the wait's deadline.",
    });
}

/**
 * Who an escalation goes to: the pinned policy's `timeout.escalate_to`, resolved by the policy
 * implementation with the same exclusions, never the factory's own account. Undefined (the
 * current roster is reminded instead) when the policy names nobody, the implementation can't
 * resolve it, or it resolves to nobody who may decide. In team mode the exclusions compare
 * people (`samePerson`), and only someone who may decide approvals now is added.
 */
function escalationTargets(m: M, a: ApprovalRecord): Principal[] | undefined {
  const policy = m.config.approvals[a.policy];
  if (!policy?.timeout?.escalate_to || !m.approvals.escalation) return undefined;
  const change = currentChange(m.s);
  const stats = change ? changeStats(m.s, m.deps, change.hash) : undefined;
  const p = parties(m);
  const resolved = m.approvals.escalation({
    runId: m.s.runId,
    stage: a.stage,
    approvalId: a.approvalId,
    policyName: a.policy,
    policy,
    bindsTo: a.bindsTo,
    parties: p,
    resolverInputs: {
      owner: ownerOf(m),
      ...rolesOf(m),
      ...(stats && stats !== UNKNOWN_CHANGE ? { changedPaths: stats.paths } : {}),
    },
    now: m.now,
  });
  if (!resolved.ok) return undefined;
  const to = resolved.value.filter(
    (x) =>
      x.kind === "user" &&
      !a.excluded.some((e) => sameParty(m, e, x)) &&
      !sameParty(m, x, p.agent) &&
      !sameParty(m, x, p.lastPusher) &&
      (!m.directory || m.directory.can(x, "approvals.decide")),
  );
  return to.length > 0 ? to : undefined;
}

// ─── Actions ──────────────────────────────────────────────────────────────────────────────────

/**
 * Who may steer a run (answer, guide, retry, cancel). Solo mode: the requester, whoever started
 * the run, or the factory's owner. Team mode (ADR-0015): `runs.act_own` for exactly the requester
 * recorded on the run, never an alias of theirs, or `runs.act_any`.
 */
function isSteerer(m: M, actor: Principal) {
  if (m.directory)
    return (
      m.directory.can(actor, "runs.act_own", { requester: m.s.workItem.requester }) ||
      m.directory.can(actor, "runs.act_any")
    );
  return [m.s.workItem.requester, m.s.initiator, m.deps.identity.owner].some((p) =>
    samePrincipal(p, actor),
  );
}
function requireSteerer(m: M, actor: Principal) {
  if (!isSteerer(m, actor))
    refuse(
      "not_eligible",
      m.directory
        ? "Only the run's requester or a maintainer can do this."
        : "Only the requester, whoever started the run, or the factory's owner can do this.",
    );
}
/**
 * Waivers and resolutions: an override actor independent of the work. In team mode the override
 * actor is whoever may operate gates now (a maintainer or an admin), and independence compares
 * people by every alias they have had.
 */
function requireOverride(m: M, actor: Principal) {
  const p = parties(m);
  if ([p.requester, p.initiator, p.agent, p.lastPusher].some((x) => sameParty(m, x, actor)))
    refuse(
      "separation_of_duties",
      "Separation of duties: the requester, the initiator, the agent and the last pusher can't override a gate.",
    );
  if (m.directory) {
    if (!m.directory.can(actor, "gates.operate"))
      refuse("not_eligible", "You don't have override rights.");
    return;
  }
  const overriders = m.deps.identity.overrideActors ?? [m.deps.identity.owner];
  if (!overriders.some((x) => samePrincipal(x, actor)))
    refuse("not_eligible", "You don't have override rights.");
}

/** What each action needs (ADR-0015's table); any one of them is enough. */
function accessFor(
  action: RunActionRequest,
  review: boolean,
): { action: AccessAction; own?: boolean }[] {
  switch (action.kind) {
    case "decide":
      // The requester may still withdraw their own request: a rejection satisfies nothing.
      return action.decision === "reject"
        ? [{ action: "approvals.decide" }, { action: "runs.act_own", own: true }]
        : [{ action: "approvals.decide" }];
    case "guide":
      // Review guidance comes from a reviewer; any other guidance from whoever steers the run.
      if (review) return [{ action: "approvals.decide" }];
      return [{ action: "runs.act_own", own: true }, { action: "runs.act_any" }];
    case "answer":
    case "retry":
    case "cancel":
      return [{ action: "runs.act_own", own: true }, { action: "runs.act_any" }];
    case "rerun_gate":
    case "waive_gate":
    case "resolve_gate":
      return [{ action: "gates.operate" }];
    case "revert":
      return [{ action: "runs.revert" }];
  }
}

/**
 * Team mode (ADR-0015): the proof the edge authenticated must still name the actor, and the
 * actor's role must allow the action, both against the directory this command's transaction
 * read. A binding that moved or a role revoked since authentication grants nothing.
 */
function authorize(
  m: M,
  action: RunActionRequest,
  actor: Principal,
  proof: DirectoryAuthentication | undefined,
  review: boolean,
) {
  const directory = m.directory;
  if (!directory) return;
  const canActAs = directory.canActAs;
  if (proof === undefined || !canActAs)
    refuse("not_eligible", "This action carries no authenticated identity.");
  const run = { requester: m.s.workItem.requester };
  const allowed = accessFor(action, review).some((need) =>
    canActAs?.(proof as DirectoryAuthentication, actor, need.action, need.own ? run : undefined),
  );
  if (allowed) return;
  const now = directory.authenticatedPrincipal?.(proof as DirectoryAuthentication);
  refuse(
    "not_eligible",
    now !== undefined && !samePrincipal(now, actor)
      ? "The authenticated identity no longer names this actor."
      : "Your role doesn't allow this action on this run.",
  );
}

/**
 * A live guidance's id, from the key of the action that sent it, so a retried submission names the
 * same guidance. Without a key (a preview of the decision, which records nothing) it is made from
 * the run's position in its log.
 */
function guidanceIdOf(m: M) {
  return `g_${sha256Hex(`guidance:${m.s.runId}:${m.key ?? m.s.lastEventId}`).slice(0, 32)}`;
}

/**
 * Whether an attempt's lease is live in core's lease table as this transaction read it
 * (`LeaseRows`, P2-F77, M7): the row under the attempt's lease key is the lease the run's log
 * granted it (its holder, and the generation and epoch its id names) and hasn't run out by this
 * transaction's clock. A lease its worker renewed is live past the expiry its grant recorded; one
 * that ran out isn't, though no sweep has reclaimed the attempt yet. Without a reading, the
 * projection's word stands.
 */
function holdsLive(m: M, a: AgentAttempt): boolean {
  if (a.phase !== "leased" || !a.lease) return false;
  if (!m.leases) return true;
  const row = m.leases.get(leaseStreamOf(m.s.runId, a.stage));
  return (
    row !== undefined &&
    row.holder === a.lease.worker &&
    a.lease.leaseId.endsWith(`:g${row.generation}e${row.epoch}`) &&
    row.expires > m.now
  );
}

/**
 * Live guidance (ADR-0020 §5): `session.guidance_sent` for each agent attempt of the run that
 * holds a lease now: the run's attempt, or each leased branch of its fanout, which all get the
 * same words, so one branch is never steered apart from its siblings. `authorize` and
 * `requireSteerer` have checked who sends it, against the directory this transaction read. It
 * changes nothing else: the attempt's report, its gates and the approval of what it submits go
 * through the same checks as any other attempt's (ADR-0020 §7).
 *
 * "Holds a lease now" is read from core's lease table as this transaction read it, for each
 * attempt that would be told (`holdsLive`, P2-F77, M7): an attempt whose lease ran out, and that
 * no sweep has reclaimed yet, can't be told anything, so it is sent none; with no attempt left,
 * the action is `not_applicable` and records nothing.
 */
function guideLive(m: M, message: string, mode: string, actor: Principal) {
  if (actor.kind !== "user" || m.actor.kind !== "user")
    refuse("not_eligible", "Only a person can guide a running attempt.");
  if (mode !== "interrupt" && mode !== "next_turn")
    refuse("invalid_decision", "Live guidance is sent as interrupt or next_turn.");
  const text = typeof message === "string" ? message.trim() : "";
  if (text === "") refuse("reason_required", "Guidance needs a message.");
  if (text.length > LIVE_GUIDANCE_CHARS)
    refuse(
      "invalid_decision",
      `Live guidance is at most ${LIVE_GUIDANCE_CHARS.toLocaleString("en-US")} characters.`,
    );
  const running = agentAttempts(m.s).filter((a) => holdsLive(m, a));
  if (running.length === 0)
    refuse(
      "not_applicable",
      "Live guidance needs a running agent attempt, and none of this run's is running now.",
    );
  for (const a of running)
    if (pendingGuidance(m.s, a.lease?.leaseId ?? "").length >= LIVE_GUIDANCE_PENDING)
      refuse(
        "not_applicable",
        `The attempt already has ${LIVE_GUIDANCE_PENDING} guidance messages waiting; send more once it has taken them.`,
      );
  const id = guidanceIdOf(m);
  for (const a of running)
    emit(m, "session.guidance_sent", {
      runId: m.s.runId,
      stage: a.stage,
      guidanceId: a.stage.branch === undefined ? id : `${id}.${a.stage.branch}`,
      message: text,
      mode,
    });
}

const GUIDANCE_OUTCOMES: ReadonlySet<string> = new Set([
  "interrupted",
  "next_turn",
  "injected",
  "unsupported",
] satisfies GuidanceOutcome[]);

/**
 * The attempt `stage` names, only while it holds `leaseId` (ADR-0020). Core admitted the worker's
 * command under that lease's row in this transaction; an attempt that no longer holds it here (a
 * cancel, a reclaim, a newer lease) records nothing, and no receipt says it did (`LeaseLapsed`).
 */
function leased(m: M, stage: StageInstance, leaseId: string, what: string) {
  if (agentAttempt(m.s, stage)?.lease?.leaseId !== leaseId)
    refuse(
      LEASE_LAPSED,
      `The attempt no longer holds the lease ${leaseId}, so ${what} isn't recorded.`,
    );
}

/**
 * What the executor did with each guidance (ADR-0020 §5): `session.guidance_delivered`, once per
 * guidance still waiting under the lease. One already recorded, one sent under another lease and
 * one never sent are passed over, so a retry changes nothing.
 */
function onGuidanceDelivered(m: M, cmd: Extract<RunCommand, { type: "guidance_delivered" }>) {
  leased(m, cmd.stage, cmd.leaseId, "its guidance report");
  for (const d of Array.isArray(cmd.delivered) ? cmd.delivered : []) {
    if (!GUIDANCE_OUTCOMES.has(d?.outcome)) continue;
    const g = pendingGuidance(m.s, cmd.leaseId).find((x) => x.guidanceId === d.id);
    if (!g) continue;
    emit(m, "session.guidance_delivered", {
      runId: m.s.runId,
      stage: g.stage,
      guidanceId: g.guidanceId,
      outcome: d.outcome,
      leaseId: cmd.leaseId,
    });
  }
}

/**
 * A worker published its attempt's preview port (ADR-0020 §4): `preview.opened`, once per
 * `pv:<leaseId>:<port>`. One already open changes nothing.
 */
function onPreviewOpened(m: M, cmd: Extract<RunCommand, { type: "preview_opened" }>) {
  leased(m, cmd.stage, cmd.leaseId, "its preview");
  const previewId = previewIdOf(cmd.leaseId, cmd.port);
  const open = openPreviews(m.s, cmd.leaseId);
  if (open.some((p) => p.previewId === previewId)) return;
  // Its worker reported it failed already: an opening that arrives after that opens nothing.
  const failed = m.s.failedPreviews?.[cmd.leaseId] ?? [];
  if (failed.includes(previewId))
    refuse("not_applicable", "That preview was reported failed; it isn't opened again.");
  // Open or failed, a lease has only so many: what it may record is bounded.
  if (open.length + failed.length >= LEASE_PREVIEWS)
    refuse("not_applicable", `An attempt serves at most ${LEASE_PREVIEWS} previews.`);
  emit(m, "preview.opened", {
    runId: m.s.runId,
    stage: cmd.stage,
    leaseId: cmd.leaseId,
    previewId,
    port: cmd.port,
    url: cmd.url,
    node: cmd.node,
  });
}

/**
 * A preview stopped before its lease ended, or never opened (its app died, its port couldn't be
 * published): `preview.closed` with reason `failed`, once per preview of the lease. It is
 * recorded for one whose opening never landed too, so the timeline says why the run has no
 * preview, and that opening, should it arrive after all, opens nothing.
 */
function onPreviewClosed(m: M, cmd: Extract<RunCommand, { type: "preview_closed" }>) {
  leased(m, cmd.stage, cmd.leaseId, "its preview's close");
  const failed = m.s.failedPreviews?.[cmd.leaseId] ?? [];
  if (parsePreviewId(cmd.previewId)?.leaseId !== cmd.leaseId || failed.includes(cmd.previewId))
    return;
  // An open preview's failure is always recorded; one that never opened counts against the
  // lease's few, like an opening.
  const open = openPreviews(m.s, cmd.leaseId);
  if (
    !open.some((p) => p.previewId === cmd.previewId) &&
    open.length + failed.length >= LEASE_PREVIEWS
  )
    return;
  const detail = typeof cmd.detail === "string" ? cmd.detail.trim().slice(0, 500) : "";
  emit(m, "preview.closed", {
    runId: m.s.runId,
    stage: cmd.stage,
    previewId: cmd.previewId,
    reason: "failed",
    ...(detail === "" ? {} : { detail }),
  });
}

function startPassAgain(m: M, reason: string) {
  const pass = m.s.lastPassId === undefined ? undefined : m.s.passes[m.s.lastPassId];
  if (!pass) refuse("not_applicable", "There is no gate pass to run again.");
  status(m, "verifying", { reason, stage: (pass as PassRecord).stage });
}

function act(
  m: M,
  action: RunActionRequest,
  actor: Principal,
  channel?: ApprovalChannel,
  reviewApprovalId?: string,
  proof?: DirectoryAuthentication,
) {
  const s = m.s;
  authorize(m, action, actor, proof, channel === "github_review" && reviewApprovalId !== undefined);
  // A retried effect decides for itself what an ended run may still do (`retryEffect`).
  const effectRetry = action.kind === "retry" && action.effect !== undefined;
  if (TERMINAL.has(s.status) && action.kind !== "revert" && !effectRetry)
    refuse("not_applicable", `The run has ended (${s.status}).`);
  const collect = channel === "github_review" && reviewApprovalId !== undefined;
  if (collect && (s.current.kind !== "approval" || s.current.approvalId !== reviewApprovalId))
    refuse("stale_binding", "The pull request review no longer matches the open approval.");
  switch (action.kind) {
    case "decide":
      return decideApproval(
        m,
        action,
        actor,
        channel,
        collect && action.decision === "request_changes",
        proof,
      );
    case "answer": {
      requireSteerer(m, actor);
      const cur = s.current;
      if (cur.kind !== "question") refuse("not_applicable", "The run isn't waiting for an answer.");
      const q = cur as Extract<Current, { kind: "question" }>;
      if (q.questionId !== action.questionId)
        refuse("stale_binding", "That question is no longer the open one.");
      if (action.text.trim() === "") refuse("reason_required", "An answer needs text.");
      const asked = stageDef(m, q.stage.id);
      // A person's pick among a fanout's candidates (P2-37): checked before it is recorded.
      const pick = asked?.kind === "fanout" ? pickOf(m, asked, q, action.text) : undefined;
      emit(m, "run.input_received", {
        runId: s.runId,
        questionId: q.questionId,
        answer: action.text,
      });
      if (asked?.kind === "fanout" && pick) return keepPicked(m, asked, pick);
      const stage = asked;
      if (stage?.kind !== "agent") return;
      startAgent(m, stage, (m.s.attempts[stage.id] ?? 0) + 1);
      return;
    }
    case "guide": {
      if (collect && reviewApprovalId) {
        const a = s.approvals[reviewApprovalId];
        if (
          !a ||
          (a.status !== "open" && a.status !== "changes_requested") ||
          a.bindsTo.length !== 1 ||
          !a.bindsTo.every(
            (b) =>
              s.artifacts[b.name]?.type === "git/change" && s.artifacts[b.name]?.hash === b.hash,
          )
        )
          refuse("stale_binding", "The reviewed change is no longer current.");
        const approval = a as ApprovalRecord;
        if (
          actor.kind !== "user" ||
          !approval.quorum.some((q) =>
            q.eligible?.some((who) =>
              m.directory ? samePrincipal(who, actor) : sameAccount(who, actor),
            ),
          ) ||
          excludedReviewer(m, approval, actor)
        )
          refuse("not_eligible", "Only an eligible reviewer can send review guidance.");
        if (!action.message.trim()) refuse("reason_required", "Guidance needs a message.");
        emit(m, "run.status_changed", {
          runId: s.runId,
          from: s.status,
          to: "running",
          reason: "review_guidance",
          detail: action.message,
          stage: approval.stage,
        });
        return;
      }
      requireSteerer(m, actor);
      // Guidance for the attempt running now (ADR-0020 §5): recorded, and delivered on renewals.
      if (action.live !== undefined) return guideLive(m, action.message, action.live, actor);
      const cur = s.current;
      if (cur.kind !== "blocked" || cur.reason !== "gate_failed" || cur.stage === undefined)
        refuse("not_applicable", "Guidance applies to a run blocked on a failed gate.");
      if (action.message.trim() === "") refuse("reason_required", "Guidance needs a message.");
      const blockedStage = stageDef(m, (cur as { stage: StageInstance }).stage.id);
      const targetId =
        blockedStage?.kind === "agent"
          ? (blockedStage.on_gate_fail?.feedback_to ?? blockedStage.id)
          : undefined;
      const target = targetId === undefined ? undefined : stageDef(m, targetId);
      if (target?.kind !== "agent") refuse("not_applicable", "No agent stage takes guidance here.");
      const next = {
        id: (target as AgentStage).id,
        attempt: (m.s.attempts[(target as AgentStage).id] ?? 0) + 1,
      };
      status(m, "running", { reason: "guide", detail: action.message.slice(0, 2000), stage: next });
      retryAgent(m, target as AgentStage, "guidance");
      return;
    }
    case "retry": {
      requireSteerer(m, actor);
      // A run refused at admission (ADR-0019 §6): past one window by its owner, or by the rule.
      if (action.overBudget !== undefined)
        return overBudget(m, actor, proof, action.overBudget.reason);
      if (action.effect !== undefined) return retryEffect(m, action.effect);
      const refused = admissionBlock(m);
      if (refused) return readmit(m, refused);
      // A fanout whose branch waits on someone else's paths: offered again now (P2-40b).
      if (retryPaths(m)) return;
      // A spawned child waiting for what it depends on: looked at again now (P2-40b).
      if (waitsOnDependency(m)) {
        const waiting = unmetDependency(m);
        if (waiting)
          refuse("not_applicable", `${waiting.sentence} Cancel the run if it never will.`);
        return startRun(m);
      }
      // A person's retry reads a merge's unknown statistics again (P2-R3d M1).
      m.reread = true;
      const cur = s.current;
      if (cur.kind !== "blocked") refuse("not_applicable", "Retry applies to a blocked run.");
      const b = cur as Extract<Current, { kind: "blocked" }>;
      // A run blocked on an effect nobody could settle retries that effect, under its own key
      // (H4): entering the stage again would start a new attempt, and a new provider marker
      // (`open_pr:1` becoming `open_pr:2`) would miss a call that landed under the first.
      if (b.reason === OUTCOME_UNKNOWN) {
        if (b.effect === undefined)
          refuse(
            "not_applicable",
            "The run is blocked on an effect whose outcome is unknown, but the block doesn't name it; retry it by its key.",
          );
        return retryEffect(m, b.effect as string);
      }
      // After the merge: watch the live gates again (a new window), the merged change as it is.
      const live = b.stage === undefined ? undefined : stageDef(m, b.stage.id);
      if (live?.kind === "verify_live") {
        enter(m, live, (m.s.attempts[live.id] ?? 0) + 1);
        return;
      }
      if (b.reason === "gate_failed")
        refuse(
          "not_applicable",
          "Gate failures need guidance, a waiver or a rejection, not a retry.",
        );
      if (b.reason === "gate_error") return startPassAgain(m, "retry");
      const stage = b.stage === undefined ? undefined : stageDef(m, b.stage.id);
      if (!stage) refuse("not_applicable", "There is nothing to retry.");
      if (stage?.kind === "agent" && b.reason === "budget_exceeded") {
        const spent = budgetOf(m);
        // Money spent stays spent: a run over its cost budget needs a larger budget, not a retry.
        if (spent.exceeded === "cost")
          refuse("not_applicable", "The run is still over its cost budget.");
        // Time is different: a person retrying grants the agents a fresh allowance, recorded with
        // who granted it (the event's actor).
        if (spent.exceeded === "time") {
          const minutes = Math.round((spent.limitMs ?? 0) / 60_000);
          status(m, "running", {
            reason: "time_budget_renewed",
            detail: `${actor.id} granted the agents a fresh ${minutes}-minute time allowance.`,
            stage: { id: stage.id, attempt: (m.s.attempts[stage.id] ?? 0) + 1 },
          });
        }
        retryAgent(m, stage, "error");
        return;
      }
      enter(m, stage as Stage, (m.s.attempts[(stage as Stage).id] ?? 0) + 1);
      return;
    }
    case "rerun_gate": {
      // Team mode: `gates.operate`, which `authorize` checked; steering a run is another right.
      if (!m.directory) requireSteerer(m, actor);
      const cur = s.current;
      if (cur.kind !== "blocked" && cur.kind !== "inconclusive")
        refuse("not_applicable", "Gates are re-run on a blocked run or an inconclusive result.");
      const blockedAt = "stage" in cur && cur.stage ? stageDef(m, cur.stage.id) : undefined;
      if (blockedAt?.kind === "verify_live") {
        enter(m, blockedAt, (m.s.attempts[blockedAt.id] ?? 0) + 1);
        return;
      }
      const last = m.s.lastPassId === undefined ? undefined : m.s.passes[m.s.lastPassId];
      if (
        action.gate !== undefined &&
        last &&
        !(last.gates ?? gatesOf(m, last.stage)).includes(action.gate)
      )
        refuse("not_applicable", `${action.gate} isn't one of this pass's gates.`);
      return startPassAgain(m, "rerun_gate");
    }
    case "cancel": {
      requireSteerer(m, actor);
      if (s.status === "applying")
        refuse("not_applicable", "An effect is being applied; it can't be canceled.");
      // An outward write that started and whose outcome isn't recorded may have happened, or may
      // still: cancel after it, so a canceled run never writes to the forge afterwards.
      const writing = Object.values(s.effects).find(
        (fx) => fx.status === "started" && fx.stage.id !== "revert" && !isIssueStatus(fx, s.runId),
      );
      if (writing)
        refuse(
          "not_applicable",
          `${writing.effect} has started and its outcome isn't known yet; cancel once it finishes.`,
        );
      const cur = s.current;
      if (cur.kind === "agent") {
        if (cur.lease) releaseLease(m, cur.lease, "canceled");
        if (s.status !== "queued") stageCompleted(m, cur.stage, "canceled");
      }
      if (cur.kind === "fanout") cancelBranches(m);
      status(m, "canceled", {
        reason: "canceled",
        ...(action.reason?.trim() ? { detail: action.reason.trim().slice(0, 500) } : {}),
      });
      return;
    }
    case "waive_gate": {
      const cur = s.current;
      if (
        cur.kind !== "blocked" ||
        (cur.reason !== "gate_failed" && cur.reason !== "gate_error") ||
        cur.passId === undefined
      )
        refuse("not_applicable", "Waivers apply to a run blocked on a gate.");
      const pass = m.s.passes[(cur as { passId: string }).passId] as PassRecord;
      if (
        pass.artifactHash !== action.artifactHash ||
        currentChange(m.s)?.hash !== action.artifactHash
      )
        refuse("stale_binding", "That version is no longer the current one.");
      const enforcement = enforcementOf(m, pass, action.gate);
      if (enforcement !== "soft_mandatory")
        refuse(
          "not_applicable",
          `${action.gate} is ${enforcement}; only soft_mandatory gates can be waived.`,
        );
      const before =
        pass.results[action.gate]?.result ?? (pass.stoppedAt === action.gate ? "fail" : undefined);
      if (before !== "fail" && before !== "error" && before !== "inconclusive")
        refuse("not_applicable", `${action.gate} didn't fail on this version.`);
      if (action.reason.trim().length < 10)
        refuse("reason_required", "A waiver needs a written reason of at least 10 characters.");
      requireOverride(m, actor);
      emit(m, "gate.waived", {
        runId: s.runId,
        stage: pass.stage,
        gate: action.gate,
        artifactHash: action.artifactHash,
        enforcement: "soft_mandatory",
        previousResult: before,
        reason: action.reason.trim(),
      });
      return reconsider(m, m.s.passes[pass.passId] as PassRecord);
    }
    case "resolve_gate": {
      const cur = s.current;
      if (cur.kind !== "inconclusive")
        refuse("not_applicable", "The run isn't waiting on an inconclusive gate.");
      const pass = m.s.passes[(cur as { passId: string }).passId] as PassRecord | undefined;
      if (
        !pass ||
        pass.artifactHash !== action.artifactHash ||
        currentChange(m.s)?.hash !== action.artifactHash
      )
        refuse("stale_binding", "That version is no longer the current one.");
      const p = pass as PassRecord;
      // Only a gate that ran on this version and couldn't decide can be settled.
      if (p.results[action.gate]?.result !== "inconclusive")
        refuse("not_applicable", `${action.gate} wasn't inconclusive on this version.`);
      if (action.reason.trim().length < 10)
        refuse("reason_required", "A resolution needs a written reason of at least 10 characters.");
      requireOverride(m, actor);
      emit(m, "gate.inconclusive_resolved", {
        runId: s.runId,
        stage: p.stage,
        gate: action.gate,
        artifactHash: action.artifactHash,
        resolution: action.pass ? "pass" : "fail",
        reason: action.reason.trim(),
      });
      const after = m.s.passes[p.passId] as PassRecord;
      if (!action.pass) return passFailed(m, after, action.gate, `inconclusive:${action.gate}`);
      return reconsider(m, after);
    }
    case "revert": {
      // Team mode: `runs.revert` (approvers and up), which `authorize` checked.
      if (!m.directory) requireSteerer(m, actor);
      if (action.reason.trim().length < 10)
        refuse("reason_required", "A revert needs a reason of at least 10 characters.");
      if (!s.merged) refuse("not_applicable", "Nothing this run merged can be reverted.");
      if (s.effects[revertKeyOf(s.runId)])
        refuse("already_decided", "A revert was already requested.");
      if (m.deps.effectors.requiresApproval("github.revert") === undefined)
        refuse("not_applicable", "The github.revert effector isn't installed.");
      requestRevert(m, action.reason.trim());
      return;
    }
  }
}

const ENDED: CompiledWorkflow = {
  pin: { name: "ended", version: 1, digest: "" },
  source: { file: "" },
  definition: {
    apiVersion: "factory/v1beta1",
    kind: "WorkflowTemplate",
    metadata: { name: "ended", version: 1 },
    spec: { stages: [] },
  },
  gates: {},
  approvals: {},
  agents: {},
  profiles: {},
  runners: {},
  pools: {},
  routing: [],
  factoryDefaults: {},
  configDigest: "",
};

// ─── Entry point ──────────────────────────────────────────────────────────────────────────────

export function decideRun(
  body: RunCommand,
  view: RunView | null,
  stream: string,
  actor: Actor,
  now: number,
  deps: DomainDeps,
  /**
   * The directory the command's transaction read (`deps.directory.view`). Only a `team` view
   * changes anything; absent or `solo`, every check is Phase 1's.
   */
  directory?: DirectoryView,
  /**
   * Wave 4 (ADR-0019): what else the command's transaction read: the team policy (when the engine
   * has one) and the budget book.
   */
  extra: {
    teamPolicy?: TeamPolicyView;
    book?: BudgetBook;
    /** The key of the command being decided (P2-40b): a live guidance's id is made from it. */
    key?: string;
    /**
     * Core's lease rows as the command's transaction read them (P2-F77, M7), for the run's leased
     * attempts: `guide` with `live` goes only to an attempt whose lease is live there. Absent (a
     * preview, which records nothing): the projection's word is taken, as before.
     */
    leases?: LeaseRows;
  } = {},
): Decision {
  if (body.type === "intake")
    return {
      facts: [
        { type: "intake.event_received", typeVersion: 1, payload: body.payload as unknown as Json },
      ],
    };
  const digest = body.type === "submit" ? body.configDigest : view?.configDigest;
  // A run that ended only records effects (a revert and its retries): it needs no stage graph.
  const config =
    (digest === undefined ? undefined : deps.configs.get(digest)) ??
    (view !== null && TERMINAL.has(view.status) ? ENDED : undefined);
  if (!config) {
    // A worker's report or note is refused for now, never answered as decided (R3f M2).
    const worker =
      body.type === "agent_outcome" ||
      body.type === "blackboard_append" ||
      body.type === "guidance_delivered" ||
      body.type === "preview_opened" ||
      body.type === "preview_closed";
    return {
      refusal: {
        code: worker ? CONFIG_UNAVAILABLE : "not_applicable",
        message: "The run's configuration isn't loaded.",
      },
    };
  }
  const m: M = {
    s: view as RunView,
    now,
    iso: iso(now),
    stream,
    actor,
    config,
    deps,
    ...(directory?.mode === "team" ? { directory } : {}),
    approvals:
      directory?.mode === "team" && deps.directory?.approvals
        ? deps.directory.approvals(directory)
        : deps.approvals,
    ...(extra.teamPolicy ? { teamPolicy: extra.teamPolicy } : {}),
    ...(extra.book ? { book: extra.book } : {}),
    ...(extra.key === undefined ? {} : { key: extra.key }),
    ...(extra.leases === undefined ? {} : { leases: extra.leases }),
    facts: [],
  };
  try {
    switch (body.type) {
      case "submit": {
        if (view !== null) return { facts: [] };
        // The policy the config was compiled under must still be the coordinator's (ADR-0019 §3).
        if (m.teamPolicy !== undefined) {
          const live = m.teamPolicy.version > 0 ? m.teamPolicy.digest : undefined;
          const pinned = config.teamPolicy?.digest;
          if (live !== pinned)
            return {
              refusal: {
                code: STALE_POLICY,
                message: `The run was compiled under ${config.teamPolicy ? `team policy v${config.teamPolicy.version}` : "no team policy"}, and the coordinator's is now ${m.teamPolicy.version > 0 ? `v${m.teamPolicy.version}` : "none"}: compile again and resubmit.`,
              },
            };
        }
        const workItem: WorkItem = { ...body.workItem, createdAt: m.iso };
        m.facts.push({
          type: "work_item.created",
          typeVersion: 1,
          payload: { workItem } as unknown as Json,
        });
        m.s = foldRun(null, synthetic(m, "work_item.created", { workItem })) as RunView;
        emit(m, "run.created", {
          runId: body.runId,
          workItemId: body.workItem.id,
          template: body.template,
          configDigest: body.configDigest,
          ...(body.params && Object.keys(body.params).length > 0 ? { params: body.params } : {}),
          ...(Object.keys(limitsOf(config)).length > 0 ? { limits: limitsOf(config) } : {}),
          initiator: body.initiator,
          ...(config.teamPolicy === undefined ? {} : { teamPolicy: config.teamPolicy }),
          // A spawned child: the run that planned it, and the tier it starts no lower than.
          ...(body.spawn === undefined ? {} : { parentRunId: body.spawn.parentRunId }),
          ...(body.spawn?.riskFloor === undefined ? {} : { riskFloor: body.spawn.riskFloor }),
          // The groups owning the repository now: the same groups admission checks.
          ...groupsField(m),
        });
        // The parent's tier is the child's from the start: its guards and reviews read it.
        if (body.spawn?.riskFloor !== undefined)
          emit(m, "run.risk_classified", {
            runId: body.runId,
            tier: body.spawn.riskFloor,
            rule: "default",
          });
        if (admits(m) && !admitRun(m, holdFor(m, body.estimateUsd))) break;
        startRun(m);
        break;
      }
      case "lease_granted": {
        if (body.stage.branch !== undefined) {
          if (m.s) branchLeaseGranted(m, body);
          break;
        }
        const cur = m.s?.current;
        if (cur?.kind !== "agent" || !sameStage(cur.stage, body.stage) || TERMINAL.has(m.s.status))
          break;
        if (cur.phase === "leased") {
          const old = cur.lease;
          if (!old || old.leaseId !== body.replaces) break;
          expireLease(m, old);
        }
        const r = resolveAgent(m.s, m.config, m.deps, stageDef(m, body.stage.id) as AgentStage);
        const pool = cur.pool ?? r.pool;
        if (m.s.status === "queued") {
          const bundle = bundleOf(m.config, r.profile);
          status(m, "running", { reason: "stage_started", stage: body.stage });
          emit(m, "stage.started", {
            runId: m.s.runId,
            stage: body.stage,
            kind: "agent",
            ...(r.profile === undefined ? {} : { profile: r.profile }),
            ...(r.profileBy === undefined ? {} : { profileBy: r.profileBy }),
            ...(bundle === undefined ? {} : { bundleDigest: bundle }),
            harness: r.harness,
            ...(r.model === undefined ? {} : { model: r.model }),
            pool,
            runner: r.runner,
            ...(r.isolation === undefined ? {} : { isolation: r.isolation }),
          });
        }
        emit(m, "lease.granted", {
          leaseId: body.leaseId,
          runId: m.s.runId,
          stage: body.stage,
          worker: body.worker,
          pool,
          epoch: body.epoch,
          expiresAt: iso(body.expiresAt),
          heartbeatSeconds: body.heartbeatSeconds,
        });
        if (m.s.status === "stalled")
          status(m, "running", {
            reason: "lease_reclaimed",
            detail: `${body.worker} picked up ${body.stage.id} again.`,
            stage: body.stage,
          });
        break;
      }
      case "lease_expired": {
        if (body.stage.branch !== undefined) {
          const at = m.s ? branchIn(m, body.stage) : undefined;
          // A branch's worker is gone: the branch is offered again; the others go on.
          if (at?.b.lease?.leaseId === body.leaseId) expireLease(m, at.b.lease);
          break;
        }
        const cur = m.s?.current;
        if (
          cur?.kind !== "agent" ||
          !sameStage(cur.stage, body.stage) ||
          cur.lease?.leaseId !== body.leaseId ||
          TERMINAL.has(m.s.status)
        )
          break;
        expireLease(m, cur.lease);
        // The worker is gone: infrastructure, so the factory's owner owns the wait.
        wait(m, "stalled", ownerOf(m), {
          reason: "lease_expired",
          detail: `The worker running ${body.stage.id} (${cur.lease.worker}) stopped renewing its lease; the attempt runs again when a worker is free.`,
          stage: body.stage,
        });
        break;
      }
      case "lease_released": {
        if (body.stage.branch !== undefined) {
          const at = m.s ? branchIn(m, body.stage) : undefined;
          if (at?.b.lease?.leaseId === body.leaseId) releaseLease(m, at.b.lease, "handed_over");
          break;
        }
        const cur = m.s?.current;
        if (cur?.kind === "agent" && cur.lease?.leaseId === body.leaseId)
          releaseLease(m, cur.lease, "handed_over");
        break;
      }
      case "agent_outcome":
        // A branch's report is recorded only while its branch holds the lease, whatever the run
        // did meanwhile: one for a run that ended (a cancel) is refused, with nothing recorded and
        // no receipt (P2-R3d H3).
        if (body.stage.branch !== undefined) {
          if (!m.s)
            return {
              refusal: {
                code: LEASE_LAPSED,
                message: "There is no such run: nothing is recorded.",
              },
            };
          onBranchOutcome(m, body);
        } else if (m.s && !TERMINAL.has(m.s.status)) onOutcome(m, body);
        break;
      case "lease_conflict":
        // Recorded whatever the run's state: both results are kept and shown.
        if (m.s && body.leaseIds[0] !== body.leaseIds[1])
          emit(m, "lease.conflict_detected", {
            runId: m.s.runId,
            stage: body.stage,
            leaseIds: [...body.leaseIds],
          });
        break;
      case "gate_events": {
        if (!m.s?.passes[body.passId]) break;
        const allowed = new Set([
          "gate.pass_started",
          "gate.result_recorded",
          "gate.pass_completed",
        ]);
        if (
          !body.events.every(
            (e) =>
              allowed.has(e.type) &&
              (e.payload as { runId?: unknown; passId?: unknown }).runId === m.s.runId &&
              (e.payload as { passId?: unknown }).passId === body.passId,
          )
        )
          break;
        for (const e of body.events) emit(m, e.type, e.payload as Record<string, unknown>);
        break;
      }
      case "gate_pass_finished":
        if (m.s && !TERMINAL.has(m.s.status)) onPassFinished(m, body);
        break;
      case "open_approval":
        if (m.s && !TERMINAL.has(m.s.status)) openApproval(m, body);
        break;
      case "observed":
        if (m.s && !TERMINAL.has(m.s.status)) onObserved(m, body);
        break;
      case "live_result":
        if (m.s && !TERMINAL.has(m.s.status)) onLiveResult(m, body);
        break;
      case "revert_watch_result":
        if (m.s) onRevertWatch(m, body);
        break;
      case "finish_reviews": {
        const cur = m.s.current;
        if (cur.kind !== "approval" || cur.approvalId !== body.approvalId) break;
        const a = m.s.approvals[body.approvalId];
        if (a?.status === "changes_requested") closeApproval(m, a, "changes_requested");
        else if (a?.status === "open" && a.guidance?.length) {
          const target = stageDef(m, m.s.artifacts[a.bindsTo[0]?.name ?? ""]?.stage.id ?? "");
          if (target?.kind !== "agent") break;
          for (const t of Object.values(m.s.timers))
            if (t.open && t.approvalId === a.approvalId)
              emit(m, "timer.canceled", { timerId: t.timerId, reason: "review_guidance" });
          stageCompleted(m, a.stage, "canceled", undefined, {
            code: "review_guidance",
            message: "The agent is addressing the review remarks.",
          });
          retryAgent(m, target, "guidance");
        }
        break;
      }
      case "effect_started":
        if (m.s) effectStarted(m, body.key);
        break;
      case "effect_result":
        if (m.s) effectResult(m, body);
        break;
      case "timer_fired":
        if (m.s) timerFired(m, body);
        break;
      case "preflight_result":
        if (m.s) onPreflight(m, body);
        break;
      case "preflight_recheck":
        if (m.s) recheckConnections(m);
        break;
      case "blackboard_append":
        if (!m.s) return { refusal: { code: "not_applicable", message: "There is no such run." } };
        appendNote(m, body);
        break;
      case "integrate_result":
        if (m.s) onIntegrated(m, body);
        break;
      case "guidance_delivered":
        if (!m.s) return { refusal: { code: LEASE_LAPSED, message: "There is no such run." } };
        onGuidanceDelivered(m, body);
        break;
      case "preview_opened":
        if (!m.s) return { refusal: { code: LEASE_LAPSED, message: "There is no such run." } };
        onPreviewOpened(m, body);
        break;
      case "preview_closed":
        if (!m.s) return { refusal: { code: LEASE_LAPSED, message: "There is no such run." } };
        onPreviewClosed(m, body);
        break;
      case "reservation_conflict":
        if (m.s) onReservationConflict(m, body);
        break;
      case "spawn_result":
        if (m.s && !TERMINAL.has(m.s.status)) onSpawned(m, body);
        break;
      case "dependency_check":
        if (m.s && !TERMINAL.has(m.s.status) && waitsOnDependency(m)) startRun(m);
        break;
      case "action":
        if (!m.s) return { refusal: { code: "not_applicable", message: "There is no such run." } };
        act(m, body.action, body.actor, body.channel, body.reviewApprovalId, body.authenticatedBy);
        break;
    }
  } catch (error) {
    if (error instanceof Refused) return { refusal: error.refusal };
    throw error;
  }
  if (m.s && /^github\.issue(?:[._]|$)/.test(m.s.workItem.source.type)) {
    for (const fact of [...m.facts]) {
      const body = issueStatus(m.s, fact as unknown as FactoryEvent);
      if (!body) continue;
      const revision = (m.s.issueStatusRevision ?? 0) + 1;
      emit(m, "effect.requested", {
        runId: m.s.runId,
        stage: { id: "issue_status", attempt: revision },
        effect: "github.comment",
        kind: "outbox",
        idempotencyKey: `${m.s.runId}:issue-status:${revision}:github.comment`,
        params: { mode: "update_in_place", revision, body },
      });
    }
  }
  return { facts: m.facts };
}

export type RunTier = RiskTier;
export type { GateStage };
