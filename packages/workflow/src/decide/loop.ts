import type { LoopStage, StageInstance } from "@agentrail/contracts";
import { evalCondition } from "../cel.ts";
import { passGatesOf, rankCandidates } from "../fanout.ts";
import { loopAllowance, usageUsd } from "../loop-reservation.ts";
import { stageCompleted } from "./artifacts.ts";
import { budgetOf, runLimits } from "./budget.ts";
import { type DecisionContext, emit, scope } from "./context.ts";
import { cancelBranches } from "./fanout.ts";
import { candidateOf } from "./fanout-state.ts";
import { releaseLease } from "./session.ts";
import { block, setTimer } from "./status.ts";

export function startIteration(
  m: DecisionContext,
  def: LoopStage,
  stage: StageInstance,
  iteration: number,
) {
  const prior = m.s.loop;
  const inputHashes = prior
    ? [
        ...new Set([
          ...(prior.best ? [prior.best.hash] : []),
          ...(m.s.fanout?.stage.iteration === prior.iteration
            ? m.s.fanout.branches
                .filter((b) => b.kept)
                .flatMap((b) => Object.values(b.artifacts).map((a) => a.hash))
            : []),
        ]),
      ].sort()
    : Object.values(m.s.artifacts)
        .map((a) => a.hash)
        .sort();
  emit(m, "loop.iteration_started", {
    runId: m.s.runId,
    stage,
    iteration,
    inputHashes,
    ...(prior?.best && { previousBest: prior.best }),
  });
  const allowance = loopAllowance(m.s, def, runLimits(m), m.now);
  if (allowance)
    setTimer(m, expiryTimer(m.s.runId, stage, iteration), "wait", allowance.reservation.expiresAt, {
      stage,
    });
  m.advance(m, "");
}

export function iterationFinished(m: DecisionContext) {
  const loop = m.s.loop;
  const def = m.config.definition.spec.stages.find((s) => s.id === loop?.stage.id);
  if (!loop || def?.kind !== "loop" || loop.completed === loop.iteration) return;
  if (m.actor.kind !== "system")
    return setTimer(m, finishIterationTimer(m.s.runId, loop.stage, loop.iteration), "wait", m.now, {
      stage: loop.stage,
    });
  const deadline = expiryTimer(m.s.runId, loop.stage, loop.iteration);
  if (m.s.timers[deadline]?.open)
    emit(m, "timer.canceled", { timerId: deadline, reason: "iteration_finished" });
  const f = m.s.fanout;
  const selected =
    f?.stage.iteration === loop.iteration && f.stage.id.startsWith(def.id + ".")
      ? f.branches.find((b) => b.branch === f.selected?.kept[0])
      : undefined;
  const fanout = def.body.find((s) => s.kind === "fanout");
  let best = loop.best;
  if (selected && fanout) {
    const candidate = candidateOf(m, fanout, selected);
    const chosen =
      loop.bestCandidate && fanout.select && fanout.select.strategy !== "human"
        ? rankCandidates(fanout.select, [loop.bestCandidate, candidate], true).kept[0]
        : candidate;
    if (chosen === candidate) {
      const a = Object.values(selected.artifacts).find((a) => a.hash === candidate.artifactHash);
      if (a) best = { name: a.name, hash: a.hash };
    }
  } else best = loop.outputs.findLast((o) => o.stage.branch === undefined)?.binding ?? best;
  const usages = m.s.usage.slice(loop.usageFrom);
  emit(m, "loop.iteration_completed", {
    runId: m.s.runId,
    stage: loop.stage,
    iteration: loop.iteration,
    outputs: loop.outputs,
    usage: {
      costUsd: usageUsd(usages),
      activeMs: usages.reduce((n, u) => n + (u.activeMs ?? 0), 0),
    },
    elapsedMs: Math.max(0, m.now - loop.iterationAt),
    ...(best && { best }),
  });
  const until = evalCondition(def.until, scope(m));
  if (!until.ok) return block(m, "policy_denied", until.error.slice(0, 500), { stage: loop.stage });
  const budget = loopAllowance(m.s, def, runLimits(m), m.now);
  const reason = until.value
    ? "until"
    : budget?.exhaustedTotal || budgetOf(m).exceeded
      ? "budget"
      : loop.iteration >= (def.max_iterations ?? 0)
        ? "max_iterations"
        : undefined;
  if (!reason)
    return setTimer(
      m,
      nextIterationTimer(m.s.runId, loop.stage, loop.iteration + 1),
      "wait",
      m.now,
      { stage: loop.stage },
    );
  emit(m, "loop.completed", {
    runId: m.s.runId,
    stage: loop.stage,
    iterations: loop.iteration,
    stoppedBy: reason,
    ...(best && { best }),
  });
  stageCompleted(m, loop.stage, "succeeded");
  m.advance(m, def.id);
}

export const nextIterationTimer = (runId: string, stage: StageInstance, iteration: number) =>
  `${runId}:loop:${stage.id}:${stage.attempt}:i${iteration}`;

export const finishIterationTimer = (runId: string, stage: StageInstance, iteration: number) =>
  `${runId}:loop-finish:${stage.id}:${stage.attempt}:i${iteration}`;

export const expiryTimer = (runId: string, stage: StageInstance, iteration: number) =>
  `${runId}:loop-expiry:${stage.id}:${stage.attempt}:i${iteration}`;

/** Stop compute still owned by this iteration. An outward effect that has already started
 * settles through the usual effect handler before the loop advances. */
export function stopLoopForBudget(m: DecisionContext) {
  const loop = m.s.loop;
  if (!loop) return;
  const deadline = expiryTimer(m.s.runId, loop.stage, loop.iteration);
  if (m.s.timers[deadline]?.open)
    emit(m, "timer.canceled", { timerId: deadline, reason: "budget_exceeded" });
  const cur = m.s.current;
  for (const pass of Object.values(m.s.passes)) {
    if (
      !pass.outcome &&
      pass.stage.iteration === loop.iteration &&
      pass.stage.id.startsWith(loop.stage.id + ".")
    ) {
      const gates = pass.gates ?? passGatesOf(m.config.definition.spec.stages, pass.stage);
      const stoppedAt = gates.find((name) => !pass.results[name]) ?? gates[0];
      if (!stoppedAt) continue;
      emit(m, "gate.pass_completed", {
        runId: m.s.runId,
        passId: pass.passId,
        stage: pass.stage,
        artifactHash: pass.artifactHash,
        outcome: "error",
        stoppedAt,
      });
    }
  }
  if (cur.kind === "agent" && cur.stage.iteration === loop.iteration && cur.lease)
    releaseLease(m, cur.lease, "canceled");
  if (cur.kind === "fanout" && cur.stage.iteration === loop.iteration) cancelBranches(m);
  emit(m, "loop.completed", {
    runId: m.s.runId,
    stage: loop.stage,
    iterations: loop.completed,
    stoppedBy: "budget",
    ...(loop.best && { best: loop.best }),
  });
  stageCompleted(m, loop.stage, "succeeded");
  m.advance(m, loop.stage.id);
}
