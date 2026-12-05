import type { FanoutStage, StageInstance } from "@agentrail/contracts";
import { branchGitBranch, branchName, type Candidate, fanoutOf, widthOf } from "../fanout.ts";
import { branchResources } from "../loop.ts";
import { type BranchRecord, type FanoutRecord, TERMINAL } from "../state.ts";
import { type DecisionContext, emit, sameStage, stages } from "./context.ts";
import { status } from "./status.ts";

/** The run's fanout while it is the run's current stage, with its definition. */
export function liveFanout(m: DecisionContext): { f: FanoutRecord; def: FanoutStage } | undefined {
  const cur = m.s.current;
  const f = m.s.fanout;
  if (cur.kind !== "fanout" || !f || !sameStage(cur.stage, f.stage) || TERMINAL.has(m.s.status))
    return undefined;
  const def = fanoutOf(stages(m), f.stage.id);
  return def ? { f, def } : undefined;
}

/** The live fanout's branch that `stage` names, at exactly that attempt. */
export function branchIn(
  m: DecisionContext,
  stage: StageInstance,
): { f: FanoutRecord; def: FanoutStage; b: BranchRecord } | undefined {
  const live = liveFanout(m);
  if (
    !live ||
    stage.branch === undefined ||
    live.f.stage.iteration !== stage.iteration ||
    live.f.stage.id !== stage.id
  )
    return undefined;
  const b = live.f.branches.find((x) => x.branch === stage.branch);
  return b && b.attempt === stage.attempt ? { ...live, b } : undefined;
}

/** `fanout.started`: every branch, with its git branch and partition, waits for a worker. */
export function beginBranches(m: DecisionContext, stage: FanoutStage, instance: StageInstance) {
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
        gitBranch:
          branchResources(m.s.runId, { ...instance, branch: branchName(i) })?.gitBranch ??
          branchGitBranch(m.s.runId, branchName(i)),
        ...(partition ? { partition: partition.id } : {}),
      };
    }),
  });
}

export function candidateOf(m: DecisionContext, def: FanoutStage, b: BranchRecord): Candidate {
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

export const names = (bs: readonly BranchRecord[]) =>
  bs
    .map(
      (b) =>
        `${b.branch}${b.partition ? ` (${b.partition})` : ""} ${b.outcome === "disqualified" ? `disqualified by ${b.disqualifiedBy ?? "a gate"}` : (b.outcome ?? "unfinished")}`,
    )
    .join(", ");
