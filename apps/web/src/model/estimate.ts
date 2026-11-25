/**
 * The cost estimate in words: a range with its most likely value, where the numbers come from,
 * and how a run's spend compares. The estimate is a range on purpose; nothing here turns it into
 * one number.
 */
import type { CostEstimate } from "@agentrail/contracts";

type Range = { low: number; expected: number; high: number };

const usd = (n: number): string => `$${n.toFixed(2)}`;
const mins = (n: number): string =>
  n >= 90 ? `${(n / 60).toFixed(1).replace(/\.0$/, "")} h` : `${Math.round(n)} min`;

export const costRange = (r: Range): string => `${usd(r.low)} to ${usd(r.high)}`;
export const timeRange = (r: Range): string => `${mins(r.low)} to ${mins(r.high)}`;
export const likelyCost = (r: Range): string => usd(r.expected);
export const likelyTime = (r: Range): string => mins(r.expected);

/** Where the numbers come from, in one sentence. */
export function basisText(basis: CostEstimate["basis"]): string {
  if (basis.kind === "prices") return `From list prices, not from past runs. ${basis.note}`;
  const what = basis.class ? `${basis.class} ` : "";
  return `From ${basis.runs} finished ${what}${basis.runs === 1 ? "run" : "runs"} of this workflow`;
}

export type SpendCheck = { state: "under" | "within" | "over"; text: string };

/** A run's spend against what was estimated before it started. */
export function spendAgainst(spentUsd: number, estimate: CostEstimate): SpendCheck {
  const { low, high } = estimate.usd;
  if (spentUsd > high)
    return {
      state: "over",
      text: `${usd(spentUsd)} spent: over the estimate's upper end (${usd(high)})`,
    };
  if (spentUsd < low)
    return {
      state: "under",
      text: `${usd(spentUsd)} spent so far, estimated ${costRange(estimate.usd)}`,
    };
  return {
    state: "within",
    text: `${usd(spentUsd)} spent, within the estimate (${costRange(estimate.usd)})`,
  };
}
