import {
  estimateReserveUsd,
  type ModelPrice,
  normalizePriceTable,
  type PriceInput,
  type PriceTable,
  priceFor,
  usageCostUsd,
} from "./prices.ts";
import type { Provider, RunGrant, RunUsageSummary, Usage } from "./types.ts";
import { totalTokens } from "./usage.ts";

export { priceFor } from "./prices.ts";

export interface Reservation {
  runId: string;
  /** `estInputTokens + maxOutputTokens`: the worst case set aside for the request. */
  tokens: number;
  usd: number;
  /** The input estimated from the request's size. */
  estInputTokens: number;
  /** The most output the request allows. */
  maxOutputTokens: number;
}

export type ReserveResult =
  | { ok: true; reservation: Reservation }
  | {
      ok: false;
      /** `budget`: the run is alive but may not spend this. The rest: the run may not spend at all. */
      code: "unknown_run" | "revoked" | "expired" | "budget";
      reason: string;
    };

interface RunState {
  grant: RunGrant;
  requests: number;
  tokens: number;
  usd: number;
  refusals: number;
  reservedTokens: number;
  reservedUsd: number;
  revoked: boolean;
}

export type LookupResult =
  | { ok: true; runId: string; grant: RunGrant }
  | { ok: false; reason: "unknown"; runId?: undefined }
  | { ok: false; reason: "expired" | "revoked"; runId: string };

export interface RegistryOptions {
  now?: () => number;
  /**
   * Prices by exact model id or prefix ending in `*` (for example `anthropic/claude-sonnet-*`).
   * Accepts the unified `PriceTable` or legacy `Record<string, Price>`. Needed for `maxUsd`.
   */
  prices?: PriceInput;
  /**
   * What to do when a run sets `maxUsd` and a requested model has no price in `prices`:
   * - `"refuse"` (default): refuse the request with a budget error (402).
   * - `"allow"`: fail open on dollars for that model while keeping `maxTokens` and `maxRequests`.
   */
  unpricedModel?: "refuse" | "allow";
  /** Called once per distinct unpriced model when `unpricedModel: "allow"` skips dollar checks. */
  onUnpricedModel?: (model: string, provider?: Provider) => void;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function modelMatches(patterns: string[], model: string, provider?: Provider): boolean {
  return patterns.some((pattern) => {
    const slash = pattern.indexOf("/");
    if (slash === -1 || provider === undefined) {
      // Original proxy grants use bare IDs or trailing prefix wildcards.
      return pattern.endsWith("*") ? model.startsWith(pattern.slice(0, -1)) : pattern === model;
    }
    if (pattern.slice(0, slash) !== provider || !/^[A-Za-z0-9][A-Za-z0-9.:_-]*$/.test(model))
      return false;
    // ModelSelector permits '*' anywhere in the model segment. Match literal pieces in order.
    const [first, ...parts] = pattern.slice(slash + 1).split("*");
    if (!parts.length) return model === first;
    const last = parts.pop() ?? "";
    if (!model.startsWith(first ?? "") || !model.endsWith(last)) return false;
    let pos = first?.length ?? 0;
    for (const piece of parts) {
      const at = model.indexOf(piece, pos);
      if (at < 0) return false;
      pos = at + piece.length;
    }
    return pos <= model.length - last.length;
  });
}

/**
 * Holds the run tokens. Only a SHA-256 of each token is kept, so a memory dump of the proxy
 * does not give out working tokens, and lookups don't compare secrets byte by byte.
 */
export class RunRegistry {
  #byHash = new Map<string, RunState>();
  #byRun = new Map<string, { state: RunState }>();
  #now: () => number;
  #prices: PriceTable;
  #unpricedModel: "refuse" | "allow";
  #onUnpricedModel?: (model: string, provider?: Provider) => void;
  #warnedUnpriced = new Set<string>();

  constructor(opts: RegistryOptions = {}) {
    this.#now = opts.now ?? (() => Date.now());
    this.#prices = normalizePriceTable(opts.prices);
    this.#unpricedModel = opts.unpricedModel ?? "refuse";
    if (opts.onUnpricedModel) this.#onUnpricedModel = opts.onUnpricedModel;
  }

  /**
   * Issues a token for a run. The token is returned once and is not stored in clear.
   *
   * A run has at most one token, also when two calls for it race: the run id is
   * claimed before the first `await`, so the second call is refused instead of
   * minting a credential that `revoke` could not reach.
   */
  async issue(grant: RunGrant): Promise<string> {
    if (this.#byRun.has(grant.runId)) throw new Error(`run ${grant.runId} already has a token`);
    const state: RunState = {
      grant,
      requests: 0,
      tokens: 0,
      usd: 0,
      refusals: 0,
      reservedTokens: 0,
      reservedUsd: 0,
      revoked: false,
    };
    // Nothing above this line awaits. From here the run is taken, and a
    // `revoke` that arrives while the hash is computed marks this same state.
    this.#byRun.set(grant.runId, { state });
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const token = `sfrun_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
    let hash: string;
    try {
      hash = await sha256Hex(token);
    } catch (cause) {
      this.#byRun.delete(grant.runId);
      throw cause;
    }
    this.#byHash.set(hash, state);
    return token;
  }

  async lookup(token: string): Promise<LookupResult> {
    const state = this.#byHash.get(await sha256Hex(token));
    if (!state) return { ok: false, reason: "unknown" };
    if (state.revoked) return { ok: false, reason: "revoked", runId: state.grant.runId };
    if (this.#now() >= state.grant.expiresAt)
      return { ok: false, reason: "expired", runId: state.grant.runId };
    return { ok: true, runId: state.grant.runId, grant: state.grant };
  }

  revoke(runId: string): boolean {
    const entry = this.#byRun.get(runId);
    if (!entry) return false;
    entry.state.revoked = true;
    return true;
  }

  countRefusal(runId: string): void {
    const state = this.#byRun.get(runId)?.state;
    if (state) state.refusals += 1;
  }

  summary(runId: string): RunUsageSummary | undefined {
    const entry = this.#byRun.get(runId);
    if (!entry) return undefined;
    const s = entry.state;
    return {
      runId,
      requests: s.requests,
      refusals: s.refusals,
      tokens: s.tokens,
      usd: s.usd,
      revoked: s.revoked,
      expiresAt: s.grant.expiresAt,
    };
  }

  /**
   * Sets aside the worst case for one request before it is sent: the estimated input plus the
   * output the request allows. The reservation is replaced by the real usage when the response
   * ends, so concurrent requests cannot overspend together.
   *
   * This is also the last liveness check before a request is dispatched. It is synchronous, and
   * the caller sends the request without awaiting anything in between, so a run that was revoked
   * or expired while its request body was still arriving cannot start a new paid request.
   */
  reserve(
    runId: string,
    model: string,
    estInputTokens: number,
    maxOutputTokens: number,
    provider?: Provider,
  ): ReserveResult {
    const s = this.#byRun.get(runId)?.state;
    if (!s) return { ok: false, code: "unknown_run", reason: "unknown run" };
    if (s.revoked) return { ok: false, code: "revoked", reason: "run revoked" };
    if (this.#now() >= s.grant.expiresAt) {
      return { ok: false, code: "expired", reason: "run expired" };
    }
    const b = s.grant.budget;
    if (b.maxRequests !== undefined && s.requests >= b.maxRequests) {
      return { ok: false, code: "budget", reason: "request budget used up" };
    }
    const tokens = estInputTokens + maxOutputTokens;
    if (s.tokens + s.reservedTokens + tokens > b.maxTokens) {
      return { ok: false, code: "budget", reason: "token budget would be exceeded" };
    }
    let usd = 0;
    if (b.maxUsd !== undefined) {
      const price = priceFor(this.#prices, model, provider);
      if (!price) {
        if (this.#unpricedModel === "allow") {
          const key = provider && !model.includes("/") ? `${provider}/${model}` : model;
          if (!this.#warnedUnpriced.has(key)) {
            this.#warnedUnpriced.add(key);
            this.#onUnpricedModel?.(model, provider);
          }
        } else {
          return { ok: false, code: "budget", reason: `no price for model ${model}` };
        }
      } else {
        usd = estimateReserveUsd(price, estInputTokens, maxOutputTokens);
        if (s.usd + s.reservedUsd + usd > b.maxUsd) {
          return { ok: false, code: "budget", reason: "dollar budget would be exceeded" };
        }
      }
    }
    s.requests += 1;
    s.reservedTokens += tokens;
    s.reservedUsd += usd;
    return { ok: true, reservation: { runId, tokens, usd, estInputTokens, maxOutputTokens } };
  }

  /**
   * Replaces a reservation with what the request is charged: the usage the provider reported,
   * or, where it reported none, the reserved worst case (see `chargeFor` in proxy.ts).
   */
  settle(reservation: Reservation, model: string | null, usage: Usage, provider?: Provider): void {
    const s = this.#byRun.get(reservation.runId)?.state;
    if (!s) return;
    s.reservedTokens = Math.max(0, s.reservedTokens - reservation.tokens);
    s.reservedUsd = Math.max(0, s.reservedUsd - reservation.usd);
    s.tokens += totalTokens(usage);
    const price = model ? priceFor(this.#prices, model, provider) : undefined;
    if (price) {
      s.usd += usageCostUsd(price, usage);
    }
  }

  /** Tokens already settled for the run (not counting other requests in flight). */
  settledTokens(runId: string): number {
    return this.#byRun.get(runId)?.state.tokens ?? 0;
  }

  maxTokens(runId: string): number {
    return this.#byRun.get(runId)?.state.grant.budget.maxTokens ?? 0;
  }

  /** USD already settled for the run (not counting other requests in flight). */
  settledUsd(runId: string): number {
    return this.#byRun.get(runId)?.state.usd ?? 0;
  }

  maxUsd(runId: string): number | undefined {
    return this.#byRun.get(runId)?.state.grant.budget.maxUsd;
  }

  /** Looks up a model's normalized price in this registry's table. */
  priceOf(model: string, provider?: Provider): ModelPrice | undefined {
    return priceFor(this.#prices, model, provider);
  }
}
