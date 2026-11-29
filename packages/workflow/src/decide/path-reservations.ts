import { conflictTimerId } from "../reservations.ts";
import type { RunCommand } from "./commands.ts";
import { DAY, type DecisionContext, emit, iso, refuse } from "./context.ts";
import { branchIn, liveFanout } from "./fanout-state.ts";
import { block, setTimer } from "./status.ts";

const RUN_ID = /^r_[A-Za-z0-9]{1,40}$/;

/**
 * A branch's partition's paths are held by someone else (P2-40b): the branch waits and the run is
 * `blocked` as `conflict`, naming the paths and, when a run holds them, that run. The fanout stays
 * the run's position, so its other branches go on. A timer offers the branch again when the
 * reservations in its way end; found in the way again, only the timer is set anew, and the block
 * and its deadline stay as they are.
 */
export function onReservationConflict(
  m: DecisionContext,
  cmd: Extract<RunCommand, { type: "reservation_conflict" }>,
) {
  const at = branchIn(m, cmd.stage);
  // Leased, waiting already, settled, or no longer the run's: nothing waits on this.
  if (at?.b.phase !== "ready") return;
  const { b, def } = at;
  const paths = (Array.isArray(cmd.paths) ? cmd.paths : [])
    .filter((p): p is string => typeof p === "string" && p !== "")
    .slice(0, 50);
  const own = def.partitions?.find((p) => p.id === b.partition)?.paths ?? [];
  const mine = paths.length > 0 ? paths : own.slice(0, 50);
  const other =
    typeof cmd.conflictsWith === "string" &&
    RUN_ID.test(cmd.conflictsWith) &&
    cmd.conflictsWith !== m.s.runId
      ? cmd.conflictsWith
      : undefined;
  const retryAt = Number.isFinite(cmd.retryAt) ? Math.max(cmd.retryAt, m.now + 1) : m.now + DAY;
  const known = b.conflict;
  const same =
    m.s.status === "blocked" &&
    m.s.reason === "conflict" &&
    known !== undefined &&
    known.conflictsWith === other &&
    known.paths.length === mine.length &&
    known.paths.every((p, i) => p === mine[i]);
  if (!same && mine.length > 0) {
    const holders = (Array.isArray(cmd.holders) ? cmd.holders : [])
      .filter((h): h is string => typeof h === "string" && h !== "")
      .slice(0, 3);
    const who = holders.length > 0 ? holders.join(", ") : "another holder";
    const shown = `${mine.slice(0, 3).join(", ")}${mine.length > 3 ? ` and ${mine.length - 3} more` : ""}`;
    block(
      m,
      "conflict",
      `${def.id}'s branch ${b.branch}${b.partition === undefined ? "" : ` (partition ${b.partition})`} reserves ${shown}, which ${who} holds until ${iso(retryAt)}. It is tried again then; retry tries it now.`.slice(
        0,
        500,
      ),
      { stage: cmd.stage, blocked: { paths: mine, ...(other ? { conflictsWith: other } : {}) } },
    );
  }
  setTimer(m, conflictTimerId(m.s.runId, b.branch, m.s.timerSeq + 1), "wait", retryAt, {
    stage: cmd.stage,
  });
}

/**
 * A person's retry of a run whose branch waits on someone else's paths (P2-40b): each waiting
 * branch is offered again now. The run stays `blocked` until one is granted its lease, which
 * takes its reservation first. False: the run waits on no path conflict.
 */
export function retryPaths(m: DecisionContext): boolean {
  const live = liveFanout(m);
  if (!live || m.s.status !== "blocked" || m.s.reason !== "conflict") return false;
  const waiting = live.f.branches.filter((b) => b.phase === "blocked" && b.conflict?.timer);
  if (waiting.length === 0)
    refuse("not_applicable", "The run's branches are already being offered to workers again.");
  for (const b of waiting)
    emit(m, "timer.canceled", { timerId: b.conflict?.timer, reason: "retry" });
  return true;
}
