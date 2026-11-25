/**
 * The model proxy for `factory up --agents` (packages/model-proxy), and the run tokens it
 * accepts.
 *
 * - The upstream keys come from this process's environment (`ANTHROPIC_API_KEY`,
 *   `OPENAI_API_KEY`, and the optional `*_UPSTREAM_URL`s), are held in memory by the proxy and
 *   are never written anywhere, logged or handed to a sandbox.
 * - Each run gets one `sfrun_` token, issued the first time one of its agent attempts needs it,
 *   with the run's budget: a token cap always, and the run's `max_cost_usd` as a dollar cap when
 *   a price table covers its models. The token lives only in this process (the registry keeps its
 *   hash) and in the egress lane that presents it for the sandbox.
 * - The token is revoked when the run ends (`revokeEnded`, called with the runs still active),
 *   and every token is revoked at shutdown.
 *
 * The proxy listens on 127.0.0.1 only. Boxes never reach it directly with a token: the egress
 * lane (up-sandboxes.ts) swaps the placeholder key the harness sends for the run's token.
 */
import type { Limits } from "@agentrail/contracts";
import {
  type Budget,
  createModelProxy,
  type Price,
  type Provider,
  type RunningProxy,
  RunRegistry,
  serveProxy,
  type UsageRecord,
  upstreamsFromEnv,
} from "@agentrail/model-proxy";

/** A run's token cap when nothing else is configured: generous, but a hard stop. */
export const DEFAULT_RUN_MAX_TOKENS = 50_000_000;
const DAY = 86_400_000;

export type ModelProxyOptions = {
  env: Record<string, string | undefined>;
  /** USD per million tokens by model id or `prefix*`; enables dollar caps. */
  prices?: Record<string, Price>;
  maxTokensPerRun?: number;
  port?: number;
  now?: () => number;
  /** One line per request, without tokens or keys (packages/model-proxy's usage record). */
  onUsage?: (record: UsageRecord) => void;
  /** Replaces the upstream fetch (tests). */
  fetch?: typeof fetch;
};

export type RunTokens = {
  /** The run's token, issued on first use. */
  tokenFor(runId: string, limits: Limits): Promise<string>;
  /** Revokes the tokens of runs not in `active`. Returns the runs revoked. */
  revokeEnded(active: ReadonlySet<string>): string[];
  /** Runs holding a live token. */
  live(): string[];
  revokeAll(): void;
};

export type ModelProxy = {
  url: string;
  providers: Provider[];
  tokens: RunTokens;
  registry: RunRegistry;
  close(): Promise<void>;
};

export async function startModelProxy(options: ModelProxyOptions): Promise<ModelProxy> {
  const now = options.now ?? Date.now;
  const upstreams = upstreamsFromEnv(options.env);
  const providers = Object.keys(upstreams) as Provider[];
  const registry = new RunRegistry({ now, ...(options.prices ? { prices: options.prices } : {}) });
  const handler = createModelProxy({
    upstreams,
    registry,
    now,
    ...(options.onUsage ? { onUsage: options.onUsage } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  const running: RunningProxy = await serveProxy(handler, {
    port: options.port ?? 0,
    hostname: "127.0.0.1",
  });
  const issued = new Map<string, Promise<string>>();
  const revoked = new Set<string>();

  function budget(limits: Limits): Budget {
    const out: Budget = { maxTokens: options.maxTokensPerRun ?? DEFAULT_RUN_MAX_TOKENS };
    if (options.prices && limits.max_cost_usd !== undefined) out.maxUsd = limits.max_cost_usd;
    return out;
  }

  function expiry(limits: Limits): number {
    const ms =
      limits.max_minutes !== undefined
        ? limits.max_minutes * 60_000
        : limits.max_hours !== undefined
          ? limits.max_hours * 3_600_000
          : DAY;
    // A run's budget counts from its start, so a token never outlives the run's own limit by
    // more than the time it takes the run to begin, capped at a week.
    return now() + Math.min(ms + DAY, 7 * DAY);
  }

  const tokens: RunTokens = {
    tokenFor(runId, limits) {
      if (revoked.has(runId)) return Promise.reject(new Error(`run ${runId} has ended`));
      let token = issued.get(runId);
      if (!token) {
        token = registry.issue({
          runId,
          providers,
          models: ["*"],
          budget: budget(limits),
          expiresAt: expiry(limits),
        });
        issued.set(runId, token);
        token.catch(() => issued.delete(runId));
      }
      return token;
    },
    revokeEnded(active) {
      const ended: string[] = [];
      for (const runId of issued.keys()) {
        if (active.has(runId)) continue;
        registry.revoke(runId);
        issued.delete(runId);
        revoked.add(runId);
        ended.push(runId);
      }
      return ended;
    },
    live: () => [...issued.keys()],
    revokeAll() {
      for (const runId of issued.keys()) {
        registry.revoke(runId);
        revoked.add(runId);
      }
      issued.clear();
    },
  };

  return {
    url: running.url,
    providers,
    tokens,
    registry,
    async close() {
      tokens.revokeAll();
      await running.close();
    },
  };
}
