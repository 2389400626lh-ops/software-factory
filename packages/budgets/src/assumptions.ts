/**
 * Documented per-stage-kind token and duration assumptions used when a workflow has fewer than 5
 * finished runs in history and falls back to list prices, as well as proportional weighting when
 * historical ledger entries do not carry per-stage breakdowns.
 */

import type { PriceTable } from "@agentrail/harness";

export type StageAssumption = {
  /** Assumed input tokens consumed by one execution of this stage kind. */
  readonly inputTokens: number;
  /** Assumed output tokens produced by one execution of this stage kind. */
  readonly outputTokens: number;
  /** Assumed active duration in minutes for one execution of this stage kind. */
  readonly minutes: number;
};

/**
 * Default per-stage-kind assumptions for price-based estimates.
 *
 * - `agent`: one agent stage (triage, plan, or implement) averages ~150k input tokens, 6k output
 *   tokens, and 8 minutes of active work.
 * - `gate`: deterministic verification pass (no LLM tokens; ~2 minutes).
 * - `approval`: waits on people (0 LLM tokens, 0 active machine minutes).
 * - `effect`: deterministic forge/external action (0 LLM tokens, ~0.5 minutes).
 * - `verify_live`: post-effect observation checks (0 LLM tokens, ~5 minutes).
 * - `spawn`: starts a child workflow (0 LLM tokens, ~0.5 minutes).
 * - `wait`: waits for timer/condition (0 LLM tokens, ~1 minute).
 * - `fanout`: parallel agent branches (~3x single agent tokens, ~12 minutes wall time).
 * - `loop`: repeated iterations (~3x single agent tokens, ~20 minutes).
 */
export const DEFAULT_STAGE_ASSUMPTIONS: Readonly<Record<string, StageAssumption>> = Object.freeze({
  agent: { inputTokens: 150_000, outputTokens: 6_000, minutes: 8 },
  gate: { inputTokens: 0, outputTokens: 0, minutes: 2 },
  approval: { inputTokens: 0, outputTokens: 0, minutes: 0 },
  effect: { inputTokens: 0, outputTokens: 0, minutes: 0.5 },
  verify_live: { inputTokens: 0, outputTokens: 0, minutes: 5 },
  spawn: { inputTokens: 0, outputTokens: 0, minutes: 0.5 },
  wait: { inputTokens: 0, outputTokens: 0, minutes: 1 },
  fanout: { inputTokens: 450_000, outputTokens: 18_000, minutes: 12 },
  loop: { inputTokens: 450_000, outputTokens: 18_000, minutes: 20 },
});

/** Fallback assumption for an unrecognized stage kind. */
export const UNKNOWN_STAGE_ASSUMPTION: StageAssumption = Object.freeze({
  inputTokens: 0,
  outputTokens: 0,
  minutes: 1,
});

/** Uncertainty multipliers around the price-based expected estimate (`low = 0.5x`, `high = 2x`). */
export const PRICE_RANGE_MULTIPLIERS = Object.freeze({
  low: 0.5,
  high: 2,
});

export type PriceEntry = PriceTable[string];

export type PriceLookupResult = {
  readonly price?: PriceEntry;
  readonly source: "exact" | "wildcard" | "median" | "none";
};

function sanitizePrice(entry: PriceEntry | undefined): PriceEntry | undefined {
  if (!entry) return undefined;
  const inputPerMTok =
    Number.isFinite(entry.inputPerMTok) && entry.inputPerMTok >= 0 ? entry.inputPerMTok : 0;
  const outputPerMTok =
    Number.isFinite(entry.outputPerMTok) && entry.outputPerMTok >= 0 ? entry.outputPerMTok : 0;
  return {
    inputPerMTok,
    outputPerMTok,
    ...(entry.cacheReadPerMTok !== undefined &&
    Number.isFinite(entry.cacheReadPerMTok) &&
    entry.cacheReadPerMTok >= 0
      ? { cacheReadPerMTok: entry.cacheReadPerMTok }
      : {}),
    ...(entry.cacheWritePerMTok !== undefined &&
    Number.isFinite(entry.cacheWritePerMTok) &&
    entry.cacheWritePerMTok >= 0
      ? { cacheWritePerMTok: entry.cacheWritePerMTok }
      : {}),
  };
}

function medianNumber(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)] ?? 0;
}

function medianPrice(prices: PriceTable): PriceEntry | undefined {
  const entries = Object.values(prices)
    .map(sanitizePrice)
    .filter((entry): entry is PriceEntry => entry !== undefined);
  if (entries.length === 0) return undefined;
  return {
    inputPerMTok: medianNumber(entries.map((e) => e.inputPerMTok)),
    outputPerMTok: medianNumber(entries.map((e) => e.outputPerMTok)),
  };
}

function matchWildcard(prices: PriceTable, candidate: string): PriceEntry | undefined {
  let bestPrefixLen = 0;
  let best: PriceEntry | undefined;
  for (const [pattern, entry] of Object.entries(prices)) {
    if (!pattern.endsWith("*")) continue;
    const prefix = pattern.slice(0, -1);
    if (prefix.length === 0) continue;
    if (candidate.startsWith(prefix) && prefix.length > bestPrefixLen) {
      bestPrefixLen = prefix.length;
      best = entry;
    }
  }
  return sanitizePrice(best);
}

function matchVendorWildcard(prices: PriceTable, bareModel: string): PriceEntry | undefined {
  let bestPrefixLen = -1;
  let matches: PriceEntry[] = [];
  for (const [pattern, entry] of Object.entries(prices)) {
    if (!pattern.endsWith("*")) continue;
    const slash = pattern.indexOf("/");
    if (slash < 0) continue;
    const modelPrefix = pattern.slice(slash + 1, -1);
    if (modelPrefix.length === 0) continue;
    if (!bareModel.startsWith(modelPrefix)) continue;
    if (modelPrefix.length > bestPrefixLen) {
      bestPrefixLen = modelPrefix.length;
      matches = [entry];
    } else if (modelPrefix.length === bestPrefixLen) {
      matches.push(entry);
    }
  }
  return matches.length === 1 ? sanitizePrice(matches[0]) : undefined;
}

/**
 * Looks up list prices for a model in a `PriceTable`.
 *
 * Resolution order:
 * 1. Exact key match on `model` (e.g. `"anthropic/claude-opus-5-5"`).
 * 2. Exact key match on the bare model name after `/` (e.g. `"claude-opus-5-5"`).
 * 3. When `model` has no `/`, a unique `vendor/${model}` exact match.
 * 4. Longest prefix wildcard (`"anthropic/claude-*"`, `"anthropic/*"`, `"claude-*"`, `"*"`)
 *    against full or bare model, or a unique `vendor/prefix*` match for a bare model.
 * 5. When `model` is omitted, the median price across `prices` (so stages without an explicit
 *    model still reflect the configured table).
 * 6. Otherwise `source: "none"`.
 */
export function lookupPrice(prices: PriceTable, model: string | undefined): PriceLookupResult {
  if (model !== undefined && model.trim() !== "") {
    if (Object.hasOwn(prices, model)) {
      const exact = sanitizePrice(prices[model]);
      if (exact) return { price: exact, source: "exact" };
    }
    const slash = model.indexOf("/");
    const bare = slash >= 0 ? model.slice(slash + 1) : undefined;
    if (bare !== undefined && bare !== "" && Object.hasOwn(prices, bare)) {
      const exactBare = sanitizePrice(prices[bare]);
      if (exactBare) return { price: exactBare, source: "exact" };
    }
    if (slash < 0) {
      const suffix = `/${model}`;
      const suffixMatches = Object.entries(prices).filter(([k]) => k.endsWith(suffix));
      if (suffixMatches.length === 1 && suffixMatches[0]) {
        const matched = sanitizePrice(suffixMatches[0][1]);
        if (matched) return { price: matched, source: "exact" };
      }
    }
    const wildFull = matchWildcard(prices, model);
    if (wildFull) return { price: wildFull, source: "wildcard" };
    if (bare !== undefined && bare !== "") {
      const wildBare = matchWildcard(prices, bare);
      if (wildBare) return { price: wildBare, source: "wildcard" };
    }
    if (slash < 0) {
      const wildVendor = matchVendorWildcard(prices, model);
      if (wildVendor) return { price: wildVendor, source: "wildcard" };
    }
    const catchAll = Object.hasOwn(prices, "*") ? sanitizePrice(prices["*"]) : undefined;
    if (catchAll) return { price: catchAll, source: "wildcard" };
    return { source: "none" };
  }

  const wildAll = Object.hasOwn(prices, "*") ? sanitizePrice(prices["*"]) : undefined;
  if (wildAll) return { price: wildAll, source: "wildcard" };
  const med = medianPrice(prices);
  if (med) return { price: med, source: "median" };
  return { source: "none" };
}

/** Returns the assumption for a stage kind, consulting overrides first. */
export function assumptionForStageKind(
  kind: string,
  overrides?: Readonly<Record<string, StageAssumption>>,
): StageAssumption {
  const raw =
    (overrides && Object.hasOwn(overrides, kind) ? overrides[kind] : undefined) ??
    (Object.hasOwn(DEFAULT_STAGE_ASSUMPTIONS, kind)
      ? DEFAULT_STAGE_ASSUMPTIONS[kind]
      : UNKNOWN_STAGE_ASSUMPTION);
  if (!raw) return UNKNOWN_STAGE_ASSUMPTION;
  return {
    inputTokens: Number.isFinite(raw.inputTokens) && raw.inputTokens > 0 ? raw.inputTokens : 0,
    outputTokens: Number.isFinite(raw.outputTokens) && raw.outputTokens > 0 ? raw.outputTokens : 0,
    minutes: Number.isFinite(raw.minutes) && raw.minutes > 0 ? raw.minutes : 0,
  };
}

/** Computes USD cost for one stage from its token assumption and list price. */
export function priceTokens(assumption: StageAssumption, price: PriceEntry | undefined): number {
  if (!price) return 0;
  const inputCost = (assumption.inputTokens * price.inputPerMTok) / 1_000_000;
  const outputCost = (assumption.outputTokens * price.outputPerMTok) / 1_000_000;
  const total = inputCost + outputCost;
  if (!Number.isFinite(total) || total < 0) return 0;
  return total;
}
