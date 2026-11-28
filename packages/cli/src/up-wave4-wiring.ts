/**
 * Small pieces of `factory up`'s Wave 4 wiring (P2-49), kept here so `up-agents.ts` only calls
 * them:
 *
 * - `partitionPaths`: the context prompt's `pathsFor` (P2-F74). A fanout branch's partition paths,
 *   read from the run as the coordinator holds it (`pathsToReserve`, the same paths the branch's
 *   path reservation takes), else none. The `fanout_partition` input the request carries is the
 *   same partition rendered as Markdown for the agent; reading the run's compiled workflow gives
 *   its globs exactly, with no parsing of agent-facing text.
 * - `previewRange`: the `--preview-ports` range as the dispatcher takes it (`previewsOn`), or
 *   undefined for the default (`PREVIEW_PORTS`), which the dispatcher already has.
 *
 * Seeds (`seedsFor`): no contract names a work item's seed context records today (P2-R2 L6
 * dropped the work item parameters), so `factory up` passes none.
 */
import {
  type AgentStageRequest,
  type CompiledWorkflow,
  PREVIEW_PORTS,
  pathsToReserve,
  type RunView,
} from "@agentrail/workflow";

/** What `partitionPaths` reads: the run's view and its compiled workflow (the engine's). */
export type RunLookup = {
  view(runId: string): Promise<RunView | null | undefined>;
  config(digest: string): CompiledWorkflow | undefined;
};

/**
 * `pathsFor` for `wireContextPrompt`: the partition paths of the fanout branch the request is
 * for, or undefined (a plain stage, an unpartitioned fanout, a run it can't read).
 */
export function partitionPaths(
  lookup: RunLookup,
): (request: AgentStageRequest) => Promise<readonly string[] | undefined> {
  return async (request) => {
    if (request.stage.branch === undefined) return undefined;
    const view = await lookup.view(request.runId);
    if (!view) return undefined;
    return pathsToReserve(view, lookup.config(view.configDigest), request.stage)?.paths;
  };
}

/**
 * The preview range `--preview-ports` names, for `previewsOn`; undefined when it is absent or the
 * default. `wirePreviews` has already refused a range that isn't one by the time this is asked.
 */
export function previewRange(
  given: string | undefined,
): { first: number; last: number } | undefined {
  if (given === undefined) return undefined;
  const m = /^(\d{1,5})(?:-(\d{1,5}))?$/.exec(given);
  if (!m) return undefined;
  const first = Number(m[1]);
  const last = Number(m[2] ?? m[1]);
  if (first < 1024 || last > 65535 || last < first) return undefined;
  if (first === PREVIEW_PORTS.first && last === PREVIEW_PORTS.last) return undefined;
  return { first, last };
}
