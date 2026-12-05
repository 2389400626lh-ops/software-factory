import type { FanoutStage, StageInstance } from "@agentrail/contracts";
import { gitChangeHash } from "../canonical.ts";
import { type ChangeStats, classify, UNKNOWN_CHANGE } from "../cel.ts";
import type { ProducedArtifact } from "../contract.ts";
import {
  branchAgent,
  type Candidate,
  INTEGRATE_RETRY_MS,
  INTEGRATE_TRIES,
  integrateRef,
  integrateTimerId,
  mergedGates,
  parseSelection,
  type Ranking,
  rankCandidates,
  selectionOption,
  selectionQuestionId,
} from "../fanout.ts";
import type { ArtifactRecord, BranchRecord, Current, FanoutRecord } from "../state.ts";
import { inputHashes, recordArtifact, stageCompleted } from "./artifacts.ts";
import type { RunCommand } from "./commands.ts";
import { changeStats, type DecisionContext, emit, refuse, sameStage, scope } from "./context.ts";
import { candidateOf, liveFanout, names } from "./fanout-state.ts";
import { ask } from "./questions.ts";
import { block, setTimer, status } from "./status.ts";

/** Every branch has settled: partitions are merged; attempts are selected among. */
export function settleFanout(m: DecisionContext, f: FanoutRecord, def: FanoutStage) {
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
  keepBranches(
    m,
    f,
    def,
    select.strategy,
    rankCandidates(select, ranked, f.stage.iteration !== undefined),
  );
}

/**
 * `fanout.selected`, then the first kept branch's outputs become the run's: recorded again under
 * the fanout's own stage, so approvals and effects bind to them as to any stage's outputs.
 */
function keepBranches(
  m: DecisionContext,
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
  m.advance(m, def.id);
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
function classifyChange(m: DecisionContext, hash: string) {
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
export function pickOf(
  m: DecisionContext,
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

export function keepPicked(m: DecisionContext, def: FanoutStage, pick: string) {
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
function requestIntegration(m: DecisionContext, instance: StageInstance, n: number, inMs: number) {
  setTimer(m, integrateTimerId(m.s.runId, instance, n), "wait", m.now + inMs, {
    stage: instance,
  });
}

/** The merge's answer: merged (its gates run again), a conflict, or a failure to retry. */
export function onIntegrated(
  m: DecisionContext,
  cmd: Extract<RunCommand, { type: "integrate_result" }>,
) {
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
  const expected = integrateRef(m.s.runId, def.id, f.stage.iteration);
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
  m.advance(m, def.id);
}
