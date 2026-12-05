/**
 * Path reservations at attempt start (P2-40b; the `PathReservations` port in contract.ts,
 * architecture plan §5.8): the pure parts.
 *
 * - **Who reserves.** Only an attempt that declares paths: in Phase 2, a branch of a partitioned
 *   fanout, which reserves its partition's `paths` in the run's repository as
 *   `{ kind: "run", runId, branch }`. A plain agent stage, a branch of an unpartitioned fanout and
 *   a run with no repository reserve nothing.
 * - **When, and for how long.** The dispatcher reserves when it grants the attempt's lease, before
 *   the lease is recorded, under the lease's id as its key; renews the reservation with the lease;
 *   and releases it where the lease ends. A reservation nothing released lapses on its own, one
 *   lease length after its last renewal.
 * - **A conflict.** Another holder's live reservation overlaps: the lease is given back unrecorded
 *   and the branch waits (`reservation_conflict`). The run is `blocked` as `conflict`, with
 *   `blocked.paths` (this branch's globs that overlap) and `blocked.conflictsWith` when the other
 *   holder is a run, while its other branches go on. A timer offers the branch again when the
 *   other reservation's `expiresAt` passes, and a person's `retry` at once.
 * - **The context service down** is no conflict: the claim is refused `unavailable` and the
 *   branch stays ready, as for any infrastructure failure.
 *
 * Reservations are advisory (the context package's README): they keep parallel runs clear of each
 * other's paths, and a partition's own paths are still checked on what its branch pushed.
 */
import type { ContextReservationHolder, StageInstance } from "@agentrail/contracts";
import type { CompiledWorkflow } from "./compile.ts";
import type { PathReservationConflict } from "./contract.ts";
import { fanoutOf } from "./fanout.ts";
import { loopBranch } from "./loop.ts";
import type { RunView } from "./state.ts";

/** What a lease holds of the context domain's paths, as its record keeps it. */
export type HeldReservation = {
  reservationId: string;
  repository: string;
  holder: ContextReservationHolder;
  paths: string[];
};

/** What an attempt reserves before it starts; undefined: nothing. */
export type PathsToReserve = {
  repository: string;
  paths: string[];
  holder: ContextReservationHolder;
  /** The partition whose paths they are, for the reservation's purpose and the block's text. */
  partition: string;
};

/**
 * The paths `stage`'s attempt reserves: its partition's, for a branch of the run's partitioned
 * fanout. Undefined for every other attempt, and while the run's configuration isn't loaded.
 */
export function pathsToReserve(
  view: RunView,
  config: CompiledWorkflow | undefined,
  stage: StageInstance,
): PathsToReserve | undefined {
  const repository = view.workItem.repo;
  const f = view.fanout;
  if (!config || repository === undefined || stage.branch === undefined) return undefined;
  if (!f || f.stage.id !== stage.id || f.stage.iteration !== stage.iteration) return undefined;
  const partition = f.branches.find((b) => b.branch === stage.branch)?.partition;
  if (partition === undefined) return undefined;
  const def = fanoutOf(config.definition.spec.stages, stage.id);
  const paths = def?.partitions?.find((p) => p.id === partition)?.paths ?? [];
  if (paths.length === 0) return undefined;
  const identity = loopBranch(view.runId, stage);
  return {
    repository,
    paths: [...paths],
    holder: {
      kind: "run",
      runId: view.runId,
      branch: stage.branch,
      ...(identity && { loopBranch: identity }),
    },
    partition,
  };
}

/** The timer that offers a branch again after a path conflict: one per conflict found. */
export const conflictTimerId = (runId: string, branch: string, n: number) =>
  `${runId}:paths:${branch}:${n}`;

export function parseConflictTimer(timerId: string): { branch: string; n: number } | undefined {
  const m = /:paths:(b[1-9][0-9]*):(\d+)$/.exec(timerId);
  return m ? { branch: m[1] as string, n: Number(m[2]) } : undefined;
}

/** The longest a branch waits between two tries at its paths, whatever the other lease says. */
export const CONFLICT_RETRY_MAX_MS = 15 * 60_000;
/** The shortest: an expiry already past is tried again after this, never in a tight loop. */
export const CONFLICT_RETRY_MIN_MS = 1_000;

const sorted = (values: Iterable<string>) => [...new Set(values)].sort();

/**
 * What a conflict blocks the run with (`BlockedDetail`): this attempt's globs that overlap, the
 * other run when a run holds them (the first, when several do), and when to try again: once
 * every reservation in the way has ended by its own `expiresAt`, within the retry bounds.
 */
export function conflictBlock(
  conflicts: readonly PathReservationConflict[],
  runId: string,
  now: number,
): {
  paths: string[];
  theirs: string[];
  conflictsWith?: string;
  /** Who holds them, for the block's text: other runs by id, people by theirs. */
  holders: string[];
  retryAt: number;
} {
  const others = conflicts.filter((c) => !(c.holder.kind === "run" && c.holder.runId === runId));
  const list = others.length > 0 ? others : [...conflicts];
  const ends = list.map((c) => Date.parse(c.expiresAt)).filter((t) => Number.isFinite(t));
  const latest = ends.length > 0 ? Math.max(...ends) : now + CONFLICT_RETRY_MAX_MS;
  const run = list.find((c) => c.holder.kind === "run")?.holder;
  return {
    paths: sorted(list.flatMap((c) => c.paths.map((p) => p.mine))).slice(0, 50),
    theirs: sorted(list.flatMap((c) => c.paths.map((p) => p.theirs))).slice(0, 50),
    ...(run?.kind === "run" ? { conflictsWith: run.runId } : {}),
    holders: sorted(
      list.map((c) =>
        c.holder.kind === "run"
          ? `run ${c.holder.runId}${c.holder.branch === undefined ? "" : ` (${c.holder.branch})`}`
          : `${c.holder.id}`,
      ),
    ),
    retryAt: Math.min(Math.max(latest, now + CONFLICT_RETRY_MIN_MS), now + CONFLICT_RETRY_MAX_MS),
  };
}
