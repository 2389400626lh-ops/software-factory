/**
 * Spend deltas for the budget windows (`SpendDelta` from `@agentrail/workflow`, P2-08).
 *
 * A window sums increments, never cumulative totals: a run's `costUsd` at one instant, added to
 * its value at another, counts the first sample twice. Two sources feed the windows:
 *
 * - usage records: one per usage a run recorded (a stage attempt's `Usage`), counted once by the
 *   id of the event that recorded it;
 * - ledger entries: a finished run's total cost, of which the part its usage records don't cover
 *   becomes one residual delta. This is for runs whose usage events this node doesn't hold (an
 *   imported ledger); a run whose usage is all here contributes nothing from its entry.
 *
 * Pure. Costs that are negative, NaN or infinite count as nothing, as in `policy.ts`.
 */

import type { LedgerEntry, Usage } from "@agentrail/contracts";
import type { SpendDelta } from "@agentrail/workflow";

const MS_PER_DAY = 86_400_000;

/** What one event recorded as a run's usage. The caller supplies the groups owning the repository then. */
export type UsageRecord = {
  /** The id of the event that recorded the usage. One spend is counted once, by this id. */
  eventId: string;
  runId: string;
  workflow: string;
  repo?: string;
  groups: readonly string[];
  /** When the usage was recorded (ms since the epoch). */
  at: number;
  usage: Usage;
};

/** Returns a finite non-negative number, or 0 for negative, NaN and infinite values. */
export function nonNegUsd(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/** Keeps the first delta of each id, so a usage record that arrives twice is counted once. */
function uniqueById(deltas: readonly SpendDelta[]): SpendDelta[] {
  const seen = new Set<string>();
  const out: SpendDelta[] = [];
  for (const delta of deltas) {
    if (seen.has(delta.id)) continue;
    seen.add(delta.id);
    out.push(delta);
  }
  return out;
}

/** One delta per distinct usage event: the usage records' spend. */
export function usageSpendDeltas(records: readonly UsageRecord[]): SpendDelta[] {
  return uniqueById(
    records.map(
      (record): SpendDelta => ({
        id: record.eventId,
        runId: record.runId,
        workflow: record.workflow,
        ...(record.repo === undefined ? {} : { repo: record.repo }),
        groups: [...record.groups],
        usd: nonNegUsd(record.usage.costUsd),
        at: record.at,
      }),
    ),
  );
}

/**
 * The spend of finished ledger entries that `usage` doesn't already account for.
 *
 * For each finished entry (one per id, the highest version), the residual is its run's cost less
 * the usage deltas the same run has in `usage`. A positive residual becomes one delta, id
 * `ledger:<entry id>`, at `finishedAt`, in the groups `groupsOf` gives its repository. A residual
 * of zero, or less, adds nothing. Pending entries add nothing: their spend is still arriving as
 * usage records.
 */
export function ledgerSpendDeltas(
  entries: readonly LedgerEntry[],
  usage: readonly SpendDelta[],
  groupsOf: (repo: string | undefined) => readonly string[],
): SpendDelta[] {
  const latest = new Map<string, LedgerEntry>();
  for (const entry of entries) {
    const held = latest.get(entry.id);
    if (held === undefined || entry.version > held.version) latest.set(entry.id, entry);
  }

  const coveredUsd = new Map<string, number>();
  for (const delta of uniqueById(usage)) {
    coveredUsd.set(delta.runId, (coveredUsd.get(delta.runId) ?? 0) + delta.usd);
  }

  const out: SpendDelta[] = [];
  for (const entry of latest.values()) {
    if (entry.outcome.value === "pending" || entry.finishedAt === undefined) continue;
    const at = Date.parse(entry.finishedAt);
    if (Number.isNaN(at)) continue;
    const residual = nonNegUsd(entry.cost.usd - (coveredUsd.get(entry.runId) ?? 0));
    if (residual <= 0) continue;
    const repo = entry.workItem.repo;
    out.push({
      id: `ledger:${entry.id}`,
      runId: entry.runId,
      workflow: entry.workflow.name,
      ...(repo === undefined ? {} : { repo }),
      groups: [...groupsOf(repo)],
      usd: residual,
      at,
    });
  }
  return out;
}

/**
 * Every spend delta the windows should see: the usage records' deltas, then the residuals of the
 * ledger entries they don't cover. Each id appears once.
 */
export function spendDeltas(input: {
  usage: readonly UsageRecord[];
  ledger?: readonly LedgerEntry[];
  groupsOf: (repo: string | undefined) => readonly string[];
}): SpendDelta[] {
  const fromUsage = usageSpendDeltas(input.usage);
  const fromLedger = ledgerSpendDeltas(input.ledger ?? [], fromUsage, input.groupsOf);
  return uniqueById([...fromUsage, ...fromLedger]);
}

/** A UTC calendar window: `start` inclusive, `end` exclusive, both ms since the epoch. */
export type UtcWindow = { start: number; end: number };

/** The UTC day containing `now`. */
export function utcDayWindow(now: number): UtcWindow {
  const start = Math.floor(now / MS_PER_DAY) * MS_PER_DAY;
  return { start, end: start + MS_PER_DAY };
}

/** The UTC calendar month containing `now`. */
export function utcMonthWindow(now: number): UtcWindow {
  const date = new Date(now);
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  return { start: Date.UTC(year, month, 1), end: Date.UTC(year, month + 1, 1) };
}
