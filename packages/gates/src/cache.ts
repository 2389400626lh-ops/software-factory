/**
 * The gate result cache (§5.5): results are keyed by (gate definition digest, artifact hash,
 * base SHA), so an unchanged combination is never re-run.
 */
import type { GateEvaluator, GateOutcome, GateTier } from "./contract.ts";

export type GateCacheKey = {
  /** `sha256:<hex>` of the gate's spec. */
  definitionDigest: string;
  /** `sha256:<hex>` of the artifact version. */
  artifactHash: string;
  /** The change's base commit. */
  baseSha: string;
};

export type CachedGateResult = {
  outcome: GateOutcome;
  /** How long the evaluation took when it ran. */
  durationMs: number;
  /** RFC 3339 time the result was first recorded. */
  recordedAt: string;
};

/** Where the engine keeps results between passes. A store may be shared by several engines. */
export interface GateCache {
  get(key: GateCacheKey): Promise<CachedGateResult | undefined>;
  set(key: GateCacheKey, value: CachedGateResult): Promise<void>;
}

/**
 * Which results of an evaluator may be reused:
 *
 * - "always": pass, fail and inconclusive. Right when the result depends only on the gate's
 *   definition and the change.
 * - "pass_only": only a pass. Right when a failure can heal without a new artifact version,
 *   such as a CI check that is re-run.
 * - "never": the result depends on something outside the change, such as other open runs.
 *
 * An `error` and a timeout are never cached, whatever the policy.
 */
export type CachePolicy = "always" | "pass_only" | "never";

/**
 * An evaluator may say how its results cache by carrying a `cache` property. The gate contract
 * doesn't have the field yet, so it is optional and read structurally.
 */
export type CacheAwareEvaluator = GateEvaluator & { readonly cache?: CachePolicy };

const TIER_DEFAULT: Record<GateTier, CachePolicy> = {
  static: "always",
  execution: "always",
  // An external check that failed or was missing may be re-run upstream on the same commit.
  external: "pass_only",
  judge: "always",
};

/** The evaluator's own `cache` policy, or the default for its tier. */
export function cachePolicyOf(evaluator: GateEvaluator): CachePolicy {
  const own = (evaluator as CacheAwareEvaluator).cache;
  return own === "always" || own === "pass_only" || own === "never"
    ? own
    : TIER_DEFAULT[evaluator.tier];
}

const keyText = (key: GateCacheKey) =>
  `${key.definitionDigest}\n${key.artifactHash}\n${key.baseSha}`;

/**
 * An in-memory cache for one process. Entries are copied in and out, so callers can't change a
 * stored result. When `maxEntries` is reached the oldest entry is dropped.
 */
export function createMemoryGateCache(options: { maxEntries?: number } = {}): GateCache & {
  readonly size: number;
  clear(): void;
} {
  const maxEntries = Math.max(1, options.maxEntries ?? 10_000);
  const entries = new Map<string, CachedGateResult>();
  return {
    async get(key) {
      const found = entries.get(keyText(key));
      return found ? structuredClone(found) : undefined;
    },
    async set(key, value) {
      const text = keyText(key);
      entries.delete(text);
      entries.set(text, structuredClone(value));
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next();
        if (oldest.done) break;
        entries.delete(oldest.value);
      }
    },
    get size() {
      return entries.size;
    },
    clear() {
      entries.clear();
    },
  };
}
