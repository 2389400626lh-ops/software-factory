import type { EvidenceRef, Usage } from "@agentrail/contracts";
import type { ResumeBundle } from "@agentrail/harness";
import type { AgentStageOutcome } from "@agentrail/workflow";
import type { StageError } from "./errors.ts";
import type { Attempt } from "./executor-attempt.ts";
import { archiveState } from "./resume-state.ts";

const TRANSCRIPT_MEDIA_TYPE = "application/x-ndjson";

export function usage(this: Attempt): Usage {
  const activeMs = Math.max(0, this.clock() - this.startedAt);
  if (!this.session) return { costUsd: 0, inputTokens: 0, outputTokens: 0, activeMs };
  const total = this.session.usage();
  return {
    costUsd: Math.max(0, (total.cost.usd ?? 0) - this.baseUsage.costUsd),
    inputTokens: Math.max(0, total.usage.inputTokens - this.baseUsage.inputTokens),
    outputTokens: Math.max(0, total.usage.outputTokens - this.baseUsage.outputTokens),
    activeMs,
  };
}

export async function transcript(this: Attempt): Promise<EvidenceRef | undefined> {
  if (this.events.length === 0 || this.halt.signal.aborted) return undefined;
  this.setStep("store transcript");
  try {
    const jsonl = this.events.map((e) => JSON.stringify(e)).join("\n");
    const hash = await this.blobs.put(`${jsonl}\n`, TRANSCRIPT_MEDIA_TYPE);
    return {
      hash,
      kind: "transcript",
      label: `${this.request.stage.id} attempt ${this.request.stage.attempt}`,
      mediaType: TRANSCRIPT_MEDIA_TYPE,
    };
  } catch {
    // The transcript is evidence, not the result: an outcome without it beats none.
    return undefined;
  }
}

/** The session's resume bundle with its state archived, when the session can be exported. */
export async function resumeBundle(this: Attempt): Promise<ResumeBundle | undefined> {
  if (!this.session || !this.sandbox || this.halt.signal.aborted) return undefined;
  this.setStep("archive harness state");
  const exported = this.session.exportSession();
  if (!exported.ok) return undefined;
  const archived = await archiveState(
    this.forWork(this.sandbox),
    this.configDir,
    exported.value,
    this.blobs,
    this.guard.redact,
  );
  return archived.ok ? archived.value : undefined;
}

export function failed(
  this: Attempt,
  error: StageError,
  withResume?: ResumeBundle,
): AgentStageOutcome {
  return {
    kind: "failed",
    error: { code: error.code, message: this.guard.redact(error.message) },
    retryable: error.retryable,
    usage: this.usage(),
    ...(withResume ? { resume: withResume } : {}),
  };
}

export async function failedWithEvidence(
  this: Attempt,
  error: StageError,
  resume = false,
): Promise<AgentStageOutcome> {
  const bundle = resume ? await this.resumeBundle() : undefined;
  const transcript = await this.transcript();
  const outcome = this.failed(error, bundle);
  return transcript && outcome.kind === "failed" ? { ...outcome, transcript } : outcome;
}

export async function stopped(this: Attempt): Promise<AgentStageOutcome> {
  if (this.reason === "deadline") return this.budgetExceeded();
  return { kind: "canceled", usage: this.usage() };
}

export async function budgetExceeded(this: Attempt): Promise<AgentStageOutcome> {
  const saved = await this.saveWork();
  if (this.halt.signal.aborted) return { kind: "canceled", usage: this.usage() };
  if (!saved.ok) return this.failedWithEvidence(saved.error);
  const resume = await this.resumeBundle();
  const transcript = await this.transcript();
  return {
    kind: "budget_exceeded",
    usage: this.usage(),
    ...(resume ? { resume } : {}),
    ...(transcript ? { transcript } : {}),
  };
}

export async function question(
  this: Attempt,
  asked: {
    questionId: string;
    text: string;
    options?: string[];
  },
): Promise<AgentStageOutcome> {
  const refused = await this.refusedPushes();
  if (!refused.ok) return this.failedWithEvidence(refused.error);
  const saved = await this.saveWork();
  if (this.halt.signal.aborted) return { kind: "canceled", usage: this.usage() };
  if (!saved.ok) return this.failedWithEvidence(saved.error);
  const baseResume = await this.resumeBundle();
  if (!baseResume) {
    return this.failedWithEvidence({
      code: "resume_unavailable",
      message: "the agent asked a question but its session can't be exported",
      retryable: true,
    });
  }
  const question = this.guard.redact(asked.text);
  const options = asked.options?.map((o) => this.guard.redact(o));
  const resume: ResumeBundle = {
    ...baseResume,
    pendingQuestion: {
      questionId: asked.questionId,
      text: question,
      ...(options ? { options } : {}),
    },
  };
  const transcript = await this.transcript();
  return {
    kind: "question",
    questionId: asked.questionId,
    question,
    ...(options ? { options } : {}),
    usage: this.usage(),
    resume,
    ...(transcript ? { transcript } : {}),
  };
}
