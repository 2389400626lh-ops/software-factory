/**
 * The run projection: one row per run stream, folded from the run's catalog events and nothing
 * else, so `replay` rebuilds it exactly. The run domain decides against it, and decides *through*
 * it: each fact a decision emits is folded into a working copy before the next one is chosen
 * (decide.ts), so a decision and its replay can't disagree.
 *
 * The fold needs no workflow configuration. What it can't know (stage order, `when`, gate specs)
 * the decider reads from the run's pinned `RunConfig`.
 */
import type {
  ApprovalAutoApprovedPayload,
  ApprovalDecidedPayload,
  ApprovalRequestedPayload,
  ArtifactManifest,
  Binding,
  Decision,
  EffectRequestedPayload,
  EventEnvelope,
  FactoryEvent,
  GitPointer,
  Limits,
  Principal,
  RiskTier,
  RunStatus,
  StageInstance,
  StageKind,
  TimerPurpose,
  Usage,
  WorkItem,
} from "@agentrail/contracts";
import { CHECKING_CONNECTIONS, parsePreflightTimer } from "./preflight.ts";

export const TERMINAL: ReadonlySet<RunStatus> = new Set([
  "succeeded",
  "no_op",
  "rejected",
  "failed",
  "expired",
  "canceled",
  "rolled_back",
]);

/**
 * The artifact type that held a harness session to resume (`ResumeBundle` JSON, by hash), before
 * `stage.completed` and `run.input_requested` carried it as `resume`. Still read, for old logs.
 */
export const RESUME_TYPE = "harness/resume";

/** The artifact type of an agent attempt's transcript (harness events as JSON lines). */
export const TRANSCRIPT_TYPE = "harness/transcript";

/** A line comment on the artifact an approval binds to (plan review). */
export type LineComment = { text: string; line?: number; quote?: string };

/** What an agent is shown for a decision: the comment, then each line comment. */
export function feedbackText(
  comment: string | undefined,
  comments: readonly LineComment[] = [],
  channel?: ApprovalDecidedPayload["channel"],
) {
  const lines = comments.map((c) => {
    if (channel === "github_review" && c.quote?.startsWith("File: "))
      return `${c.quote.slice(6)}${c.line === undefined ? "" : `:${c.line}`} — ${c.text}`;
    const at = c.line === undefined ? "" : `Line ${c.line}`;
    const quote = c.quote === undefined ? "" : ` ("${c.quote}")`;
    return at === "" && quote === "" ? c.text : `${at}${quote}: ${c.text}`.trimStart();
  });
  return [comment?.trim(), ...lines].filter((x): x is string => !!x).join("\n");
}

/** A review response is a conditional output of the agent that produced the reviewed change. */
export const REVIEW_RESPONSE = { name: "review_response", type: "text/review_response" } as const;
export const REVIEW_RESPONSE_BYTES = 48 * 1024;

export type Feedback = {
  cause: "gate_failed" | "changes_requested" | "guidance";
  text?: string;
  hash?: string;
};

export type ArtifactRecord = {
  name: string;
  type: string;
  hash: string;
  mediaType?: string;
  sizeBytes: number;
  stage: StageInstance;
  git?: GitPointer;
  supersedes?: string;
  recordedAt: string;
};

export type GateRecord = {
  result: "pass" | "fail" | "inconclusive" | "error" | "waived";
  enforcement: string;
  kind: string;
  fingerprint?: string;
  previous?: "fail" | "error" | "inconclusive";
};

export type PassRecord = {
  passId: string;
  stage: StageInstance;
  artifactHash: string;
  /** Why the domain started it: `submitted`, `rerun_gate`, `waived`, `retry`. */
  trigger: string;
  /** Gates the verifier said it would run (gate.pass_started), when it recorded through us. */
  gates?: string[];
  results: Record<string, GateRecord>;
  outcome?: "satisfied" | "failed" | "error" | "inconclusive";
  stoppedAt?: string;
};

export type ApprovalRecord = {
  approvalId: string;
  stage: StageInstance;
  policy: string;
  bindsTo: Binding[];
  quorum: ApprovalRequestedPayload["quorum"];
  excluded: Principal[];
  expiresAt?: string;
  status: "open" | "satisfied" | "changes_requested" | "rejected" | "expired" | "invalidated";
  decisions: {
    actor: Principal;
    decision: Decision;
    channel: ApprovalDecidedPayload["channel"];
    group?: string;
    comment?: string;
    comments?: LineComment[];
    at: string;
  }[];
  guidance?: string[];
  auto?: boolean;
};

export type EffectRecord = {
  key: string;
  stage: StageInstance;
  effect: string;
  kind: "effector" | "outbox";
  approvalId?: string;
  artifactHash?: string;
  params?: Record<string, unknown>;
  status: "requested" | "started" | "succeeded" | "failed";
  /** How many times it was requested (the first request and each retry). */
  tries: number;
  /**
   * How many times its current request was started: a delivery redelivered after the process
   * delivering it died counts twice, and the first may have landed (ADR-0018).
   */
  starts?: number;
  /**
   * `tries` when its outcome was last found unknown (`outcome_unknown`, ADR-0018), so the tries
   * after a person's retry count from there.
   */
  unknownAfter?: number;
  result?: Record<string, unknown>;
  externalUrl?: string;
  error?: { code: string; message: string };
  retryable?: boolean;
};

export function isReviewResponse(fx: EffectRecord, runId: string) {
  return (
    fx.kind === "outbox" &&
    fx.effect === "github.comment" &&
    fx.key === `${runId}:review-response-${fx.stage.id}:${fx.stage.attempt}:github.comment`
  );
}

export function isIssueStatus(fx: EffectRecord, runId: string) {
  return (
    fx.kind === "outbox" &&
    fx.effect === "github.comment" &&
    fx.key === `${runId}:issue-status:${fx.stage.attempt}:github.comment`
  );
}

export type TimerRecord = {
  timerId: string;
  purpose: TimerPurpose;
  fireAt: string;
  approvalId?: string;
  stage?: StageInstance;
  open: boolean;
};

export type LeaseRecord = {
  leaseId: string;
  epoch: number;
  worker: string;
  expiresAt: string;
};

/** The requester's answer to an agent's question, with the question it answers. */
export type Answer = { questionId: string; text: string; question?: string };

export type Current =
  | {
      kind: "agent";
      stage: StageInstance;
      phase: "ready" | "leased";
      pool?: string;
      lease?: LeaseRecord;
      feedback?: Feedback;
      answer?: Answer;
      /** The resume bundle to continue from, by blob hash. */
      resume?: string;
    }
  /**
   * The attempt waits for its connection check (preflight.ts): nothing is offered to a worker
   * until the check finds every connection the stage needs.
   */
  | { kind: "preflight"; stage: StageInstance }
  | { kind: "gates"; stage: StageInstance; passId: string }
  | { kind: "approval"; stage: StageInstance; approvalId?: string }
  | {
      kind: "effect";
      stage: StageInstance;
      key?: string;
      /** The merge joined the merge queue: the run waits for the queue to merge it. */
      queued?: { since: string; number?: number };
    }
  /** `verify_live` is watching its gates on the commit that landed (`verifying_live`). */
  | { kind: "live"; stage: StageInstance; passId: string }
  /** A live gate failed: the revert pull request is open for review (`rolling_back`). */
  | { kind: "rollback"; stage: StageInstance }
  | {
      kind: "question";
      stage: StageInstance;
      questionId: string;
      question: string;
      options?: string[];
      askedAt: string;
    }
  | { kind: "inconclusive"; stage: StageInstance; passId: string }
  | {
      kind: "blocked";
      stage?: StageInstance;
      reason: string;
      gate?: string;
      passId?: string;
      /** For `outcome_unknown`: the idempotency key of the effect nobody could settle. */
      effect?: string;
      /** For `needs_connection`: the MCP server whose connection is missing. */
      connection?: string;
    }
  | { kind: "none" };

export type RunView = {
  runId: string;
  lastEventId: string;
  issueStatusRevision?: number;
  workItem: WorkItem;
  template: { name: string; version: number; digest: string };
  configDigest: string;
  params: Record<string, unknown>;
  initiator: Principal;
  createdAt: string;
  /** The run's budgets as `run.created` recorded them. Absent in logs from before Wave 8. */
  limits?: Limits;
  status: RunStatus;
  reason?: string;
  /** The timer that ends the current wait, if any. */
  waitTimer?: string;
  risk?: { tier: RiskTier; rule: number | "default" | "triage" };
  workClass?: string;
  current: Current;
  /** The last stage the normal flow started (not a detour stage). */
  cursor?: string;
  /** Stages skipped because their `when` was false, and not run since. */
  skipped: string[];
  /** Stages started out of `skipped` after the risk tier rose: the current detour. */
  detour: string[];
  /** The last attempt started, per stage id. */
  attempts: Record<string, number>;
  /** Kinds of the stages seen, by id. */
  kinds: Record<string, StageKind>;
  /** The current version of each named artifact. */
  artifacts: Record<string, ArtifactRecord>;
  /** Every version, oldest first. */
  versions: ArtifactRecord[];
  /** The latest resume bundle per stage id, by blob hash. */
  sessions: Record<string, string>;
  /** Inputs waiting for a stage's next attempt. */
  /** Review remarks still owed a response, including across questions or interrupted attempts. */
  reviewFeedback?: Record<string, Feedback>;
  pending: Record<string, { feedback?: Feedback; answer?: Answer }>;
  lastComment?: string;
  lastGuidance?: string;
  passes: Record<string, PassRecord>;
  passCount: Record<string, number>;
  lastPassId?: string;
  gateRetries: Record<string, { used: number; last?: string }>;
  errorRetries: Record<string, number>;
  approvals: Record<string, ApprovalRecord>;
  effects: Record<string, EffectRecord>;
  timers: Record<string, TimerRecord>;
  timerSeq: number;
  usage: Usage[];
  /**
   * The fresh time allowance a person granted (`retry` on a run blocked for time): the time
   * budget counts the usage recorded from `usage[from]` on.
   */
  timeAllowance?: { from: number; at: string };
  /** The change landed on its base branch: by the merge effector, or by the merge queue. */
  merged?: MergedChange;
  /**
   * The latest connection check asked for (preflight.ts): the attempt it is for, the timer that
   * asks for it, how many this attempt has had, and how long that timer waited (the next retry's
   * backoff doubles it).
   */
  preflight?: { stage: StageInstance; timer: string; checks: number; delayMs: number };
  /** The landed change was reverted (`change.reverted`). */
  reverted?: { at: string; sha?: string; detectedBy: string };
  /** The revert watch: the end of its window, and how many searches it has scheduled. */
  revertWatch?: { until: string; tries: number };
};

export type MergedChange = {
  /** The commit on the base branch. */
  sha: string;
  /** The change's head commit it merged. */
  headSha: string;
  at: string;
  /** The `git/change` version the merge applied, when known. */
  changeHash?: string;
  /** The pull request. */
  number?: number;
  url?: string;
};

/** The idempotency key of a run's revert: a person's `revert` and a rollback share it. */
export const revertKeyOf = (runId: string) => `${runId}:revert:1:github.revert`;
/** The timer that closes a `verify_live` pass's window. */
export const windowTimerOf = (passId: string) => `${passId}:window`;

export const stageKey = (s: StageInstance) => `${s.id}#${s.attempt}`;
const same = (a: StageInstance | undefined, b: StageInstance | undefined) =>
  a !== undefined && b !== undefined && a.id === b.id && a.attempt === b.attempt;

export function passIdFor(runId: string, stage: StageInstance, n: number): string {
  return `${runId}:${stage.id}:${stage.attempt}:pass${n}`;
}

function actorPrincipal(e: EventEnvelope): Principal {
  const a = e.actor;
  if (a.kind === "user") return { kind: "user", id: a.id };
  if (a.kind === "agent") return { kind: "bot", id: a.harness };
  if (a.kind === "effector") return { kind: "system", id: a.name };
  return { kind: "system", id: a.component };
}

const without = <T>(list: T[], item: T) => list.filter((x) => x !== item);

/** Folds one run event. Events on other streams, and unknown ones, leave the row as it is. */
export function reduceRun(view: RunView | null, envelope: EventEnvelope): RunView | null {
  if (!envelope.stream.startsWith("run:")) return view;
  const e = envelope as FactoryEvent;
  if (e.type === "run.created") {
    if (view) return view;
    return null;
  }
  if (e.type === "work_item.created" && view === null) {
    // The work item comes first in the run's stream; the run row starts at run.created.
    return {
      runId: envelope.stream.slice(4),
      lastEventId: e.id,
      workItem: e.payload.workItem,
      template: { name: "", version: 1, digest: "" },
      configDigest: "",
      params: {},
      initiator: e.payload.workItem.requester,
      createdAt: e.occurredAt,
      status: "queued",
      current: { kind: "none" },
      skipped: [],
      detour: [],
      attempts: {},
      kinds: {},
      artifacts: {},
      versions: [],
      sessions: {},
      pending: {},
      passes: {},
      passCount: {},
      gateRetries: {},
      errorRetries: {},
      approvals: {},
      effects: {},
      timers: {},
      timerSeq: 0,
      usage: [],
    };
  }
  if (view === null) return null;
  const s: RunView = structuredClone(view);
  s.lastEventId = e.id;
  switch (e.type) {
    case "run.status_changed": {
      const p = e.payload;
      s.status = p.to;
      if (p.reason === undefined) delete s.reason;
      else s.reason = p.reason;
      if (p.reason === "review_guidance" && p.detail && s.current.kind === "approval") {
        const a = s.approvals[s.current.approvalId ?? ""];
        if (a) a.guidance = [...(a.guidance ?? []), p.detail];
      }
      if (p.reason === "guide" && p.detail !== undefined) s.lastGuidance = p.detail;
      if (p.reason === "time_budget_renewed")
        s.timeAllowance = { from: s.usage.length, at: e.occurredAt };
      if (p.to === "queued" && p.reason === "waiting_for_agent_slot" && p.stage) {
        s.current = { kind: "agent", stage: p.stage, phase: "ready" };
      } else if (p.to === "queued" && p.reason === CHECKING_CONNECTIONS && p.stage) {
        s.current = { kind: "preflight", stage: p.stage };
      } else if (p.to === "verifying" && p.stage) {
        const key = stageKey(p.stage);
        const n = (s.passCount[key] ?? 0) + 1;
        s.passCount[key] = n;
        const passId = passIdFor(s.runId, p.stage, n);
        // The change the stage produced, or, for a `gate` stage, the run's current one.
        const change =
          Object.values(s.artifacts).find(
            (a) => a.type === "git/change" && a.stage.id === p.stage?.id,
          ) ?? currentChange(s);
        s.passes[passId] = {
          passId,
          stage: p.stage,
          artifactHash: change?.hash ?? "",
          trigger: p.reason ?? "submitted",
          results: {},
        };
        s.lastPassId = passId;
        s.current = { kind: "gates", stage: p.stage, passId };
      } else if (p.to === "blocked") {
        s.current = {
          kind: "blocked",
          reason: p.reason ?? "gate_failed",
          ...(p.stage === undefined ? {} : { stage: p.stage }),
          ...(p.blocked?.gate === undefined ? {} : { gate: p.blocked.gate }),
          ...(s.lastPassId === undefined ? {} : { passId: s.lastPassId }),
          ...(p.blocked?.effect === undefined ? {} : { effect: p.blocked.effect }),
          ...(p.blocked?.connection === undefined ? {} : { connection: p.blocked.connection }),
        };
      } else if (p.to === "running" && p.reason === "effect_retried" && p.stage) {
        // A person retried the effect the run was blocked on: its stage is current again.
        s.current = { kind: "effect", stage: p.stage };
      } else if (p.to === "verifying_live" && p.stage) {
        // A live pass over the change that landed, opened with the stage (verify_live).
        const key = stageKey(p.stage);
        const n = (s.passCount[key] ?? 0) + 1;
        s.passCount[key] = n;
        const passId = passIdFor(s.runId, p.stage, n);
        s.passes[passId] = {
          passId,
          stage: p.stage,
          artifactHash: s.merged?.changeHash ?? currentChange(s)?.hash ?? "",
          trigger: p.reason ?? "stage_started",
          results: {},
        };
        s.lastPassId = passId;
        s.current = { kind: "live", stage: p.stage, passId };
      } else if (p.to === "rolling_back" && p.stage) {
        s.current = { kind: "rollback", stage: p.stage };
      } else if (p.to === "awaiting_input" && p.reason === "gate_inconclusive" && p.stage) {
        s.current = { kind: "inconclusive", stage: p.stage, passId: s.lastPassId ?? "" };
      } else if (TERMINAL.has(p.to)) {
        s.current = { kind: "none" };
      }
      break;
    }
    case "run.risk_classified":
      s.risk = { tier: e.payload.tier, rule: e.payload.rule };
      break;
    case "change.resolved": {
      const p = e.payload;
      if (p.resolution === "merged" && p.mergeSha !== undefined)
        s.merged = {
          sha: p.mergeSha,
          headSha: p.headSha,
          at: e.occurredAt,
          ...(p.artifactHash === undefined ? {} : { changeHash: p.artifactHash }),
          ...(p.url === undefined ? {} : { url: p.url }),
        };
      break;
    }
    case "change.reverted":
      s.reverted ??= {
        at: e.occurredAt,
        detectedBy: e.payload.detectedBy,
        ...(e.payload.revertSha === undefined ? {} : { sha: e.payload.revertSha }),
      };
      break;
    case "work_item.classified":
      if (e.payload.class !== undefined) s.workClass = e.payload.class;
      if (e.payload.class !== undefined) s.workItem.class = e.payload.class;
      if (e.payload.riskTier !== undefined) s.workItem.riskTier = e.payload.riskTier;
      break;
    case "stage.started": {
      const p = e.payload;
      s.attempts[p.stage.id] = p.stage.attempt;
      s.kinds[p.stage.id] = p.kind;
      if (s.skipped.includes(p.stage.id)) {
        s.skipped = without(s.skipped, p.stage.id);
        s.detour = [...s.detour, p.stage.id];
      } else if (!s.detour.includes(p.stage.id)) {
        s.cursor = p.stage.id;
        s.detour = [];
      }
      if (p.kind === "agent") {
        const pending = s.pending[p.stage.id] ?? {};
        delete s.pending[p.stage.id];
        const resume = s.sessions[p.stage.id];
        s.current = {
          kind: "agent",
          stage: p.stage,
          phase: "ready",
          ...(p.pool ? { pool: p.pool } : {}),
          ...(pending.feedback ? { feedback: pending.feedback } : {}),
          ...(pending.answer ? { answer: pending.answer } : {}),
          ...(resume === undefined ? {} : { resume }),
        };
      } else if (p.kind === "approval") s.current = { kind: "approval", stage: p.stage };
      else if (p.kind === "effect") s.current = { kind: "effect", stage: p.stage };
      break;
    }
    case "stage.skipped":
      if (!s.skipped.includes(e.payload.stage.id)) s.skipped.push(e.payload.stage.id);
      if (e.payload.kind) s.kinds[e.payload.stage.id] = e.payload.kind;
      if (!s.detour.includes(e.payload.stage.id)) s.cursor = e.payload.stage.id;
      break;
    case "stage.completed":
      if (e.payload.usage) s.usage.push(e.payload.usage);
      if (e.payload.resume !== undefined) s.sessions[e.payload.stage.id] = e.payload.resume;
      break;
    case "stage.retry_scheduled": {
      const p = e.payload;
      const id = p.stage.id;
      if (p.cause === "gate_failed") {
        s.gateRetries[id] = {
          used: p.retriesUsed,
          ...(p.fingerprint === undefined ? {} : { last: p.fingerprint }),
        };
        s.pending[id] = {
          feedback: {
            cause: "gate_failed",
            ...(p.feedback === undefined ? {} : { hash: p.feedback }),
          },
        };
      } else if (p.cause === "changes_requested") {
        const retries = s.gateRetries[id];
        if (retries) delete retries.last;
        s.pending[id] = {
          feedback: {
            cause: "changes_requested",
            ...(s.lastComment === undefined ? {} : { text: s.lastComment }),
          },
        };
      } else if (p.cause === "guidance") {
        const retries = s.gateRetries[id];
        if (retries) delete retries.last;
        s.pending[id] = {
          feedback: {
            cause: "guidance",
            ...(s.lastGuidance === undefined ? {} : { text: s.lastGuidance }),
          },
        };
      } else {
        s.errorRetries[id] = (s.errorRetries[id] ?? 0) + 1;
      }
      if (
        (p.cause === "changes_requested" || p.cause === "guidance") &&
        s.current.kind === "approval"
      ) {
        const approval = s.approvals[s.current.approvalId ?? ""];
        if (approval?.bindsTo.some((b) => s.artifacts[b.name]?.type === "git/change")) {
          const remarks = [
            ...(approval.guidance ?? []),
            ...approval.decisions
              .filter((d) => d.decision === "request_changes")
              .map((d) => feedbackText(d.comment, d.comments, d.channel)),
          ].join("\n");
          if (remarks) {
            const feedback = { cause: p.cause, text: remarks };
            s.pending[id] = { feedback };
            s.reviewFeedback ??= {};
            s.reviewFeedback[id] = feedback;
          }
        }
      }
      break;
    }
    case "stage.submitted":
      if (s.reviewFeedback) delete s.reviewFeedback[e.payload.stage.id];
      break;
    case "artifact.recorded": {
      const m: ArtifactManifest = e.payload.manifest;
      const record: ArtifactRecord = {
        name: m.name,
        type: m.type,
        hash: m.hash,
        sizeBytes: m.sizeBytes,
        stage: m.producedBy.stage,
        recordedAt: m.createdAt,
        ...(m.mediaType === undefined ? {} : { mediaType: m.mediaType }),
        ...(m.git === undefined ? {} : { git: m.git }),
        ...(m.supersedes === undefined ? {} : { supersedes: m.supersedes }),
      };
      // Old logs recorded the resume bundle as an artifact; transcripts are evidence. Neither is
      // one of the run's named artifacts.
      if (m.type === RESUME_TYPE) s.sessions[m.producedBy.stage.id] = m.hash;
      else if (m.type !== TRANSCRIPT_TYPE) {
        s.artifacts[m.name] = record;
        s.versions.push(record);
      }
      break;
    }
    case "lease.granted":
      if (s.current.kind === "agent" && same(s.current.stage, e.payload.stage)) {
        s.current.phase = "leased";
        s.current.lease = {
          leaseId: e.payload.leaseId,
          epoch: e.payload.epoch,
          worker: e.payload.worker,
          expiresAt: e.payload.expiresAt,
        };
      }
      break;
    case "lease.released":
    case "lease.expired":
      if (s.current.kind === "agent" && s.current.lease?.leaseId === e.payload.leaseId) {
        delete s.current.lease;
        s.current.phase = "ready";
      }
      break;
    case "run.input_requested":
      if (e.payload.resume !== undefined) s.sessions[e.payload.stage.id] = e.payload.resume;
      s.current = {
        kind: "question",
        stage: e.payload.stage,
        questionId: e.payload.questionId,
        question: e.payload.question,
        ...(e.payload.options === undefined ? {} : { options: e.payload.options }),
        askedAt: e.occurredAt,
      };
      break;
    case "run.input_received":
      if (s.current.kind === "question" && s.current.questionId === e.payload.questionId) {
        const id = s.current.stage.id;
        s.pending[id] = {
          answer: {
            questionId: e.payload.questionId,
            text: e.payload.answer,
            question: s.current.question,
          },
        };
      }
      break;
    case "gate.pass_started": {
      const pass = s.passes[e.payload.passId];
      if (pass) pass.gates = [...e.payload.gates];
      break;
    }
    case "gate.result_recorded": {
      const pass = s.passes[e.payload.passId];
      if (pass)
        pass.results[e.payload.gate] = {
          result: e.payload.result,
          enforcement: e.payload.enforcement,
          kind: e.payload.kind,
          ...(e.payload.fingerprint === undefined ? {} : { fingerprint: e.payload.fingerprint }),
        };
      break;
    }
    case "gate.pass_completed": {
      const pass = s.passes[e.payload.passId];
      if (pass) {
        pass.outcome = e.payload.outcome;
        if (e.payload.stoppedAt !== undefined) pass.stoppedAt = e.payload.stoppedAt;
        if (e.payload.outcome === "satisfied") {
          const retries = s.gateRetries[pass.stage.id];
          if (retries) delete retries.last;
        }
      }
      break;
    }
    case "gate.waived":
    case "gate.inconclusive_resolved": {
      const pass = Object.values(s.passes)
        .reverse()
        .find((p) => p.artifactHash === e.payload.artifactHash && same(p.stage, e.payload.stage));
      if (pass) {
        const before = pass.results[e.payload.gate];
        const result = e.type === "gate.waived" ? "waived" : e.payload.resolution;
        pass.results[e.payload.gate] = {
          result,
          enforcement:
            before?.enforcement ??
            (e.type === "gate.waived" ? e.payload.enforcement : "hard_mandatory"),
          kind: before?.kind ?? "command",
          ...(before?.fingerprint === undefined ? {} : { fingerprint: before.fingerprint }),
          ...(e.type === "gate.waived" ? { previous: e.payload.previousResult } : {}),
        };
      }
      break;
    }
    case "approval.requested": {
      const p = e.payload;
      s.approvals[p.approvalId] = {
        approvalId: p.approvalId,
        stage: p.stage,
        policy: p.policy,
        bindsTo: p.bindsTo,
        quorum: p.quorum,
        excluded: p.excluded ?? [],
        ...(p.expiresAt === undefined ? {} : { expiresAt: p.expiresAt }),
        status: "open",
        decisions: [],
      };
      if (s.current.kind === "approval" && same(s.current.stage, p.stage))
        s.current.approvalId = p.approvalId;
      break;
    }
    case "approval.decided": {
      const p = e.payload;
      const a = s.approvals[p.approvalId];
      if (a)
        a.decisions.push({
          actor: actorPrincipal(e),
          decision: p.decision,
          channel: p.channel,
          ...(p.group === undefined ? {} : { group: p.group }),
          ...(p.comment === undefined ? {} : { comment: p.comment }),
          ...(p.comments === undefined ? {} : { comments: p.comments }),
          at: e.occurredAt,
        });
      if (p.comment !== undefined || (p.comments?.length ?? 0) > 0)
        s.lastComment = feedbackText(p.comment, p.comments, p.channel);
      if (a && p.decision === "request_changes") a.status = "changes_requested";
      if (a && p.decision === "reject") a.status = "rejected";
      break;
    }
    case "approval.auto_approved": {
      const p: ApprovalAutoApprovedPayload = e.payload;
      const a = s.approvals[p.approvalId];
      if (a) a.auto = true;
      break;
    }
    case "approval.satisfied": {
      const a = s.approvals[e.payload.approvalId];
      if (a) a.status = "satisfied";
      break;
    }
    case "approval.invalidated": {
      const a = s.approvals[e.payload.approvalId];
      if (a) a.status = "invalidated";
      break;
    }
    case "approval.expired": {
      const a = s.approvals[e.payload.approvalId];
      if (a) a.status = "expired";
      break;
    }
    case "approval.escalated": {
      // The escalation's people may decide too: every group gains them, never an excluded one.
      const a = s.approvals[e.payload.approvalId];
      if (a?.status !== "open") break;
      const account = (p: Principal) =>
        `${p.kind === "user" || p.kind === "bot" ? "account" : p.kind}:${p.id.toLowerCase()}`;
      const barred = new Set(a.excluded.map(account));
      const added = e.payload.to.filter((p) => p.kind === "user" && !barred.has(account(p)));
      if (added.length === 0) break;
      a.quorum = a.quorum.map((q) => {
        const eligible = [...(q.eligible ?? [])];
        for (const p of added)
          if (!eligible.some((x) => x.kind === p.kind && x.id === p.id)) eligible.push(p);
        return { ...q, eligible };
      });
      break;
    }
    case "effect.requested": {
      const p: EffectRequestedPayload = e.payload;
      const before = s.effects[p.idempotencyKey];
      s.effects[p.idempotencyKey] = {
        key: p.idempotencyKey,
        stage: p.stage,
        effect: p.effect,
        kind: p.kind,
        ...(p.approvalId === undefined ? {} : { approvalId: p.approvalId }),
        ...(p.artifactHash === undefined ? {} : { artifactHash: p.artifactHash }),
        ...(p.params === undefined ? {} : { params: p.params }),
        status: "requested",
        tries: (before?.tries ?? 0) + 1,
        ...(before?.unknownAfter === undefined ? {} : { unknownAfter: before.unknownAfter }),
      };
      if (isIssueStatus(s.effects[p.idempotencyKey] as EffectRecord, s.runId))
        s.issueStatusRevision = p.stage.attempt;
      else if (s.current.kind === "effect" && same(s.current.stage, p.stage))
        s.current.key = p.idempotencyKey;
      break;
    }
    case "effect.started": {
      const fx = s.effects[e.payload.idempotencyKey];
      if (fx) {
        fx.status = "started";
        fx.starts = (fx.starts ?? 0) + 1;
      }
      break;
    }
    case "effect.succeeded": {
      const fx = s.effects[e.payload.idempotencyKey];
      if (fx) {
        fx.status = "succeeded";
        if (e.payload.result !== undefined) fx.result = e.payload.result;
        if (e.payload.externalUrl !== undefined) fx.externalUrl = e.payload.externalUrl;
        if (fx.effect === "github.merge_pull_request") merge(s, fx, e.occurredAt);
      }
      break;
    }
    case "effect.failed": {
      const fx = s.effects[e.payload.idempotencyKey];
      if (fx) {
        fx.status = "failed";
        fx.error = e.payload.error;
        fx.retryable = e.payload.retryable;
        if (e.payload.error.code === "outcome_unknown") fx.unknownAfter = fx.tries;
      }
      break;
    }
    case "timer.set": {
      const p = e.payload;
      s.timerSeq++;
      s.timers[p.timerId] = {
        timerId: p.timerId,
        purpose: p.purpose,
        fireAt: p.fireAt,
        ...(p.approvalId === undefined ? {} : { approvalId: p.approvalId }),
        ...(p.stage === undefined ? {} : { stage: p.stage }),
        open: true,
      };
      // A connection check's timer asks for the check; it bounds no wait.
      const check = parsePreflightTimer(p.timerId);
      if (check)
        s.preflight = {
          stage: check.stage,
          timer: p.timerId,
          checks: check.n,
          delayMs: Math.max(0, Date.parse(p.fireAt) - Date.parse(e.occurredAt)),
        };
      else if (p.purpose === "wait" || p.purpose === "input_expiry") {
        if (p.approvalId === undefined && !p.timerId.includes(":retry:")) s.waitTimer = p.timerId;
      }
      if (p.purpose === "revert_watch")
        s.revertWatch = {
          until: s.revertWatch?.until ?? p.fireAt,
          tries: (s.revertWatch?.tries ?? 0) + 1,
        };
      break;
    }
    case "timer.fired":
    case "timer.canceled": {
      const t = s.timers[e.payload.timerId];
      if (t) t.open = false;
      if (s.waitTimer === e.payload.timerId) delete s.waitTimer;
      break;
    }
    default:
      break;
  }
  return s;
}

/**
 * A merge effect's result: queued (the run waits for the queue), or merged (the change landed).
 * The effector reports `{ number, url, headSha, status, mergeSha }`; older or scripted ones
 * `{ merged: true, sha }`.
 */
function merge(s: RunView, fx: EffectRecord, at: string) {
  const r = fx.result ?? {};
  const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : undefined);
  const number = typeof r.number === "number" ? r.number : undefined;
  if (r.status === "queued") {
    if (s.current.kind === "effect" && s.current.key === fx.key)
      s.current.queued = { since: at, ...(number === undefined ? {} : { number }) };
    return;
  }
  const sha = str(r.mergeSha) ?? str(r.sha);
  if (sha === undefined) return;
  const change = s.versions.find((v) => v.hash === fx.artifactHash);
  const url = str(r.url);
  s.merged = {
    sha,
    headSha: str(r.headSha) ?? change?.git?.commit ?? sha,
    at,
    ...(fx.artifactHash === undefined ? {} : { changeHash: fx.artifactHash }),
    ...(number === undefined ? {} : { number }),
    ...(url === undefined ? {} : { url }),
  };
}

/** The first fold step: `run.created` after `work_item.created` fills in the pinned config. */
export function reduceRunCreated(view: RunView | null, envelope: EventEnvelope): RunView | null {
  const e = envelope as FactoryEvent;
  if (e.type !== "run.created" || view === null || view.configDigest !== "")
    return reduceRun(view, envelope);
  return {
    ...structuredClone(view),
    runId: e.payload.runId,
    lastEventId: e.id,
    template: e.payload.template,
    configDigest: e.payload.configDigest,
    params: (e.payload.params ?? {}) as Record<string, unknown>,
    initiator: e.payload.initiator,
    createdAt: e.occurredAt,
    ...(e.payload.limits === undefined ? {} : { limits: e.payload.limits }),
  };
}

/** The full fold: what the `run` projection's reducer does. */
export function foldRun(view: RunView | null, envelope: EventEnvelope): RunView | null {
  return envelope.type === "run.created"
    ? reduceRunCreated(view, envelope)
    : reduceRun(view, envelope);
}

export function isTerminal(view: RunView | null): boolean {
  return view !== null && TERMINAL.has(view.status);
}

/** The most recently opened pull request. A closed PR may have been replaced on a later attempt. */
export function latestPull(view: RunView): { number: number; url?: string } | undefined {
  const result = Object.values(view.effects).findLast(
    (fx) =>
      fx.effect === "github.open_pull_request" &&
      fx.status === "succeeded" &&
      typeof fx.result?.number === "number",
  )?.result;
  if (typeof result?.number === "number")
    return {
      number: result.number,
      ...(typeof result.url === "string" ? { url: result.url } : {}),
    };
}

/** The current change artifact (the newest `git/change`), if any. */
export function currentChange(view: RunView): ArtifactRecord | undefined {
  return Object.values(view.artifacts)
    .filter((a) => a.type === "git/change")
    .sort((a, b) => a.recordedAt.localeCompare(b.recordedAt))
    .at(-1);
}
