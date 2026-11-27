/**
 * The model proxy for `factory up --agents` (packages/model-proxy), its price table loader,
 * startup price warnings, and the run tokens it accepts.
 *
 * - The upstream keys come from this process's environment (`ANTHROPIC_API_KEY`,
 *   `OPENAI_API_KEY`, and the optional `*_UPSTREAM_URL`s), are held in memory by the proxy and
 *   are never written anywhere, logged or handed to a sandbox.
 * - Each run gets one `sfrun_` token, issued the first time one of its agent attempts needs it,
 *   with the run's budget: a token cap always, and the run's `max_cost_usd` as a dollar cap when
 *   a price table is supplied. If a model has no price in the table, dollar enforcement fails open
 *   for that model while the token cap stays in force, and a clear warning is printed.
 * - A run's token after a restart carries only what is left: the cap minus what the run's events
 *   already recorded (`spentBy`). The engine remembers the spend; without this the proxy's own
 *   ceiling would start over at the full limit each time `factory up` restarts.
 * - The token is revoked when the run ends (`revokeEnded`, called with the runs still active),
 *   and every token is revoked at shutdown.
 * - With `--serve-workers` (`leaseFile`), tokens are per lease and outlive a coordinator restart
 *   (ADR-0014): the file keeps each lease token's record (its SHA-256, never the token), each run's
 *   account (the allowance, what its requests settled, and what was set aside for requests in
 *   flight, written before each request is sent; P2-R2a H6), and the proxy's port, which a
 *   restarted proxy binds again so a running sandbox lane's forwarder still reaches it (H4).
 *
 * The proxy listens on 127.0.0.1 only. Boxes never reach it directly with a token: the egress
 * lane (up-sandboxes.ts) swaps the placeholder key the harness sends for the run's token.
 */

import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createSecretGuard, defaultHarnessModel } from "@agentrail/agent-stage";
import type { Limits, Usage } from "@agentrail/contracts";
import { type CatalogEntry, KNOWN_AGENT_LOGINS, selectModel } from "@agentrail/judge";
import {
  type Budget,
  createModelProxy,
  type LeaseTokenRecord,
  loadPriceTableFile,
  normalizePriceTable,
  type PriceInput,
  type PriceTable,
  type PriceTableResult,
  type Provider,
  priceFor,
  type RunAccountRecord,
  type RunningProxy,
  RunRegistry,
  serveProxy,
  type UsageRecord,
  upstreamsFromEnv,
} from "@agentrail/model-proxy";
import type { CompiledFactory, CompiledWorkflow } from "@agentrail/workflow";

/** A run's token cap when nothing else is configured: generous, but a hard stop. */
export const DEFAULT_RUN_MAX_TOKENS = 50_000_000;
const DAY = 86_400_000;

export type ModelProxyOptions = {
  env: Record<string, string | undefined>;
  /** USD per million tokens by model id or `vendor/prefix*`; enables dollar caps. */
  prices?: PriceInput;
  maxTokensPerRun?: number;
  port?: number;
  now?: () => number;
  /** Called once per distinct unpriced model when a run with `max_cost_usd` hits one. */
  onWarn?: (message: string) => void;
  /** One line per request, without tokens or keys (packages/model-proxy's usage record). */
  onUsage?: (record: UsageRecord) => void;
  log?: (line: string) => void;
  /** Replaces the upstream fetch (tests). */
  fetch?: typeof fetch;
  /**
   * What a run has already spent, by its recorded events, when its token is issued. The token's
   * budget is the rest of the run's caps. `factory up` reads it from the engine, so a run that
   * was active before a restart doesn't get its full limit again.
   */
  spentBy?: (runId: string) => Promise<RunSpend | undefined>;
  /**
   * Whether a lease is live in the coordinator's lease table (`factory up --serve-workers`):
   * asked on every request a lease token makes (ADR-0018).
   */
  live?: (lease: { runId: string; leaseId: string }) => Promise<boolean>;
  /**
   * Where lease tokens are kept across a restart (`factory up --serve-workers`): each token's
   * record, its SHA-256 and never the token, written before the mint answers, so a worker whose
   * attempt outlives a coordinator restart keeps using its token once the coordinator is back
   * (ADR-0014: "leases still within their TTL renew as soon as the coordinator is back"); each
   * run's account, written before each of its requests is sent, so a restart never gives a run
   * back what it spent (P2-R2a H6); and the port, bound again at the next start unless `port`
   * says otherwise, so lanes opened before a restart reach the proxy after it (H4).
   */
  leaseFile?: string;
};

/** What `leaseFile` holds (version 2). */
type LeaseFile = {
  version: 2;
  /** The port the proxy listened on: a restart binds it again. */
  port?: number;
  runs: RunAccountRecord[];
  leases: LeaseTokenRecord[];
};

/** A lease file's contents, or an empty one for a missing, unreadable or older file. */
function readLeaseFile(path: string): LeaseFile {
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as Partial<LeaseFile> | null;
    if (value && value.version === 2 && Array.isArray(value.runs) && Array.isArray(value.leases))
      return {
        version: 2,
        ...(Number.isInteger(value.port) && (value.port as number) > 0
          ? { port: value.port as number }
          : {}),
        runs: value.runs,
        leases: value.leases,
      };
  } catch {
    // None kept yet.
  }
  return { version: 2, runs: [], leases: [] };
}

/** What a lease token's budget and models come from: the run's pinned workflow and its limits. */
export type LeaseTokenSource = {
  runConfig(runId: string): Promise<{ limits: Limits; workflow: CompiledWorkflow }>;
  judgeCatalog?: readonly CatalogEntry[];
  authorLogin?: string;
};

/** The dispatcher's model-token adapter (`LeaseAccess.model` in `@agentrail/workflow`). */
export type LeaseTokens = {
  mint(lease: {
    id: string;
    runId: string;
    leaseId: string;
    expiresAt: number;
    cap: number;
  }): Promise<
    { ok: true; value: { token: string; expiresAt: number } } | { ok: false; error: ProxyError }
  >;
  renew(
    id: string,
    expiresAt: number,
  ): Promise<{ ok: true; value: undefined } | { ok: false; error: ProxyError }>;
  revoke(id: string): Promise<void>;
};
type ProxyError = { code: string; message: string };

/** A run's recorded spend: dollars and model tokens (input plus output). */
export type RunSpend = { usd: number; tokens: number };

/** Sums a run's recorded usage (`RunView.usage`). Missing or bad numbers count as zero. */
export function spendOf(usage: readonly Usage[]): RunSpend {
  const n = (v: number | undefined) =>
    typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0;
  let usd = 0;
  let tokens = 0;
  for (const u of usage) {
    usd += n(u.costUsd);
    tokens += n(u.inputTokens) + n(u.outputTokens);
  }
  return { usd, tokens };
}

export type RunTokens = {
  /** The run's token, issued on first use. */
  tokenFor(runId: string, limits: Limits, models?: readonly string[]): Promise<string>;
  /** Revokes the tokens of runs not in `active`. Returns the runs revoked. */
  revokeEnded(active: ReadonlySet<string>): string[];
  /** Runs holding a live token. */
  live(): string[];
  revokeAll(): void;
};

export type ModelProxy = {
  url: string;
  providers: Provider[];
  prices: PriceTable;
  tokens: RunTokens;
  /**
   * One token per lease instead of one per run (`factory up --serve-workers`, ADR-0018): minted by
   * the dispatcher under its id for the lease (`mt:<leaseId>`), lapsing with the lease, and
   * checked against the live lease table (`live`) on every request.
   */
  leaseTokens(source: LeaseTokenSource): LeaseTokens;
  registry: RunRegistry;
  close(): Promise<void>;
};

export type UnpricedModelsReport = {
  /** Workflows that set `max_cost_usd` and have at least one unpriced (or unspecified) model. */
  readonly workflows: readonly string[];
  /** Distinct explicitly declared models missing from the price table. */
  readonly missingModels: readonly string[];
  /** True when at least one `max_cost_usd` workflow has an agent stage with no explicit model. */
  readonly hasUnspecifiedModels: boolean;
};

/** Loads and validates a `--prices <file>` JSON price table relative to `cwd`. */
export function loadPricesFile(filePath: string, cwd: string): PriceTableResult {
  return loadPriceTableFile(resolve(cwd, filePath));
}

function isTemplateValue(value: string): boolean {
  return value.includes("{{");
}

function workflowSetsMaxCost(workflow: CompiledWorkflow): boolean {
  if (workflow.definition.spec.defaults?.limits?.max_cost_usd !== undefined) return true;
  if (workflow.factoryDefaults.limits?.max_cost_usd !== undefined) return true;
  return workflow.definition.spec.stages.some(
    (s) => s.kind === "agent" && s.limits?.max_cost_usd !== undefined,
  );
}

/**
 * Finds workflows that set `max_cost_usd` while using models with no price in `prices`.
 * Uses the same stage -> agent -> workflow -> factory model precedence as the workflow engine.
 */
export function findUnpricedModels(
  factory: CompiledFactory,
  prices: PriceInput | undefined,
): UnpricedModelsReport {
  const table = normalizePriceTable(prices);
  const workflows = new Set<string>();
  const missingModels = new Set<string>();
  let hasUnspecifiedModels = false;

  for (const w of factory.workflows) {
    if (!workflowSetsMaxCost(w)) continue;
    const wfDefaults = w.definition.spec.defaults ?? {};
    const fd = w.factoryDefaults;
    const wfName = `${w.pin.name}@${w.pin.version}`;

    for (const stage of w.definition.spec.stages) {
      if (stage.kind !== "agent") continue;
      const agentName = stage.agent ?? stage.id;
      const agent = w.agents[agentName];
      const model = stage.model ?? agent?.meta.model ?? wfDefaults.model ?? fd.model;
      if (model === undefined) {
        if (!Object.hasOwn(table, "*")) {
          hasUnspecifiedModels = true;
          workflows.add(wfName);
        }
        continue;
      }
      if (isTemplateValue(model)) continue;
      if (!priceFor(table, model)) {
        missingModels.add(model);
        workflows.add(wfName);
      }
    }
  }

  return {
    workflows: [...workflows],
    missingModels: [...missingModels],
    hasUnspecifiedModels,
  };
}

/**
 * Formats and emits one startup warning when any workflow sets `max_cost_usd` and uses models
 * without a price. Returns the emitted warning text, or `undefined` if every model is priced.
 */
export function warnUnpricedModels(
  factory: CompiledFactory,
  prices: PriceInput | undefined,
  warn: (message: string) => void,
  maxTokensPerRun: number = DEFAULT_RUN_MAX_TOKENS,
): string | undefined {
  const report = findUnpricedModels(factory, prices);
  if (report.workflows.length === 0) return undefined;

  const cap = maxTokensPerRun.toLocaleString("en-US");
  const wfList = report.workflows.join(", ");
  let message: string;
  if (report.missingModels.length > 0) {
    const extra = report.hasUnspecifiedModels ? " (and stages without an explicit model)" : "";
    message = `max_cost_usd is set on ${wfList}, but no price is configured for model(s): ${report.missingModels.join(", ")}${extra}. Dollar budgets cannot be enforced for unpriced models; runs keep the token cap (${cap} tokens). Pass --prices <file> with prices for these models.`;
  } else {
    const empty = !prices || Object.keys(prices).length === 0;
    message = empty
      ? `max_cost_usd is set on ${wfList}, but no --prices file was supplied. Dollar budgets cannot be enforced; runs keep the token cap (${cap} tokens). Pass --prices <file> to enforce dollar caps.`
      : `max_cost_usd is set on ${wfList}, which has agent stage(s) without an explicit model and no "*" fallback price. Dollar budgets cannot be enforced for unpriced models; runs keep the token cap (${cap} tokens).`;
  }
  warn(message);
  return message;
}

/** Only the models used by this pinned workflow, grouped by the proxy route they can use. */
export function workflowModels(
  workflow: CompiledWorkflow,
  judgeCatalog?: readonly CatalogEntry[],
  authorLogin = "",
): string[] {
  const models = new Set<string>();
  const defaults = workflow.definition.spec.defaults;
  for (const stage of workflow.definition.spec.stages) {
    if (stage.kind !== "agent") continue;
    const agent = workflow.agents[stage.agent ?? stage.id]?.meta;
    const harness =
      stage.harness ??
      agent?.harness ??
      defaults?.harness ??
      workflow.factoryDefaults.harness ??
      "claude-code";
    const fallback = defaultHarnessModel(harness);
    if (!fallback) continue;
    const model =
      stage.model ?? agent?.model ?? defaults?.model ?? workflow.factoryDefaults.model ?? fallback;
    if (model.split("/")[0] === fallback.split("/")[0]) models.add(model);
  }
  // compile includes only gates referenced by the effective stages and their preconditions.
  for (const gate of Object.values(workflow.gates)) {
    if (gate.kind !== "llm_judge") continue;
    if (judgeCatalog) {
      const judge = selectModel(judgeCatalog, gate.model, KNOWN_AGENT_LOGINS[authorLogin] ?? {});
      if (judge.ok) models.add(`${judge.entry.vendor}/${judge.entry.model}`);
    } else if (gate.model) {
      models.add(gate.model);
    }
  }
  return [...models];
}

export async function startModelProxy(options: ModelProxyOptions): Promise<ModelProxy> {
  const now = options.now ?? Date.now;
  const maxTokens = options.maxTokensPerRun ?? DEFAULT_RUN_MAX_TOKENS;
  const upstreams = upstreamsFromEnv(options.env);
  const providers = Object.keys(upstreams) as Provider[];
  const prices = normalizePriceTable(options.prices);
  const hasPrices = Object.keys(prices).length > 0;
  const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
  const leaseFile = options.leaseFile;
  const stored = leaseFile ? readLeaseFile(leaseFile) : undefined;
  // Lease tokens minted before a restart, recognized again until their leases end.
  const kept = new Map<string, LeaseTokenRecord>();
  let port: number | undefined;
  let restoring = true;
  /**
   * Writes the lease file as things stand now, at once (H6): a run's account is on disk before
   * its request is sent. False: it couldn't be written.
   */
  function persist(): boolean {
    if (!leaseFile || restoring) return true;
    const live = new Set(registry.liveLeases());
    for (const id of kept.keys()) if (!live.has(id)) kept.delete(id);
    const file: LeaseFile = {
      version: 2,
      ...(port === undefined ? {} : { port }),
      runs: registry.leaseRuns().flatMap((runId) => registry.runAccount(runId) ?? []),
      leases: [...kept.values()],
    };
    try {
      const temp = `${leaseFile}.${process.pid}.tmp`;
      writeFileSync(temp, `${JSON.stringify(file)}\n`, { mode: 0o600 });
      renameSync(temp, leaseFile);
      return true;
    } catch (error) {
      options.log?.(`model proxy: can't keep the lease tokens: ${message(error)}`);
      return false;
    }
  }
  const registry = new RunRegistry({
    now,
    ...(hasPrices ? { prices } : {}),
    ...(leaseFile ? { onAccount: () => persist() } : {}),
    unpricedModel: "allow",
    ...(options.onWarn
      ? {
          onUnpricedModel: (model, provider) => {
            const name = provider && !model.includes("/") ? `${provider}/${model}` : model;
            options.onWarn?.(
              `model "${name}" has no price in the price table; dollar budget not enforced for this model (token cap of ${maxTokens.toLocaleString("en-US")} tokens still applies)`,
            );
          },
        }
      : {}),
  });
  const guard = createSecretGuard();
  for (const upstream of Object.values(upstreams)) guard.addCredential(upstream.apiKey);
  const handler = createModelProxy({
    upstreams,
    registry,
    now,
    ...(options.live ? { live: options.live } : {}),
    onUsage(record) {
      options.onUsage?.(record);
      if (!options.log) return;
      // Never log arbitrary paths, request bodies, or credentials disguised as model names.
      const model =
        record.model === null
          ? null
          : /^[A-Za-z0-9._:-]{1,200}$/.test(record.model)
            ? guard.redact(record.model)
            : "[invalid]";
      options.log(
        `model proxy ${JSON.stringify({
          runId: record.runId,
          provider: record.provider,
          model,
          reason: record.outcome,
          status: record.status,
          usage: record.usage,
          usageBasis: record.usageBasis,
          refusals: record.runId ? registry.summary(record.runId)?.refusals : undefined,
        })}`,
      );
    },
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  // The runs' accounts first, then their lease tokens: every lease of a run spends from one.
  const restoredRuns = new Set<string>();
  for (const run of stored?.runs ?? []) if (registry.restoreRun(run)) restoredRuns.add(run.runId);
  for (const record of stored?.leases ?? [])
    if (registry.restoreLease(record)) kept.set(record.id, record);
  restoring = false;
  // The port a restarted proxy had, so lanes opened before the restart still reach it (H4).
  let running: RunningProxy;
  const wanted = options.port ?? stored?.port;
  try {
    running = await serveProxy(handler, { port: wanted ?? 0, hostname: "127.0.0.1" });
  } catch (error) {
    if (options.port !== undefined || wanted === undefined) throw error;
    options.log?.(
      `model proxy: port ${wanted} is taken (${message(error)}): listening on another one, so sandboxes that were running before the restart can't reach the proxy`,
    );
    running = await serveProxy(handler, { port: 0, hostname: "127.0.0.1" });
  }
  port = running.port;
  persist();
  const issued = new Map<string, Promise<string>>();
  const revoked = new Set<string>();

  /** The run's caps less what it has already spent (after a restart, say). */
  function budget(limits: Limits, spent: RunSpend | undefined): Budget {
    const out: Budget = { maxTokens: Math.max(0, maxTokens - (spent?.tokens ?? 0)) };
    if (hasPrices && limits.max_cost_usd !== undefined)
      out.maxUsd = Math.max(0, limits.max_cost_usd - (spent?.usd ?? 0));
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

  /** The models a run may use here, and the providers they need. */
  function scope(models: readonly string[]) {
    const scoped = models.filter((model) => providers.some((p) => model.startsWith(`${p}/`)));
    return {
      providers: providers.filter((p) => scoped.some((model) => model.startsWith(`${p}/`))),
      models: scoped,
    };
  }

  const tokens: RunTokens = {
    tokenFor(runId, limits, models = []) {
      if (revoked.has(runId)) return Promise.reject(new Error(`run ${runId} has ended`));
      let token = issued.get(runId);
      if (!token) {
        const spentBy = options.spentBy;
        token = (async () => {
          const spent = spentBy ? await spentBy(runId) : undefined;
          if (revoked.has(runId)) throw new Error(`run ${runId} has ended`);
          return registry.issue({
            runId,
            ...scope(models),
            budget: budget(limits, spent),
            expiresAt: expiry(limits),
          });
        })();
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
      // A lease run's account goes with the run, once none of its lease tokens is live: the
      // dispatcher revokes those with their leases.
      const holding = new Set(
        registry.liveLeases().flatMap((id) => kept.get(id)?.runId ?? leaseRuns.get(id) ?? []),
      );
      for (const runId of registry.leaseRuns()) {
        if (active.has(runId) || holding.has(runId)) continue;
        registry.revoke(runId);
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

  /** The run of each lease token minted here (a restored one's is in `kept`). */
  const leaseRuns = new Map<string, string>();
  /**
   * A restored run's allowance, checked again against what its recorded events say it spent
   * (the same rule a first mint follows): lowered if they say less is left, never raised.
   */
  async function reconcile(source: LeaseTokenSource, runId: string) {
    try {
      const { limits } = await source.runConfig(runId);
      const spent = options.spentBy ? await options.spentBy(runId) : undefined;
      registry.tightenRun(runId, budget(limits, spent));
    } catch (error) {
      options.log?.(`model proxy: can't check run ${runId}'s spend again: ${message(error)}`);
    }
  }
  function leaseTokens(source: LeaseTokenSource): LeaseTokens {
    const checking = Promise.all([...restoredRuns].map((runId) => reconcile(source, runId)));
    restoredRuns.clear();
    return {
      async mint(lease) {
        try {
          await checking;
          const { limits, workflow } = await source.runConfig(lease.runId);
          const spent = options.spentBy ? await options.spentBy(lease.runId) : undefined;
          const token = await registry.issueLease({
            id: lease.id,
            leaseId: lease.leaseId,
            runId: lease.runId,
            ...scope(workflowModels(workflow, source.judgeCatalog, source.authorLogin)),
            budget: budget(limits, spent),
            expiresAt: lease.expiresAt,
            cap: lease.cap,
          });
          leaseRuns.set(lease.id, lease.runId);
          const record = registry.leaseRecord(lease.id);
          if (record && leaseFile) {
            kept.set(lease.id, record);
            if (!persist()) {
              registry.revokeLease(lease.id);
              kept.delete(lease.id);
              throw new Error("the lease token couldn't be kept across a restart");
            }
          }
          return { ok: true, value: { token, expiresAt: lease.expiresAt } };
        } catch (error) {
          return { ok: false, error: { code: "model_token", message: message(error) } };
        }
      },
      async renew(id, expiresAt) {
        const renewed = registry.renewLease(id, expiresAt);
        const record = registry.leaseRecord(id);
        if (renewed && record && kept.has(id)) {
          kept.set(id, record);
          persist();
        }
        return renewed
          ? { ok: true, value: undefined }
          : {
              ok: false,
              error: { code: "model_token", message: `${id} is revoked or has lapsed` },
            };
      },
      async revoke(id) {
        registry.revokeLease(id);
        leaseRuns.delete(id);
        if (kept.delete(id)) persist();
      },
    };
  }

  return {
    url: running.url,
    providers,
    prices,
    tokens,
    leaseTokens,
    registry,
    async close() {
      tokens.revokeAll();
      for (const id of registry.liveLeases()) registry.revokeLease(id);
      await running.close();
    },
  };
}
