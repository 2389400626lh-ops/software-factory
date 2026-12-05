/**
 * Fanout (P2-37, architecture plan §5.8 "Agents working on the same task"): the pure parts.
 *
 * A `fanout` stage runs copies of one agent stage in parallel. Each copy is a *branch*, `b<n>`,
 * with its own sandbox, its own git branch (`factory/<run>/b<n>`) and its own lease: the
 * dispatcher claims core's lease under the branch's own key (`branchLeaseStream`), so each branch
 * has its own fence, epoch, git session and model token. Every event stays on the run's stream,
 * and names its branch in `stage.branch`.
 *
 * Two shapes (stage.schema.json, `FanoutStage`):
 * - `width` attempts at the same task, then `select`: `best_by` one gate metric, `pareto` over
 *   several, `judge` (an `llm_judge` gate run on every branch), or `human` (a person picks);
 * - `partitions` of the work, each branch with its slice of paths, then `integrate`: the
 *   branches merged with git (`BranchIntegrator`), and the gates run again on the merge.
 *
 * A branch whose gate pass isn't satisfied is disqualified, and stays visible with the gate that
 * disqualified it. Only candidates are eligible. With `share: blackboard`, branches read and
 * append run-scoped notes, each guarded by the revision its writer read.
 *
 * Everything here is pure: ids, the stages a branch runs as, the gates of each pass, the ranking,
 * and the texts an agent or a person is shown.
 */
import type {
  AgentStage,
  FanoutStage,
  Partition,
  SelectPolicy,
  Stage,
  StageInstance,
} from "@agentrail/contracts";
import { parseGlobs } from "@agentrail/gates";
import { canonical, sha256Hex } from "./canonical.ts";
import type { ChangeStats } from "./cel.ts";
import { branchResources, executionStages, iterationPath } from "./loop.ts";

/** A fanout branch, as the catalog names it (`Branch` in events.schema.json). */
export const BRANCH = /^b[1-9][0-9]*$/;

export const branchName = (index: number) => `b${index + 1}`;

/** The git branch a fanout branch pushes to (StageInstance.branch's description). */
export const branchGitBranch = (runId: string, branch: string) => `factory/${runId}/${branch}`;

/** The only ref a branch's attempt may push. */
export const branchPushRef = (runId: string, branch: string) =>
  `refs/heads/${branchGitBranch(runId, branch)}`;

/** Where `integrate` pushes the merged branches: the fanout stage's own ref. */
export const integrateRef = (runId: string, stageId: string, iteration?: number) =>
  `refs/heads/factory/${runId}/${stageId}${iteration ? "/i" + iteration : ""}`;

/**
 * The key of a branch's lease in core's lease table. Core keys a lease by its stream, and a run
 * has one stream, so each branch's lease has a key of its own under the run's. Nothing is ever
 * appended to it: the branch's events stay on the run's stream.
 */
export const branchLeaseStream = (runId: string, branch: string) => `run:${runId}/${branch}`;

/** The run's stream a lease key belongs to: itself, or the run's for a branch's key. */
export const runStreamOfLease = (leaseStream: string) =>
  leaseStream.replace(/(?:\/[a-z][a-z0-9_]*\/i[1-9][0-9]*)?\/b[1-9][0-9]*$/, "");

/** Whether a lease key is a fanout branch's (its fence never admits a command on its own). */
export const isBranchLease = (leaseStream: string) => /\/b[1-9][0-9]*$/.test(leaseStream);

/** The lease key of an attempt: the run's stream, or its branch's key. */
export const leaseStreamOf = (runId: string, stage: StageInstance) =>
  stage.branch === undefined
    ? `run:${runId}`
    : branchLeaseStream(
        runId,
        branchResources(runId, stage)?.leaseKey.slice(("factory/" + runId + "/").length) ??
          stage.branch,
      );

/** The fanout stage `id` names in a workflow's stages, if it is one. */
export function fanoutOf(stages: readonly Stage[], id: string): FanoutStage | undefined {
  const st = executionStages(stages).find((s) => s.id === id);
  return st?.kind === "fanout" ? st : undefined;
}

/**
 * The agent stage a fanout's branches run as: the fanout's `stage`, with the fanout's id (so the
 * agent defaults to the one named after it) and the gates every branch's pass runs.
 */
export function branchAgent(fanout: FanoutStage): AgentStage {
  const gates = branchGates(fanout);
  return {
    ...fanout.stage,
    id: fanout.id,
    kind: "agent",
    ...(gates.length === 0 ? {} : { gates }),
  } as AgentStage;
}

/** The agent stage an attempt runs: an agent stage, or a fanout's branch. */
export function agentStageOf(
  stages: readonly Stage[],
  stage: StageInstance,
): AgentStage | undefined {
  const st = executionStages(stages).find((s) => s.id === stage.id);
  if (st?.kind === "agent") return stage.branch === undefined ? st : undefined;
  if (st?.kind === "fanout" && stage.branch !== undefined) return branchAgent(st);
  return undefined;
}

/**
 * The stage definition a pass over `stage`'s change runs as (P2-R3a M5), for the gate planner:
 * a fanout branch's pass, the branch's own agent stage (`branchAgent`), with the `runner` nested
 * in the fanout's `stage`; the merge's pass (the fanout's instance without a branch), the
 * fanout's own definition, which names no runner of its own; any other stage, as it is.
 * Undefined: no such stage, a branch of a stage that isn't a fanout, or a branch the fanout
 * doesn't have.
 */
export function effectiveStage(
  workflow: { definition: { spec: { stages: readonly Stage[] } } },
  stage: StageInstance,
): Stage | undefined {
  const def = executionStages(workflow.definition.spec.stages).find((s) => s.id === stage.id);
  if (!def) return undefined;
  if (stage.branch === undefined) return def;
  if (def.kind !== "fanout" || !BRANCH.test(stage.branch)) return undefined;
  return Number(stage.branch.slice(1)) <= widthOf(def) ? branchAgent(def) : undefined;
}

/**
 * The runner a pass over `stage`'s change names (P2-R3a M5): its effective stage's own
 * (`effectiveStage`), else the workflow's default, else the factory's. Undefined: none names one.
 */
export function passRunner(
  workflow: {
    definition: { spec: { stages: readonly Stage[]; defaults?: { runner?: string } } };
    factoryDefaults: { runner?: string };
  },
  stage: StageInstance,
): string | undefined {
  const def = effectiveStage(workflow, stage);
  const own = def && "runner" in def && typeof def.runner === "string" ? def.runner : undefined;
  return own ?? workflow.definition.spec.defaults?.runner ?? workflow.factoryDefaults.runner;
}

/** The gates of every branch's pass: the fanout's, and its judge when selection asks one. */
export function branchGates(fanout: FanoutStage): string[] {
  const out = [...(fanout.gates ?? [])];
  const judge = fanout.select?.strategy === "judge" ? fanout.select.judge : undefined;
  if (judge !== undefined && !out.includes(judge)) out.push(judge);
  return out;
}

/** The gates run again on the merged branches: `integrate.gates`, else the fanout's own. */
export function mergedGates(fanout: FanoutStage): string[] {
  return [...(fanout.integrate?.gates ?? fanout.gates ?? [])];
}

/** The gates a pass over `stage`'s change runs, by the stage's kind. */
export function passGatesOf(stages: readonly Stage[], stage: StageInstance): string[] {
  const st = executionStages(stages).find((s) => s.id === stage.id);
  if (st?.kind === "fanout") return stage.branch === undefined ? mergedGates(st) : branchGates(st);
  return st && (st.kind === "agent" || st.kind === "gate") ? [...(st.gates ?? [])] : [];
}

/** How many branches a fanout starts. */
export const widthOf = (fanout: FanoutStage) => fanout.partitions?.length ?? fanout.width ?? 2;

// ─── Selection ─────────────────────────────────────────────────────────────────────────────────

/** A branch that passed its gates, as selection sees it. */
export type Candidate = {
  branch: string;
  artifactHash: string;
  /** Gate metrics as `<gate>.<metric>`, and `diff.lines` / `diff.files`. */
  metrics: Record<string, number>;
  /** The judge gate's result on it, for `judge`. */
  judge?: { result: string; confidence?: number };
};

export type DropReason = "not_selected" | "dominated";

export type Ranking = {
  kept: Candidate[];
  dropped: { branch: string; reason: DropReason }[];
  /** What `fanout.selected` records as its objectives. */
  objectives?: string[];
};

/** `-quick_bench.speedup` → lower is better, on `quick_bench.speedup`. */
export function parseObjective(objective: string): { key: string; sign: 1 | -1 } {
  return objective.startsWith("-")
    ? { key: objective.slice(1), sign: -1 }
    : { key: objective, sign: 1 };
}

const branchIndex = (branch: string) => Number(branch.slice(1));

/** The value to maximize: a missing or non-finite metric is the worst there is. */
function oriented(c: Candidate, objective: { key: string; sign: 1 | -1 }): number {
  const v = c.metrics[objective.key];
  return typeof v === "number" && Number.isFinite(v) ? v * objective.sign : -Infinity;
}

/** Higher first; two missing values (both -Infinity) are equal. */
const desc = (a: number, b: number) => (a === b ? 0 : b > a ? 1 : -1);

const JUDGED: Record<string, number> = { pass: 2, inconclusive: 1 };

/**
 * Ranks the candidates as the policy says and keeps the first `keep`. Ties go to the lower branch
 * number, so the ranking depends on nothing but its inputs. `human` is ranked by a person, not
 * here: it keeps the candidates in branch order.
 */
export function rankCandidates(
  select: SelectPolicy,
  candidates: readonly Candidate[],
  hashTies = false,
): Ranking {
  const keep = Math.max(1, select.keep ?? 1);
  const byBranch = (a: Candidate, b: Candidate) =>
    hashTies && a.artifactHash !== b.artifactHash
      ? a.artifactHash < b.artifactHash
        ? -1
        : 1
      : branchIndex(a.branch) - branchIndex(b.branch);
  const cut = (ranked: Candidate[], objectives?: string[]): Ranking => ({
    kept: ranked.slice(0, keep),
    dropped: ranked.slice(keep).map((c) => ({ branch: c.branch, reason: "not_selected" })),
    ...(objectives ? { objectives } : {}),
  });
  switch (select.strategy) {
    case "best_by": {
      const by = select.by ?? "";
      const o = parseObjective(by);
      const ranked = [...candidates].sort(
        (a, b) => desc(oriented(a, o), oriented(b, o)) || byBranch(a, b),
      );
      return cut(ranked, by === "" ? undefined : [by]);
    }
    case "pareto": {
      const objectives = select.objectives ?? [];
      const parsed = objectives.map(parseObjective);
      const dominates = (a: Candidate, b: Candidate) =>
        parsed.every((o) => oriented(a, o) >= oriented(b, o)) &&
        parsed.some((o) => oriented(a, o) > oriented(b, o));
      const front = candidates.filter((c) => !candidates.some((d) => d !== c && dominates(d, c)));
      const first = parsed[0];
      const ordered = [...front].sort(
        (a, b) => (first ? desc(oriented(a, first), oriented(b, first)) : 0) || byBranch(a, b),
      );
      const dominated = candidates
        .filter((c) => !front.includes(c))
        .sort(byBranch)
        .map((c) => ({ branch: c.branch, reason: "dominated" as const }));
      const ranked = cut(ordered, objectives.length > 0 ? objectives : undefined);
      return { ...ranked, dropped: [...ranked.dropped, ...dominated] };
    }
    case "judge": {
      const score = (c: Candidate) => JUDGED[c.judge?.result ?? ""] ?? 0;
      const confidence = (c: Candidate) => c.judge?.confidence ?? 0;
      const ranked = [...candidates].sort(
        (a, b) => score(b) - score(a) || confidence(b) - confidence(a) || byBranch(a, b),
      );
      return cut(ranked, select.judge === undefined ? undefined : [select.judge]);
    }
    case "human":
      return cut([...candidates].sort(byBranch));
  }
}

/** One branch's metrics for selection: its pass's gate metrics, then its change's size. */
export function metricsOf(
  results: Readonly<
    Record<string, { metrics?: Record<string, number>; confidence?: number } | undefined>
  >,
  stats?: ChangeStats,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [gate, r] of Object.entries(results)) {
    for (const [k, v] of Object.entries(r?.metrics ?? {}))
      if (typeof v === "number" && Number.isFinite(v)) out[`${gate}.${k}`] = v;
    if (r?.confidence !== undefined && out[`${gate}.confidence`] === undefined)
      out[`${gate}.confidence`] = r.confidence;
  }
  if (stats) {
    out["diff.lines"] ??= stats.linesChanged;
    out["diff.files"] ??= stats.filesChanged;
  }
  return out;
}

// ─── A person's pick ───────────────────────────────────────────────────────────────────────────

export const selectionQuestionId = (runId: string, stage: StageInstance) =>
  `${runId}:${iterationPath(stage)}:${stage.attempt}:select`;

/** The choice offered for a candidate: its branch first, so the answer names it. */
export function selectionOption(c: Candidate, summary?: string): string {
  const shown = Object.entries(c.metrics)
    .slice(0, 3)
    .map(([k, v]) => `${k} ${Number.isInteger(v) ? v : v.toFixed(3)}`);
  const what = summary?.split("\n")[0]?.trim();
  const text = [what, shown.length > 0 ? `(${shown.join(", ")})` : undefined]
    .filter((x) => x !== undefined && x !== "")
    .join(" ");
  return (text === "" ? c.branch : `${c.branch}: ${text}`).slice(0, 200);
}

/** The branch an answer picks: an offered option, or the branch named at its start. */
export function parseSelection(answer: string, branches: readonly string[]): string | undefined {
  const m = /^\s*(b[1-9][0-9]*)\b/.exec(answer);
  const named = m?.[1];
  return named !== undefined && branches.includes(named) ? named : undefined;
}

// ─── The blackboard ────────────────────────────────────────────────────────────────────────────

export type BlackboardNote = {
  noteId: string;
  branch: string;
  text: string;
  digest: string;
  at: string;
};

export const BLACKBOARD_NOTE_CHARS = 2000;

/** How many notes one blackboard read returns by default, and at most (P2-R3a L1). */
export const BLACKBOARD_PAGE = 50;
export const BLACKBOARD_PAGE_MAX = 200;

/**
 * One page of the board (P2-R3a L1): at most `limit` notes after the revision `after` names (a
 * note's `digest`; absent: from the first note). Notes are append-only, so a revision is a stable
 * cursor: every note stays readable, a page at a time. `next`: the cursor of the next page, when
 * more notes follow. A revision the board never had is an error.
 */
export function blackboardPage(
  notes: readonly BlackboardNote[],
  page: { after?: unknown; limit?: unknown } = {},
): { ok: true; notes: BlackboardNote[]; next?: string } | { ok: false; error: string } {
  const asked = page.limit;
  const limit =
    typeof asked === "number" && Number.isSafeInteger(asked) && asked >= 1
      ? Math.min(asked, BLACKBOARD_PAGE_MAX)
      : BLACKBOARD_PAGE;
  let from = 0;
  if (page.after !== undefined) {
    const at =
      typeof page.after === "string" ? notes.findIndex((n) => n.digest === page.after) : -1;
    if (at < 0)
      return {
        ok: false,
        error: "That revision isn't one of this blackboard's: read it from the start.",
      };
    from = at + 1;
  }
  const out = notes.slice(from, from + limit);
  const more = from + out.length < notes.length;
  const last = out.at(-1);
  return {
    ok: true,
    notes: out.map((n) => ({ ...n })),
    ...(more && last ? { next: last.digest } : {}),
  };
}

/** The blackboard's revision after a note: chained over the revision the writer read. */
export function noteDigest(
  previous: string | undefined,
  noteId: string,
  branch: string,
  text: string,
): string {
  return `sha256:${sha256Hex(canonical({ branch, noteId, previous: previous ?? null, text }))}`;
}

export const noteIdOf = (n: number) => `n_${String(n).padStart(2, "0")}`;

/**
 * The board as a branch's request carries it when the branch starts (P2-R3d L1): bounded to its
 * newest page (`BLACKBOARD_PAGE` notes), however long the board has grown, with the board's
 * revision (what a note is written over). When older notes came before them, it says how many,
 * and the cursor they end at: a read from the start pages through them, and a read `after` that
 * cursor gives the notes listed here.
 */
export function renderBlackboard(notes: readonly BlackboardNote[], digest?: string): string {
  const newest = notes.slice(-BLACKBOARD_PAGE);
  const older = notes.length - newest.length;
  const lines = [
    "# The run's blackboard",
    "",
    "Notes your sibling branches (and earlier attempts) left: what they tried and what they found.",
    `Revision: ${digest ?? "none (no notes yet)"}. Name it when you append a note.`,
    "",
  ];
  const end = older > 0 ? notes[older - 1] : undefined;
  if (end)
    lines.push(
      `${older} older ${older === 1 ? "note comes" : "notes come"} before the newest ${newest.length}, shown here. Read ${older === 1 ? "it" : "them"} with \`blackboard.read\`, a page at a time from the start; ${older === 1 ? "it ends" : "they end"} at revision ${end.digest} (${end.noteId}), and a read after that revision gives the notes below.`,
      "",
    );
  if (notes.length === 0) lines.push("(No notes yet.)");
  for (const n of newest) lines.push(`- ${n.noteId} (${n.branch}): ${n.text.replace(/\s+/g, " ")}`);
  return `${lines.join("\n")}\n`;
}

// ─── Partitions ────────────────────────────────────────────────────────────────────────────────

/** What a partitioned branch is told about its slice. */
export function partitionBrief(
  runId: string,
  fanout: FanoutStage,
  partition: Partition,
  branch: string,
  gitBranch = branchGitBranch(runId, branch),
): string {
  const others = (fanout.partitions ?? []).filter((p) => p.id !== partition.id);
  const lines = [
    `# Your slice: ${partition.id}`,
    "",
    `This run splits the work into ${(fanout.partitions ?? []).length} partitions, each on its own branch. Yours is ${partition.id}, on ${gitBranch}.`,
    "",
    "Change only paths matching:",
    ...partition.paths.map((p) => `- ${p}`),
  ];
  if (partition.task) lines.push("", "Your part of the task:", "", partition.task.trim());
  if (others.length > 0) {
    lines.push("", "Sibling branches own these; don't touch them:");
    for (const o of others) lines.push(`- ${o.id}: ${o.paths.join(", ")}`);
  }
  lines.push(
    "",
    "The factory merges every partition's branch with git when all are done, and runs the gates again on the merge. A change outside your paths disqualifies your branch.",
  );
  return `${lines.join("\n")}\n`;
}

/** The paths of a change that fall outside a partition's globs. */
export function outsidePartition(partition: Partition, paths: readonly string[]): string[] {
  const { globs } = parseGlobs(partition.paths);
  return paths.filter((p) => !globs.some((g) => g.matches(p)));
}

/** For each path, the partitions whose globs match it, in the fanout's order. */
export function partitionClaims(
  fanout: Pick<FanoutStage, "partitions">,
  paths: readonly string[],
): { path: string; partitions: string[] }[] {
  const parsed = (fanout.partitions ?? []).map((p) => ({ id: p.id, ...parseGlobs(p.paths) }));
  return paths.map((path) => ({
    path,
    partitions: parsed.filter((p) => p.globs.some((g) => g.matches(path))).map((p) => p.id),
  }));
}

/**
 * Why a partition's branch may not submit the paths it changed, if it may not (P2-R3a H7): one is
 * outside its partition, or another partition's globs match it too. A path two partitions match
 * belongs to neither: ambiguity fails closed. Undefined: every path is its own partition's alone.
 */
export function partitionViolation(
  fanout: Pick<FanoutStage, "partitions">,
  partition: Partition,
  paths: readonly string[],
): string | undefined {
  const list = (ps: readonly string[]) =>
    `${ps.slice(0, 3).join(", ")}${ps.length > 3 ? ` and ${ps.length - 3} more` : ""}`;
  const outside = outsidePartition(partition, paths);
  if (outside.length > 0) return `Changed ${list(outside)}, outside partition ${partition.id}.`;
  const shared = partitionClaims(fanout, paths).filter((c) => c.partitions.length > 1);
  if (shared.length === 0) return undefined;
  const others = [
    ...new Set(shared.flatMap((c) => c.partitions).filter((id) => id !== partition.id)),
  ];
  const which = others.length === 1 ? `partition ${others[0]}` : `partitions ${others.join(", ")}`;
  return `Changed ${list(shared.map((c) => c.path))}, which ${which} also ${others.length === 1 ? "owns" : "own"}.`;
}

// ─── The integration's outbox request ─────────────────────────────────────────────────────────

/** The timer that asks for a merge of the branches through the outbox (domain.ts). */
export const integrateTimerId = (runId: string, stage: StageInstance, n: number) =>
  `${runId}:integrate:${stage.id}${stage.iteration ? ":i" + stage.iteration : ""}:${stage.attempt}:${n}`;

export function parseIntegrateTimer(
  timerId: string,
): { stage: StageInstance; n: number } | undefined {
  const m = /:integrate:([a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)?)(?::i(\d+))?:(\d+):(\d+)$/.exec(
    timerId,
  );
  if (!m) return undefined;
  return {
    stage: { id: m[1] as string, attempt: Number(m[3]), ...(m[2] && { iteration: Number(m[2]) }) },
    n: Number(m[4]),
  };
}

/** The outbox row that merges a fanout's branches (delivered by the scheduler). */
export type IntegrateJob = { integrate: true; runId: string; timerId: string };

export const isIntegrateJob = (job: unknown): job is IntegrateJob =>
  typeof job === "object" && job !== null && (job as { integrate?: unknown }).integrate === true;

/** How often a merge that couldn't run is tried, and how long the first retry waits. */
export const INTEGRATE_TRIES = 3;
export const INTEGRATE_RETRY_MS = 30_000;

/** A command must name the exact branch scope carried by its fence. The body is untrusted. */
export function matchesBranchLease(stream: string, stage: unknown, lease: string) {
  if (!stream.startsWith("run:") || typeof stage !== "object" || !stage) return false;
  const s = stage as Partial<StageInstance>;
  if (typeof s.branch !== "string" || !BRANCH.test(s.branch)) return false;
  if (s.iteration === undefined) return lease === stream + "/" + s.branch;
  if (
    !Number.isSafeInteger(s.iteration) ||
    s.iteration < 1 ||
    typeof s.id !== "string" ||
    !/^([a-z][a-z0-9_]*)\.[a-z][a-z0-9_]*$/.test(s.id)
  )
    return false;
  return lease === stream + "/" + s.id.split(".")[0] + "/i" + s.iteration + "/" + s.branch;
}
