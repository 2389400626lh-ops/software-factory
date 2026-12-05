/** The gate engine's public types: what a pass takes, what it needs, and what it returns. */
import type {
  Actor,
  GatePassCompletedPayload,
  GatePassStartedPayload,
  GateResultRecordedPayload,
  GateRow,
  GateSummary,
  Principal,
  StageInstance,
} from "@agentrail/contracts";
import type { GateCache } from "./cache.ts";
import type {
  BenchLease,
  Change,
  ChangeReader,
  DomainArtifactReader,
  Enforcement,
  EvidenceSink,
  GateEvaluator,
  GateKind,
  GateOutcome,
  GateTier,
  ResolvedGate,
  VerifierProvider,
} from "./contract.ts";

export type GatePassTrigger = GatePassStartedPayload["trigger"];
export type GatePassOutcome = GatePassCompletedPayload["outcome"];

/** A result the engine records. "waived" is never recorded here; a person waives. */
export type RecordedResult = GateOutcome["result"];

/**
 * A person's waiver of a soft_mandatory gate (the `gate.waived` event). It counts only for the
 * artifact hash it was made on, and only for a soft_mandatory gate.
 */
export type GateWaiver = {
  gate: string;
  artifactHash: string;
  by: Principal;
  /** The written reason. */
  reason: string;
  /** RFC 3339. */
  at: string;
};

/** A person's decision on an inconclusive result (the `gate.inconclusive_resolved` event). */
export type InconclusiveResolution = {
  gate: string;
  artifactHash: string;
  resolution: "pass" | "fail";
  reason: string;
};

export type GatePassInput = {
  /** Require new measurements for every gate in this pass. */
  fresh?: true;
  benchLease?: BenchLease;
  artifacts?: DomainArtifactReader;
  runId: string;
  stage: StageInstance;
  /** An id for this pass, minted by the caller. */
  passId: string;
  trigger: GatePassTrigger;
  change: Change;
  /** The gates to run. Names are unique. Order is kept inside a tier. */
  gates: ResolvedGate[];
  /** Waivers already recorded for this run. Ones for another artifact hash are ignored. */
  waivers?: GateWaiver[];
  /** Decisions already recorded on inconclusive results. Same rule for the hash. */
  resolutions?: InconclusiveResolution[];
};

export type Clock = {
  /** Milliseconds since the epoch. */
  now(): number;
  /**
   * Calls `callback` once after `ms` and returns a function that cancels it. Defaults to
   * `setTimeout`. Tests replace it to fire gate timeouts without waiting.
   */
  setTimer?(callback: () => void, ms: number): () => void;
};

/**
 * A gate event before the store stamps it. The caller appends it to the log, adding `id`,
 * `node`, `seq`, `hlc` and any causation or correlation id.
 */
type Draft<TType extends string, TPayload> = {
  type: TType;
  typeVersion: 1;
  /** `run:<runId>`. */
  stream: string;
  actor: Extract<Actor, { kind: "system" }>;
  occurredAt: string;
  payload: TPayload;
};

export type GatePassStartedDraft = Draft<"gate.pass_started", GatePassStartedPayload>;
export type GateResultRecordedDraft = Draft<"gate.result_recorded", GateResultRecordedPayload>;
export type GatePassCompletedDraft = Draft<"gate.pass_completed", GatePassCompletedPayload>;
export type GateEventDraft =
  | GatePassStartedDraft
  | GateResultRecordedDraft
  | GatePassCompletedDraft;

/** Caps the engine applies to what evaluators return. */
export type GateLimits = {
  /** Longest `detail` kept on a result, in characters. */
  detailChars: number;
  /** Most findings kept per gate. */
  findings: number;
};

export type GatePassDeps = {
  /** One evaluator per gate kind. Two evaluators for the same kind is a programming error. */
  evaluators: readonly GateEvaluator[];
  /** Makes the verifier sandbox. Without it, an execution-tier gate is an `error`. */
  verifier?: VerifierProvider;
  reader: ChangeReader;
  evidence: EvidenceSink;
  cache: GateCache;
  clock: Clock;
  /**
   * Receives each gate event, one at a time and in order. If it rejects, the pass stops and
   * returns `emit_failed`: a result that isn't in the log doesn't count.
   */
  emit: (event: GateEventDraft) => void | Promise<void>;
  /** Cancels the pass. Running gates are aborted and the verifier sandbox is disposed. */
  signal?: AbortSignal;
  /** How long an attempt may wait for its pass and per-gate workspaces to start. Default: 10 minutes. */
  verifierStartTimeoutMs?: number;
  limits?: Partial<GateLimits>;
};

/**
 * What a gate's result does to the pass, once its enforcement level and any decision by a
 * person are applied (§2.2 and the §5.5 "When a gate fails" table):
 *
 * - "passed": the gate passed, or a person resolved its inconclusive result as a pass.
 * - "blocks": a mandatory gate did not pass. The pass stops after this tier.
 * - "waived": a soft_mandatory gate did not pass, and a person waived it for this artifact.
 * - "advisory": an advisory gate did not pass. Shown; the run continues but can't be
 *   auto-approved.
 * - "recorded": a shadow gate did not pass. Recorded only.
 */
export type GateEffect = "passed" | "blocks" | "waived" | "advisory" | "recorded";

type GateIdentity = {
  gate: string;
  kind: GateKind;
  enforcement: Enforcement;
  tier: GateTier;
  /** `sha256:<hex>`. */
  definitionDigest: string;
};

export type GateRunDone = GateIdentity & {
  status: "done";
  /** The recorded result: the evaluator's, after the one retry of an `error`. */
  result: RecordedResult;
  /** `result`, or the person's answer when an inconclusive result has been resolved. */
  effectiveResult: RecordedResult;
  effect: GateEffect;
  /** Reused from an earlier identical pass. */
  cached: boolean;
  /** 1, or 2 when the first execution was an `error` and the gate was retried. Not set when cached. */
  execution?: 1 | 2;
  /** The gate ran out of time. A timeout is a `fail`. */
  timedOut: boolean;
  durationMs: number;
  /** What the evaluator returned, checked and capped by the engine. */
  outcome: GateOutcome;
  waiver?: GateWaiver;
  resolution?: InconclusiveResolution;
};

export type NotRunReason = {
  /**
   * - "mandatory_gate_did_not_pass": an earlier tier had a mandatory gate that did not pass.
   * - "judge_needs_mandatory_gates": the same, for a judge-tier gate. The judge runs only once
   *   every mandatory gate has passed, so failing work doesn't pay for a review.
   */
  code: "mandatory_gate_did_not_pass" | "judge_needs_mandatory_gates";
  /** The gate the pass stopped at. */
  stoppedAt: string;
  message: string;
};

export type GateNotRun = GateIdentity & { status: "not_run"; reason: NotRunReason };

export type GateRunResult = GateRunDone | GateNotRun;

export type AutoApproval = {
  /** True when nothing in this pass sends the decision to a person. */
  allowed: boolean;
  /** Why not, one entry per gate. Empty when allowed. */
  blockedBy: Array<{ gate: string; reason: string }>;
};

export type GatePassSummary = {
  runId: string;
  stage: StageInstance;
  passId: string;
  trigger: GatePassTrigger;
  /** `sha256:<hex>`. */
  artifactHash: string;
  baseSha: string;
  /**
   * - "satisfied": every mandatory gate passed or was waived.
   * - "failed": a mandatory gate failed (or timed out). The artifact is wrong.
   * - "error": no mandatory gate failed, but one kept erroring. The gate is broken, and the
   *   run blocks as `gate_error`.
   * - "inconclusive": neither, but a mandatory gate needs a person's decision.
   */
  outcome: GatePassOutcome;
  /** The gate that decided a non-satisfied outcome. */
  stoppedAt?: string;
  /** Every mandatory gate that did not pass and was not waived, cheapest tier first. */
  blocking: string[];
  /** One entry per gate, cheapest tier first, then in the order given. */
  results: GateRunResult[];
  autoApproval: AutoApproval;
  /** The evidence card's rows, in the same order as `results`. */
  rows: GateRow[];
  /** Counts for the evidence card. Shadow gates are left out of every count. */
  gateSummary: GateSummary;
  /** Identity of the failure, for "same failure twice in a row". Not set when satisfied. */
  fingerprint?: string;
  /** Money the gates spent in this pass. Cached results cost nothing. */
  costUsd: number;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  /** Things that didn't change the outcome but someone should know about. */
  warnings: string[];
};

export type GatePassError =
  /** `deps.signal` was aborted. No `gate.pass_completed` was emitted. */
  | { kind: "aborted"; message: string }
  /** `deps.emit` rejected. The results so far may be missing from the log. */
  | { kind: "emit_failed"; message: string; cause: unknown };

export type GatePassResult =
  | { ok: true; summary: GatePassSummary }
  | { ok: false; error: GatePassError };
