/**
 * Insights (docs/architecture-plan.md §5.10 item 7) over the run ledger. Every number comes from
 * `@agentrail/ledger`'s pure functions, so the server, the CLI and this screen never disagree;
 * this module only cuts the ledger into weeks and words the results for people.
 *
 * Names and units are the ledger's (P1-04's mapping from the web prototype): `accepted_untouched`
 * (was merged_untouched), `accepted_after_edits`, `rejected` (was closed), `abandoned` (was
 * no_op), `reverted`, the new `pending`; times in milliseconds (were minutes).
 *
 * The import is the ledger's `insights.ts` file itself, not the package index: the index also
 * exports JSONL import, which validates with Ajv and every v1beta1 schema (about 300 kB in the
 * bundle). insights.ts imports types only.
 */
import type { LedgerEntry, LedgerOutcomeValue } from "@agentrail/contracts";
import { type Insights, insights, type KindInsights, summarize } from "@agentrail/ledger/insights";

export type {
  FingerprintInsight,
  FlakyInsight,
  Insights,
  KindInsights,
} from "@agentrail/ledger/insights";
export {
  entryTime,
  insights,
  inWindow,
  percentile,
} from "@agentrail/ledger/insights";

const DAY = 24 * 3600_000;
const WEEK = 7 * DAY;

/**
 * Insights by group (Wave 4): the entries whose run's repository one of `groups` owned when it
 * finished (`LedgerEntry.groups`), as the ledger route's `group` parameter keeps them. An entry
 * owned by two groups counts in each; no group asked keeps every entry. An entry without `groups`
 * (solo mode, or written before Wave 4) belongs to no group.
 */
export function entriesInGroups<T extends Pick<LedgerEntry, "groups">>(
  entries: readonly T[],
  groups: readonly string[] | undefined,
): T[] {
  if (!groups || groups.length === 0) return [...entries];
  const want = new Set(groups);
  return entries.filter((e) => (e.groups ?? []).some((g) => want.has(g)));
}

/** One week of the ledger: [from, to), RFC 3339. */
export type WeekWindow = { label: string; from: string; to: string };

/**
 * The last `count` seven-day windows ending at `now` (exclusive), oldest first. Labels count
 * back from this week ("this week", "1 wk ago", …), so they read the same on any day.
 */
export function weekWindows(now: number, count: number): WeekWindow[] {
  return Array.from({ length: count }, (_, i) => {
    const back = count - 1 - i;
    return {
      label: back === 0 ? "this week" : `${back} wk ago`,
      from: new Date(now - (back + 1) * WEEK).toISOString(),
      to: new Date(now - back * WEEK).toISOString(),
    };
  });
}

/**
 * The end of the newest window: the clock, or just after the newest entry if the clock is behind
 * it (a laptop clock that lags the server's, or fixtures generated a moment ahead).
 */
export function ledgerNow(entries: readonly LedgerEntry[], clock: number): number {
  const newest = Math.max(...entries.map((e) => Date.parse(e.finishedAt ?? e.updatedAt)));
  return Number.isFinite(newest) ? Math.max(clock, newest + 1) : clock;
}

/** Weeks back to the oldest entry, at least 1 and at most `max`. */
export function weeksCovered(entries: readonly LedgerEntry[], now: number, max = 8): number {
  const oldest = Math.min(...entries.map((e) => Date.parse(e.finishedAt ?? e.updatedAt)));
  if (!Number.isFinite(oldest)) return 1;
  return Math.min(max, Math.max(1, Math.ceil((now - oldest) / WEEK)));
}

/** The ledger's totals per week; a week with no entries is null (a gap, not a zero). */
export function weeklyTotals(
  entries: readonly LedgerEntry[],
  windows: readonly WeekWindow[],
): (KindInsights | null)[] {
  return windows.map((w) => {
    const of = insights(entries, { from: w.from, to: w.to });
    return of.totals.runs === 0 ? null : of.totals;
  });
}

/** One number per week from the weekly totals, null where the week or the number is missing. */
export function series(
  weeks: readonly (KindInsights | null)[],
  pick: (k: KindInsights) => number | null,
): (number | null)[] {
  return weeks.map((k) => (k === null ? null : pick(k)));
}

/** Everything the Insights screen shows, over the last `weeks` weeks. */
export type InsightsView = {
  windows: WeekWindow[];
  weekly: (KindInsights | null)[];
  /** The whole span: totals, per kind, fingerprints, flaky tests. */
  span: Insights;
  /** This week only. */
  current: KindInsights;
};

export function insightsView(
  entries: readonly LedgerEntry[],
  now: number,
  weeks = weeksCovered(entries, now),
): InsightsView {
  const windows = weekWindows(now, weeks);
  const first = windows[0] as WeekWindow;
  const last = windows.at(-1) as WeekWindow;
  const span = insights(entries, { from: first.from, to: last.to });
  const current = insights(entries, { from: last.from, to: last.to }).totals;
  return { windows, weekly: weeklyTotals(entries, windows), span, current };
}

/** Totals for an empty window, for screens that need a value. */
export const emptyTotals = (): KindInsights => summarize("*", []);

export const OUTCOME_LABEL: Record<LedgerOutcomeValue, string> = {
  accepted_untouched: "accepted untouched",
  accepted_after_edits: "accepted after edits",
  rejected: "rejected",
  abandoned: "abandoned",
  reverted: "reverted",
  pending: "pending",
};

/** Milliseconds as minutes, for `minutes()` in lib/format. */
export const toMinutes = (ms: number | null): number | null =>
  ms === null ? null : Math.round(ms / 60_000);

/** Percent change from the second-to-last to the last value, for the stat cards. */
export function pctChange(values: readonly (number | null)[]): number | undefined {
  const [prev, last] = values.slice(-2);
  if (prev == null || last == null || prev === 0) return undefined;
  return +((100 * (last - prev)) / prev).toFixed(1);
}
