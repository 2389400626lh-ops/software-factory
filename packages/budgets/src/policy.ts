/**
 * Run budget enforcement math (`BudgetPolicy` from `@agentrail/workflow`).
 *
 * Pure, total, and exact on boundaries: a run whose spend or elapsed wall-clock time is at or
 * above its limit (`>=`) has reached it. When both cost and time limits are reached together,
 * `"cost"` is reported first.
 */

import type { Limits, Usage } from "@agentrail/contracts";
import type { BudgetPolicy, BudgetStatus } from "@agentrail/workflow";

const MS_PER_MINUTE = 60_000;
const MS_PER_HOUR = 3_600_000;

/** Returns a finite non-negative number, or 0 for negative/NaN/infinite values. */
function nonNegFinite(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return 0;
  return value;
}

/** Returns a finite non-negative limit value, or undefined if unset or non-finite. */
function resolveNonNegLimit(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isFinite(value)) return undefined;
  return Math.max(0, value);
}

/**
 * Resolves the wall-clock limit in milliseconds from `Limits`.
 *
 * Config schemas allow `max_minutes` or `max_hours`, not both; if both are present anyway, the
 * stricter (smaller) limit applies so the function remains total.
 */
export function resolveLimitMs(limits: Limits): number | undefined {
  const minutes = resolveNonNegLimit(limits.max_minutes);
  const hours = resolveNonNegLimit(limits.max_hours);
  const minutesMs = minutes === undefined ? undefined : minutes * MS_PER_MINUTE;
  const hoursMs = hours === undefined ? undefined : hours * MS_PER_HOUR;

  if (minutesMs !== undefined && hoursMs !== undefined) {
    return Math.min(minutesMs, hoursMs);
  }
  return minutesMs ?? hoursMs;
}

/** Resolves the cost limit in USD from `Limits`. */
export function resolveLimitUsd(limits: Limits): number | undefined {
  return resolveNonNegLimit(limits.max_cost_usd);
}

/** Sums non-negative finite `costUsd` across usage records. */
function sumSpentUsd(spent: readonly Usage[]): number {
  let total = 0;
  for (const item of spent) {
    const cost = nonNegFinite(item.costUsd);
    const next = total + cost;
    total = Number.isFinite(next) ? next : Number.MAX_VALUE;
  }
  return total;
}

/** Computes non-negative elapsed milliseconds between `startedAt` and `now`. */
function computeElapsedMs(startedAt: number, now: number): number {
  if (!Number.isFinite(startedAt) || !Number.isFinite(now)) return 0;
  const diff = now - startedAt;
  if (!Number.isFinite(diff) || diff <= 0) return 0;
  return diff;
}

/**
 * Creates the standard `BudgetPolicy`.
 *
 * - `status(limits, spent, startedAt, now)` sums spend and elapsed wall-clock time and reports
 *   `"cost"` or `"time"` in `exceeded` when a limit is reached (`spentUsd >= limitUsd` or
 *   `elapsedMs >= limitMs`).
 * - `remaining(limits, status)` returns what one attempt may still spend (`maxCostUsd` and/or
 *   `maxMinutes`). When `status` already carries a run-level limit and `limits` carries a tighter
 *   per-stage cap, the smaller of the run's remaining budget and the stage's cap is returned.
 */
export function budgetPolicy(): BudgetPolicy {
  return {
    status(limits: Limits, spent: Usage[], startedAt: number, now: number): BudgetStatus {
      const spentUsd = sumSpentUsd(spent);
      const elapsedMs = computeElapsedMs(startedAt, now);
      const limitUsd = resolveLimitUsd(limits);
      const limitMs = resolveLimitMs(limits);

      let exceeded: "cost" | "time" | undefined;
      if (limitUsd !== undefined && spentUsd >= limitUsd) {
        exceeded = "cost";
      } else if (limitMs !== undefined && elapsedMs >= limitMs) {
        exceeded = "time";
      }

      return {
        spentUsd,
        ...(limitUsd === undefined ? {} : { limitUsd }),
        elapsedMs,
        ...(limitMs === undefined ? {} : { limitMs }),
        ...(exceeded === undefined ? {} : { exceeded }),
      };
    },

    remaining(limits: Limits, status: BudgetStatus): { maxCostUsd?: number; maxMinutes?: number } {
      const spentUsd = nonNegFinite(status.spentUsd);
      const elapsedMs = nonNegFinite(status.elapsedMs);
      const limitsUsd = resolveLimitUsd(limits);
      const statusLimitUsd = resolveNonNegLimit(status.limitUsd);
      const limitsMs = resolveLimitMs(limits);
      const statusLimitMs = resolveNonNegLimit(status.limitMs);

      let maxCostUsd: number | undefined;
      if (statusLimitUsd !== undefined && limitsUsd !== undefined) {
        maxCostUsd = Math.min(Math.max(0, statusLimitUsd - spentUsd), limitsUsd);
      } else if (statusLimitUsd !== undefined) {
        maxCostUsd = Math.max(0, statusLimitUsd - spentUsd);
      } else if (limitsUsd !== undefined) {
        maxCostUsd = Math.max(0, limitsUsd - spentUsd);
      }

      let remainingMs: number | undefined;
      if (statusLimitMs !== undefined && limitsMs !== undefined) {
        remainingMs = Math.min(Math.max(0, statusLimitMs - elapsedMs), limitsMs);
      } else if (statusLimitMs !== undefined) {
        remainingMs = Math.max(0, statusLimitMs - elapsedMs);
      } else if (limitsMs !== undefined) {
        remainingMs = Math.max(0, limitsMs - elapsedMs);
      }

      const maxMinutes = remainingMs === undefined ? undefined : remainingMs / MS_PER_MINUTE;

      return {
        ...(maxCostUsd === undefined ? {} : { maxCostUsd }),
        ...(maxMinutes === undefined ? {} : { maxMinutes }),
      };
    },
  };
}
