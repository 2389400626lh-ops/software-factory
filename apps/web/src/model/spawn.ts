/**
 * Spawned children (architecture plan §8; the `spawn.planned` event): which runs a spawn stage
 * created, what each waits on, and where each stands now. A child whose dependencies haven't
 * merged waits blocked as `waiting_on_dependency`; nobody needs to act on it.
 *
 * Pure: no I/O, no React.
 */
import type { FactoryEvent } from "@agentrail/contracts";
import type { RunState, RunSummary } from "./types.ts";

export type SpawnedChild = {
  task: string;
  title: string;
  runId: string;
  workItemId: string;
  /** Tasks whose change must merge first */
  dependsOn: string[];
  /** The spawn stage that created it */
  stage: string;
  /** Where the child stands, when the runs list has it */
  state?: RunState;
  /** The child's run, when known: its detail line */
  detail?: string;
};

/**
 * Every child a run's spawn stages planned, in the order planned, with each child's state from the
 * runs the viewer can see. `childRunIds` (the summary) adds any child the events didn't name.
 */
export function spawnedChildren(
  events: readonly FactoryEvent[],
  runs: ReadonlyMap<string, Pick<RunSummary, "state" | "statusDetail" | "title">> = new Map(),
  childRunIds: readonly string[] = [],
): SpawnedChild[] {
  const out: SpawnedChild[] = [];
  for (const e of events) {
    if (e.type !== "spawn.planned") continue;
    for (const c of e.payload.children) {
      if (out.some((x) => x.runId === c.runId)) continue;
      const run = runs.get(c.runId);
      out.push({
        task: c.task,
        title: c.title,
        runId: c.runId,
        workItemId: c.workItemId,
        dependsOn: [...c.dependsOn],
        stage: e.payload.stage.id,
        ...(run ? { state: run.state } : {}),
        ...(run?.statusDetail ? { detail: run.statusDetail } : {}),
      });
    }
  }
  for (const id of childRunIds) {
    if (out.some((x) => x.runId === id)) continue;
    const run = runs.get(id);
    out.push({
      task: id,
      title: run?.title ?? id,
      runId: id,
      workItemId: "",
      dependsOn: [],
      stage: "",
      ...(run ? { state: run.state } : {}),
      ...(run?.statusDetail ? { detail: run.statusDetail } : {}),
    });
  }
  return out;
}

/** "after api", "after api and ui": what a child waits on, by its siblings' task names. */
export function dependsText(
  child: Pick<SpawnedChild, "dependsOn">,
  all: readonly SpawnedChild[],
): string {
  if (child.dependsOn.length === 0) return "";
  const names = child.dependsOn.map((t) => {
    const sib = all.find((c) => c.task === t);
    return sib ? `“${sib.title}”` : t;
  });
  return `waits for ${names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`} to merge`;
}

/** A child blocked on its dependencies, in words: nobody is asked to do anything. */
export const WAITING_ON_DEPENDENCY =
  "Waiting for the change it depends on to merge. Nobody needs to act: it starts on its own then.";
