import type { StageInstance } from "@agentrail/contracts";
import { type DecisionContext, emit } from "./context.ts";
import { wait } from "./status.ts";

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

export function ask(
  m: DecisionContext,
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
