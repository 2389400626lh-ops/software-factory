import type { LedgerEntry } from "@agentrail/contracts";
import type { MetaPins } from "./promotion.ts";

/** Coordinator joins real decided ledger outcomes to the admission pin. */
export interface PinnedOutcome {
  pin: string;
  entry: LedgerEntry;
}
function cohort(rows: readonly PinnedOutcome[], pin: string, count: number, preceding = false) {
  const runs = rows
    .filter((r) => r.pin === pin)
    .map((r) => r.entry)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.runId.localeCompare(b.runId));
  const selected = preceding ? runs.slice(-count) : runs.slice(0, count);
  if (
    selected.length !== count ||
    new Set(selected.map((r) => r.runId)).size !== count ||
    selected.some(
      (r) =>
        r.outcome.value === "pending" ||
        r.time.humanReviewMs === undefined ||
        !Number.isFinite(r.time.humanReviewMs) ||
        r.time.humanReviewMs < 0 ||
        r.cost.usd < 0 ||
        !Number.isFinite(r.cost.usd),
    )
  )
    return null;
  return {
    acceptance: selected.filter((r) => r.outcome.value.startsWith("accepted_")).length / count,
    revertRate: selected.filter((r) => r.outcome.value === "reverted").length / count,
    cost: selected.reduce((s, r) => s + r.cost.usd, 0) / count,
    reviewMs: selected.reduce((s, r) => s + (r.time.humanReviewMs ?? 0), 0) / count,
  };
}

/** The baseline window is frozen at approval. The candidate cohort comprises the
 * first N newly admitted runs. An incomplete window keeps the check pending. */
export function monitorMetaRollout(
  pins: MetaPins,
  baseline: readonly PinnedOutcome[],
  subsequent: readonly PinnedOutcome[],
  count = 30,
) {
  if (!Number.isSafeInteger(count) || count < 1) return { status: "pending" as const };
  const before = cohort(baseline, pins.baseline, count, true),
    after = cohort(subsequent, pins.candidate, count);
  if (!before || !after) return { status: "pending" as const };
  if (
    after.acceptance < before.acceptance ||
    after.revertRate > before.revertRate ||
    after.cost > before.cost ||
    after.reviewMs > before.reviewMs
  )
    return {
      status: "regressed" as const,
      revert: {
        diff: pins.diff,
        from: pins.candidate,
        to: pins.baseline,
        requires: "factory-codeowners" as const,
      },
      before,
      after,
    };
  return { status: "pass" as const, before, after };
}
