/**
 * Insights (docs/architecture-plan.md §5.10 item 7) over ledger outcomes. Pure, so the Phase 1
 * server can compute the same numbers and the UI can show them without disagreeing.
 */

export type Outcome = "merged_untouched" | "merged_after_edits" | "closed" | "reverted" | "no_op";

export type LedgerOutcome = {
  runId: string;
  template: string;
  /** The kind of task, e.g. "bugfix", "deps", "docs", "perf" */
  taskKind: string;
  week: number;
  costUsd: number;
  outcome: Outcome;
  /** Who approved: a person, or auto mode (§5.5 earned autonomy) */
  approvedBy: "human" | "auto" | "none";
  /** Minutes from awaiting_approval to the decision; undefined when nobody had to decide */
  approvalLatencyMin?: number;
  reviewMinutes: number;
};

export const isAccepted = (o: Outcome): boolean =>
  o === "merged_untouched" || o === "merged_after_edits";

/**
 * Cost per accepted outcome: all spend (including runs that didn't land) divided by the runs
 * that were accepted. Failed work is part of the price of the accepted work.
 */
export function costPerAccepted(rows: readonly LedgerOutcome[]): number | null {
  const accepted = rows.filter((r) => isAccepted(r.outcome)).length;
  if (accepted === 0) return null;
  const spend = rows.reduce((s, r) => s + r.costUsd, 0);
  return spend / accepted;
}

export function costPerAcceptedByKind(
  rows: readonly LedgerOutcome[],
): { kind: string; value: number | null; runs: number }[] {
  const kinds = [...new Set(rows.map((r) => r.taskKind))].sort();
  return kinds.map((kind) => {
    const of = rows.filter((r) => r.taskKind === kind);
    return { kind, value: costPerAccepted(of), runs: of.length };
  });
}

/** Share of decided approvals that auto mode made, in percent. */
export function autonomyPercent(rows: readonly LedgerOutcome[]): number | null {
  const decided = rows.filter((r) => r.approvedBy !== "none");
  if (decided.length === 0) return null;
  return (100 * decided.filter((r) => r.approvedBy === "auto").length) / decided.length;
}

/** Nearest-rank percentile; p in 0–100. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))] ?? null;
}

export function approvalLatency(rows: readonly LedgerOutcome[]): {
  p50: number | null;
  p90: number | null;
} {
  const v = rows
    .filter((r) => r.approvedBy === "human" && r.approvalLatencyMin !== undefined)
    .map((r) => r.approvalLatencyMin as number);
  return { p50: percentile(v, 50), p90: percentile(v, 90) };
}

export function acceptance(rows: readonly LedgerOutcome[]): {
  untouched: number;
  afterEdits: number;
  reverted: number;
} | null {
  const landed = rows.filter((r) => isAccepted(r.outcome) || r.outcome === "reverted");
  if (landed.length === 0) return null;
  const pct = (o: Outcome) => (100 * landed.filter((r) => r.outcome === o).length) / landed.length;
  return {
    untouched: pct("merged_untouched"),
    afterEdits: pct("merged_after_edits"),
    reverted: pct("reverted"),
  };
}

/** One value per week, for the sparklines: weeks with no data are null, not zero. */
export function weekly<T>(
  rows: readonly LedgerOutcome[],
  weeks: readonly number[],
  f: (rows: LedgerOutcome[]) => T | null,
): (T | null)[] {
  return weeks.map((w) => {
    const of = rows.filter((r) => r.week === w);
    return of.length === 0 ? null : f(of);
  });
}
