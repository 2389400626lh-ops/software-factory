import type { AgentStage, Binding, ErrorInfo, StageInstance, Usage } from "@agentrail/contracts";
import { classify, tierAbove, UNKNOWN_CHANGE } from "../cel.ts";
import type { TriageResult } from "../contract.ts";
import { REVIEW_RESPONSE } from "../state.ts";
import { retryAgent } from "./agent-attempt.ts";
import {
  inputHashes,
  invalidOutputs,
  pullNumberOf,
  recordArtifact,
  recordTranscript,
  reviewOutput,
  stageCompleted,
  triageOf,
} from "./artifacts.ts";
import type { RunCommand } from "./commands.ts";
import { type DecisionContext, emit, sameStage, scope, stageDef } from "./context.ts";
import { ask } from "./questions.ts";
import { releaseLease } from "./session.ts";
import { block, status } from "./status.ts";

export function onOutcome(m: DecisionContext, cmd: Extract<RunCommand, { type: "agent_outcome" }>) {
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
      m.advance(m, stage.id);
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
  m: DecisionContext,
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
