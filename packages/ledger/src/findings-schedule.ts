/**
 * The weekly findings schedule's window and report id (Phase 2, P2-44; architecture plan §5.12,
 * step 1). A window is the last whole week, Monday 00:00 UTC to the next Monday, and its id is
 * derived from it: one window, one report, however many times the schedule runs (a restart, a
 * retry, a second start in the same week).
 */

import type { FindingsWindow } from "./findings.ts";

const DAY_MS = 86_400_000;
export const WEEK_MS = 7 * DAY_MS;
/** 1970-01-05 00:00 UTC, the first Monday after the epoch: weeks run from Monday to Monday. */
const FIRST_MONDAY_MS = 4 * DAY_MS;

/** The start of the week (Monday 00:00 UTC) that holds `ms`. */
export function weekStartMs(ms: number): number {
  return Math.floor((ms - FIRST_MONDAY_MS) / WEEK_MS) * WEEK_MS + FIRST_MONDAY_MS;
}

/**
 * The last whole week before `nowMs`: `from` the Monday that starts it, `to` the Monday after
 * (exclusive). A week that is still running isn't reported.
 */
export function completedWeek(nowMs: number): FindingsWindow {
  const to = weekStartMs(nowMs);
  return { from: new Date(to - WEEK_MS).toISOString(), to: new Date(to).toISOString() };
}

/** `findings_<from date>_<to date>`, as the window's dates: the same window, the same id. */
export function findingsReportId(window: FindingsWindow): string {
  return `findings_${window.from.slice(0, 10)}_${window.to.slice(0, 10)}`;
}
