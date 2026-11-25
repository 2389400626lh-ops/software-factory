/**
 * Pre-run cost and duration estimation (`CostEstimator` from `@agentrail/workflow`).
 *
 * Hierarchy:
 * 1. At least `minHistoryRuns` (default 5) finished runs of the same workflow and task class:
 *    10th / 50th / 90th nearest-rank percentiles of cost and minutes, `basis: { kind: "history", runs, class }`.
 * 2. Fewer than 5 in that class: widen to all finished runs of the same workflow across classes.
 *    If at least 5, use their percentiles, `basis: { kind: "history", runs }` (no `class`).
 * 3. Fewer than 5 still: fall back to list prices times documented per-stage-kind token
 *    assumptions, with a 0.5x–2x range and `basis: { kind: "prices", note }`.
 */

import type { CostEstimate, LedgerEntry } from "@agentrail/contracts";
import type { PriceTable } from "@agentrail/harness";
import { classifyTask, percentile } from "@agentrail/ledger";
import type { CostEstimator, EstimateInput } from "@agentrail/workflow";
import {
  assumptionForStageKind,
  lookupPrice,
  PRICE_RANGE_MULTIPLIERS,
  priceTokens,
  type StageAssumption,
} from "./assumptions.ts";

const MS_PER_MINUTE = 60_000;
export const DEFAULT_MIN_HISTORY_RUNS = 5;

/** One stage's spend in a ledger entry (`LedgerEntry.byStage`, Wave 8 schema). */
export type StageUsageRecord = NonNullable<LedgerEntry["byStage"]>[number];

/**
 * A ledger entry, which may carry the per-stage breakdown. Older entries omit it; then the
 * estimate's `byStage` is allocated proportionally from stage-kind assumptions and list prices.
 */
export type LedgerEntryWithStages = LedgerEntry;

export type CostEstimatorOptions = {
  /** Model list prices in USD per million tokens, used for price fallback and stage weights. */
  readonly prices?: PriceTable;
  /** Minimum finished runs required to estimate from history. Default 5. */
  readonly minHistoryRuns?: number;
  /** Optional overrides for per-stage-kind token and minute assumptions. */
  readonly stageAssumptions?: Readonly<Record<string, StageAssumption>>;
};

function nonNegFinite(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return 0;
  return value;
}

/** Monotonically non-decreasing rounding that guards against float overflow. */
function roundNonNeg(value: number, scale: number): number {
  const safe = nonNegFinite(value);
  const scaled = safe * scale;
  if (!Number.isFinite(scaled)) return safe;
  return Math.round(scaled) / scale;
}

const roundUsd = (value: number): number => roundNonNeg(value, 1e6);
const roundMinutes = (value: number): number => roundNonNeg(value, 1e2);

function safeAdd(a: number, b: number): number {
  const sum = a + b;
  return Number.isFinite(sum) ? sum : Number.MAX_VALUE;
}

function safeMul(a: number, factor: number): number {
  const prod = a * factor;
  return Number.isFinite(prod) ? prod : a;
}

/**
 * A finished run's active agent minutes, the unit the time budget counts (policy.ts), or
 * undefined when its ledger entry has none: its wall clock includes the hours it waited for
 * people, which no budget counts, so it says nothing about the minutes a run will use.
 */
function entryMinutes(entry: LedgerEntry): number | undefined {
  const ms = entry.time.agentActiveMs;
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return undefined;
  return ms / MS_PER_MINUTE;
}

/** The minutes range over the runs that measured active time, or the stages' assumptions. */
function minutesRange(
  runs: readonly LedgerEntry[],
  baselines: readonly StageBaseline[],
): { low: number; expected: number; high: number } {
  const measured = runs.map(entryMinutes).filter((m): m is number => m !== undefined);
  if (measured.length > 0) return percentileRange(measured, roundMinutes);
  return assumedRange(
    baselines.reduce((n, b) => safeAdd(n, b.minutes), 0),
    roundMinutes,
  );
}

/** A list-price style range around an expected value (0.5x to 2x). */
function assumedRange(
  expected: number,
  round: (v: number) => number,
): { low: number; expected: number; high: number } {
  return orderedRange(
    safeMul(expected, PRICE_RANGE_MULTIPLIERS.low),
    expected,
    safeMul(expected, PRICE_RANGE_MULTIPLIERS.high),
    round,
  );
}

function entryUsd(entry: LedgerEntry): number {
  return nonNegFinite(entry.cost.usd);
}

/** Ensures a `{ low, expected, high }` range is finite, non-negative, and ordered. */
function orderedRange(
  low: number,
  expected: number,
  high: number,
  round: (v: number) => number,
): { low: number; expected: number; high: number } {
  const l = round(low);
  const e = Math.max(l, round(expected));
  const h = Math.max(e, round(high));
  return { low: l, expected: e, high: h };
}

function percentileRange(
  values: readonly number[],
  round: (v: number) => number,
): { low: number; expected: number; high: number } {
  const p10 = percentile(values, 10) ?? 0;
  const p50 = percentile(values, 50) ?? 0;
  const p90 = percentile(values, 90) ?? 0;
  return orderedRange(p10, p50, p90, round);
}

function extractStageRecords(entry: LedgerEntry): readonly StageUsageRecord[] | undefined {
  const candidate = entry.byStage;
  if (!Array.isArray(candidate) || candidate.length === 0) return undefined;
  return candidate;
}

function stageRecordMinutes(record: StageUsageRecord): number {
  if (record.activeMs !== undefined && Number.isFinite(record.activeMs) && record.activeMs >= 0) {
    return record.activeMs / MS_PER_MINUTE;
  }
  return 0;
}

type StageBaseline = {
  readonly stage: string;
  readonly kind: string;
  readonly usd: number;
  readonly minutes: number;
  readonly hasTokens: boolean;
  readonly unpricedModel?: string;
  readonly usedMedianPrice: boolean;
};

function computeStageBaselines(
  stages: EstimateInput["stages"],
  prices: PriceTable,
  stageAssumptions: Readonly<Record<string, StageAssumption>> | undefined,
): StageBaseline[] {
  return stages.map((stage) => {
    const assumption = assumptionForStageKind(stage.kind, stageAssumptions);
    const hasTokens = assumption.inputTokens > 0 || assumption.outputTokens > 0;
    if (!hasTokens) {
      return {
        stage: stage.id,
        kind: stage.kind,
        usd: 0,
        minutes: assumption.minutes,
        hasTokens: false,
        usedMedianPrice: false,
      };
    }
    const lookup = lookupPrice(prices, stage.model);
    const usd = priceTokens(assumption, lookup.price);
    return {
      stage: stage.id,
      kind: stage.kind,
      usd,
      minutes: assumption.minutes,
      hasTokens: true,
      ...(lookup.source === "none" && stage.model !== undefined
        ? { unpricedModel: stage.model }
        : {}),
      usedMedianPrice: lookup.source === "median",
    };
  });
}

function allocateProportionally(
  total: number,
  weights: readonly number[],
  fallbackMask?: readonly boolean[],
): number[] {
  if (weights.length === 0) return [];
  const safeTotal = nonNegFinite(total);
  if (safeTotal === 0) return weights.map(() => 0);

  let weightSum = 0;
  for (const w of weights) {
    weightSum = safeAdd(weightSum, nonNegFinite(w));
  }
  if (weightSum > 0 && Number.isFinite(weightSum)) {
    return weights.map((w) => safeTotal * (nonNegFinite(w) / weightSum));
  }

  if (fallbackMask) {
    const eligibleCount = fallbackMask.filter(Boolean).length;
    if (eligibleCount > 0) {
      return fallbackMask.map((eligible) => (eligible ? safeTotal / eligibleCount : 0));
    }
  }
  return weights.map(() => safeTotal / weights.length);
}

function byStageFromHistory(
  cohort: readonly LedgerEntry[],
  baselines: readonly StageBaseline[],
  expectedUsd: number,
  expectedMinutes: number,
): CostEstimate["byStage"] {
  if (baselines.length === 0) return [];

  const withStages = cohort
    .map(extractStageRecords)
    .filter((records): records is readonly StageUsageRecord[] => records !== undefined);

  if (withStages.length > 0) {
    const usdByStage = new Map<string, number[]>();
    const minByStage = new Map<string, number[]>();
    for (const records of withStages) {
      const runUsd = new Map<string, number>();
      const runMin = new Map<string, number>();
      for (const rec of records) {
        if (typeof rec.stage !== "string") continue;
        runUsd.set(rec.stage, safeAdd(runUsd.get(rec.stage) ?? 0, nonNegFinite(rec.usd)));
        runMin.set(rec.stage, safeAdd(runMin.get(rec.stage) ?? 0, stageRecordMinutes(rec)));
      }
      for (const baseline of baselines) {
        if (runUsd.has(baseline.stage)) {
          const list = usdByStage.get(baseline.stage) ?? [];
          list.push(runUsd.get(baseline.stage) ?? 0);
          usdByStage.set(baseline.stage, list);
        }
        if (runMin.has(baseline.stage)) {
          const list = minByStage.get(baseline.stage) ?? [];
          list.push(runMin.get(baseline.stage) ?? 0);
          minByStage.set(baseline.stage, list);
        }
      }
    }

    const anyMatched = baselines.some((b) => (usdByStage.get(b.stage)?.length ?? 0) > 0);
    if (anyMatched) {
      return baselines.map((b) => ({
        stage: b.stage,
        usd: roundUsd(percentile(usdByStage.get(b.stage) ?? [], 50) ?? 0),
        minutes: roundMinutes(percentile(minByStage.get(b.stage) ?? [], 50) ?? 0),
      }));
    }
  }

  const usdShares = allocateProportionally(
    expectedUsd,
    baselines.map((b) => b.usd),
    baselines.map((b) => b.hasTokens),
  );
  const minuteShares = allocateProportionally(
    expectedMinutes,
    baselines.map((b) => b.minutes),
  );

  return baselines.map((b, i) => ({
    stage: b.stage,
    usd: roundUsd(usdShares[i] ?? 0),
    minutes: roundMinutes(minuteShares[i] ?? 0),
  }));
}

function priceFallbackNote(
  workflowName: string,
  workflowRunsCount: number,
  minRuns: number,
  baselines: readonly StageBaseline[],
  pricesEmpty: boolean,
): string {
  const parts: string[] = [
    `Estimated from list prices and default per-stage token assumptions (${workflowRunsCount} of ${minRuns} finished runs available for ${workflowName}).`,
  ];
  const unpriced = [
    ...new Set(baselines.flatMap((b) => (b.unpricedModel ? [b.unpricedModel] : []))),
  ];
  if (pricesEmpty && baselines.some((b) => b.hasTokens)) {
    parts.push("No list prices configured; token cost estimated as $0.");
  } else if (unpriced.length > 0) {
    parts.push(`No list price for model(s): ${unpriced.join(", ")}.`);
  } else if (baselines.some((b) => b.usedMedianPrice)) {
    parts.push("Stages without an explicit model used the median configured list price.");
  }
  return parts.join(" ");
}

/** Creates a pure `CostEstimator` backed by historical ledger entries and a fallback `PriceTable`. */
export function costEstimator(options: CostEstimatorOptions = {}): CostEstimator {
  const prices: PriceTable = options.prices ?? {};
  const minRuns =
    options.minHistoryRuns !== undefined &&
    Number.isFinite(options.minHistoryRuns) &&
    options.minHistoryRuns >= 1
      ? Math.floor(options.minHistoryRuns)
      : DEFAULT_MIN_HISTORY_RUNS;
  const stageAssumptions = options.stageAssumptions;

  return {
    estimate(input: EstimateInput): CostEstimate {
      const baselines = computeStageBaselines(input.stages, prices, stageAssumptions);
      const workflowName = input.workflow.name;
      const finishedForWorkflow = input.history.filter(
        (entry) => entry.outcome.value !== "pending" && entry.workflow.name === workflowName,
      );

      const classified = classifyTask({
        ...(input.workItem.class === undefined ? {} : { class: input.workItem.class }),
        labels: input.workItem.labels ?? [],
      });
      const targetClass = classified.basis === "unclassified" ? undefined : classified.value;

      if (targetClass !== undefined) {
        const classRuns = finishedForWorkflow.filter(
          (entry) => entry.taskKind.value === targetClass,
        );
        if (classRuns.length >= minRuns) {
          const usd = percentileRange(classRuns.map(entryUsd), roundUsd);
          const minutes = minutesRange(classRuns, baselines);
          return {
            usd,
            minutes,
            basis: { kind: "history", runs: classRuns.length, class: targetClass },
            byStage: byStageFromHistory(classRuns, baselines, usd.expected, minutes.expected),
          };
        }
      }

      if (finishedForWorkflow.length >= minRuns) {
        const usd = percentileRange(finishedForWorkflow.map(entryUsd), roundUsd);
        const minutes = minutesRange(finishedForWorkflow, baselines);
        return {
          usd,
          minutes,
          basis: { kind: "history", runs: finishedForWorkflow.length },
          byStage: byStageFromHistory(
            finishedForWorkflow,
            baselines,
            usd.expected,
            minutes.expected,
          ),
        };
      }

      let expectedUsd = 0;
      let expectedMinutes = 0;
      for (const b of baselines) {
        expectedUsd = safeAdd(expectedUsd, b.usd);
        expectedMinutes = safeAdd(expectedMinutes, b.minutes);
      }

      const usd = orderedRange(
        safeMul(expectedUsd, PRICE_RANGE_MULTIPLIERS.low),
        expectedUsd,
        safeMul(expectedUsd, PRICE_RANGE_MULTIPLIERS.high),
        roundUsd,
      );
      const minutes = assumedRange(expectedMinutes, roundMinutes);

      return {
        usd,
        minutes,
        basis: {
          kind: "prices",
          note: priceFallbackNote(
            workflowName,
            finishedForWorkflow.length,
            minRuns,
            baselines,
            Object.keys(prices).length === 0,
          ),
        },
        byStage: baselines.map((b) => ({
          stage: b.stage,
          usd: roundUsd(b.usd),
          minutes: roundMinutes(b.minutes),
        })),
      };
    },
  };
}
