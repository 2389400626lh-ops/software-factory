/**
 * `factory up --agents`: the Milestone 1b pieces in one process, so a labelled issue becomes a
 * run of `dev.issue-to-pr` (triage, a plan approved for medium and high risk, an implementation
 * in a sandbox, the 1a gates with failures fed back, a draft pull request, review, merge), with
 * the owner deciding in the web app.
 *
 * | Piece | From |
 * |---|---|
 * | workflows, from `.factory/` | `compileFactory` (@agentrail/workflow), agents from `.factory/agents/` or the defaults |
 * | engine, scheduler, coordinator | @agentrail/workflow over the event store `factory up` already opened |
 * | approvals, budget, estimate | `approvalPolicies` (@agentrail/approvals), `budgetPolicy`, `costEstimator` (@agentrail/budgets) |
 * | agent stages | `createAgentStageExecutor` per attempt (up-executor.ts) over an egress lane (up-sandboxes.ts) |
 * | model proxy | @agentrail/model-proxy on 127.0.0.1, one `sfrun_` token per run (up-model-proxy.ts) |
 * | git proxy | `factory-net git-proxy`, supervised (up-git-proxy.ts) |
 * | gate passes, blobs, check runs | `createGatePassRunner`, `directoryBlobStore`, `createAgentCheckPublisher` (@agentrail/verify) |
 * | effectors | `createEffectors` (@agentrail/effectors), with the App's bot login and the web app's URL |
 * | intake | `createWorkIntake` (@agentrail/intake): issue and schedule sources |
 * | GitHub reviews | up-reviews.ts, into `Coordinator.act` |
 * | after the merge | up-reviews.ts's forge observer: the merge queue, `verify_live`'s checks, the revert PR, the revert watch |
 * | telemetry | up-telemetry.ts, when an OTLP endpoint is set |
 * | workers and replicas (`--serve-workers`) | up-serve-workers.ts: the store bound to this coordinator, the sync and worker routes, lease access |
 *
 * `prepareAgents` builds everything and checks what can be checked before anything starts (the
 * configuration compiles, a pool can run agents, a GitHub identity, factory-net, the store's
 * authority). `start(url)` starts the loops once the server listens; `close()` stops them in
 * reverse order: the worker listeners, intake and reviews, then the scheduler (which hands running
 * attempts back), then the proxies.
 *
 * With `--serve-workers` (ADR-0014) this process is a team's coordinator: no agent runs here, and
 * every attempt is claimed by a worker (`factory worker`) through the worker routes, with a git
 * session, a model-proxy token and (over the tailnet) a data-plane grant per lease. The startup
 * follows ADR-0018: the store is migrated and bound first, the lease table is swept, the listeners
 * open, and only then do the loops start. Without it nothing here changes.
 */
import { hostname } from "node:os";
import { join } from "node:path";
import {
  type AgentStageDeps,
  createGitSkillFetcher,
  type HarnessFactory,
  type SkillFetcher,
} from "@agentrail/agent-stage";
import { approvalPolicies } from "@agentrail/approvals";
import { budgetPolicy, costEstimator } from "@agentrail/budgets";
import { compile as compileCel, evaluate as evaluateCel, fromValue } from "@agentrail/cel";
import type {
  Admission,
  FactoryEvent,
  Limits,
  Principal,
  RunActionRequest,
  WorkflowsResponse,
} from "@agentrail/contracts";
import { createEffectors } from "@agentrail/effectors";
import { createGitHubClient, type GitHubClient } from "@agentrail/github";
import type { CredentialStore } from "@agentrail/github-app";
import {
  type Connection,
  createWorkIntake,
  type RejectionNotice,
  reader,
  repository,
  type WorkSourceConfig,
} from "@agentrail/intake";
import type { Price, PriceInput } from "@agentrail/model-proxy";
import { createGitProxyClient } from "@agentrail/net";
import type { SandboxProvider } from "@agentrail/sandbox";
import type { CoreSource, TeamOptions } from "@agentrail/server";
import type { EventStore } from "@agentrail/store";
import {
  buildEvaluators,
  createAgentCheckPublisher,
  createGatePassRunner,
  directoryBlobStore,
  type GitAuth,
  gitChangeSource,
  type JudgeAccess,
  type VerifierSettings,
} from "@agentrail/verify";
import {
  type AgentStageRequest,
  type BlobStore,
  type CompiledFactory,
  type CompiledWorkflow,
  type Coordinator,
  compileFactory,
  createCoordinator,
  createScheduler,
  type Effector,
  type FactoryDocument,
  type GitProxy,
  type Result,
  readFactoryDir,
  type SchedulerOptions,
  workflowEngine,
} from "@agentrail/workflow";
import { agentLoader } from "./agent-loader.ts";
import { gitAuthFor, judgeFrom } from "./gate.ts";
import type { UpArgs } from "./up-args.ts";
import { laneExecutor } from "./up-executor.ts";
import { FACTORY_NET_MISSING, findFactoryNet, superviseGitProxy } from "./up-git-proxy.ts";
import {
  type BotIdentity,
  botIdentity,
  repoResolver,
  repositoryOwner,
  resolverInputs,
} from "./up-github.ts";
import {
  loadPricesFile,
  type ModelProxy,
  spendOf,
  startModelProxy,
  warnUnpricedModels,
} from "./up-model-proxy.ts";
import { createForgeObserver, createReviewBridge } from "./up-reviews.ts";
import { type AgentSandboxes, agentSandboxes, poolRefusal } from "./up-sandboxes.ts";
import {
  checkAuthority,
  liveLease,
  planServeWorkers,
  type ServeWorkersPlan,
  type ServeWorkersRuntime,
  type ServingWorkers,
  serveWorkersAccess,
  startServeWorkers,
  tailnetHosts,
  teamDirectory,
  teamOptions,
} from "./up-serve-workers.ts";
import { runTelemetry } from "./up-telemetry.ts";
import { upConnection } from "./up-verify.ts";

/** What tests (and later adapters) can replace. Everything has a production default. */
export interface AgentsRuntime {
  /** The GitHub connection. Default: the stored App (or GITHUB_TOKEN with --github-token). */
  connection?: Connection;
  credentials?: CredentialStore;
  /** The bot the factory acts as. Default: the App's `<slug>[bot]`, or the token's user. */
  bot?: BotIdentity;
  env?: Record<string, string | undefined>;
  /** Replaces the supervised factory-net git proxy. */
  gitProxy?: GitProxy;
  /** The upstream credential the git proxy adds. Default: the connection's installation token. */
  gitCredential?: AgentStageDeps["gitCredential"];
  /** Model proxy prices (enables dollar caps) and an upstream fetch (tests). */
  prices?: Record<string, Price>;
  modelFetch?: typeof fetch;
  /** The Docker egress gateway's sandboxes (P1-30). */
  gateway?: AgentSandboxes;
  localProvider?: SandboxProvider;
  harnesses?: (request: AgentStageRequest) => Readonly<Record<string, HarnessFactory>>;
  skills?: SkillFetcher;
  /** Where gates and the change source fetch a repository. Default `https://<host>/<slug>.git`. */
  cloneUrl?: (repo: string) => string;
  gitAuth?: GitAuth;
  resolveRepo?: SchedulerOptions["resolveRepo"];
  /** The verifier sandbox for execution gates. Default: Docker. */
  verifier?: VerifierSettings;
  judge?: JudgeAccess;
  /** Intake and GitHub review polling (default 30 s). */
  intervalMs?: number;
  /** The scheduler's idle poll and the run watcher (default 1 s). */
  pollMs?: number;
  /** How often the forge is read after the merge, per subject (default 30 s). */
  observeMs?: number;
  /** How long a live gate that names no checks waits for some to appear (default 2 min). */
  liveGraceMs?: number;
  leaseTtlMs?: number;
  heartbeatMs?: number;
  maxConcurrent?: number;
  telemetryFetch?: typeof fetch;
  now?: () => number;
  /**
   * The engine's monotonic clock, which a lookup effect's redelivery waits on (ADR-0018). Tests
   * across processes speed it up; default `performance.now`.
   */
  coreMonotonic?: () => number;
  /** How long a taken outbox row is hidden before it may be delivered again (default 5 min). */
  effectVisibilityMs?: number;
  /** `--serve-workers`: factory-net's API and data plane, and this machine's key (tests). */
  serveWorkers?: ServeWorkersRuntime;
}

/** The coordinator the server calls; `fallback` takes actions on runs the engine doesn't know. */
export type RoutedCoordinator = Coordinator & {
  fallback?: (runId: string, action: RunActionRequest) => Promise<Result<void>>;
};

export type AgentsStarted = {
  coordinator: RoutedCoordinator;
  blobs: BlobStore;
  workflows: () => WorkflowsResponse;
  factory: CompiledFactory;
  modelProxy: ModelProxy;
  engine: ReturnType<typeof workflowEngine>;
  scheduler: ReturnType<typeof createScheduler>;
  /** One intake scan and one review pass now (tests; the loops do this on their own). */
  pollOnce(): Promise<void>;
  /** `--serve-workers`: who this coordinator is, and where workers and replicas reach it. */
  serving: ServingWorkers | undefined;
  /** `--serve-workers`: what the server serves the team from (directory, changes, nodes). */
  team: TeamOptions | undefined;
  /** Starts the loops. `url` is the web app's base URL, for pull request bodies and check runs. */
  start(url: string): void;
  close(): Promise<void>;
};

export { agentLoader };

/** The workflow engine's node id: every Phase 1 store's writer (ADR-0018), and a team's. */
export const WORKFLOW_NODE = "workflow";

const fail = (message: string): never => {
  throw new Error(message);
};

/**
 * The effectors' names, approval needs and guarantees, without a client (for compile and the
 * engine). Every guarantee is carried (M6): the engine reads an undeclared one as `lookup`, and
 * the scheduler refuses an approval effector (the merge) that doesn't declare `idempotent`.
 */
export const EFFECTOR_SHAPES: readonly Pick<Effector, "name" | "requiresApproval" | "guarantee">[] =
  createEffectors({
    client: createGitHubClient({
      baseUrl: "https://github.invalid",
      tokenProvider: { readOnly: true, getToken: async () => ({ ok: true, value: "" }) },
    }),
    owner: "none",
    botLogin: "none",
    runBaseUrl: "http://127.0.0.1",
  }).map((e) => {
    // ADR-0018: how each effect may be replayed. Without it mark_ready would count as `lookup`,
    // and the merge (which requires approval) wouldn't start at all.
    if (e.guarantee === undefined) throw new Error(`${e.name} declares no delivery guarantee`);
    return { name: e.name, requiresApproval: e.requiresApproval, guarantee: e.guarantee };
  });

/** The workflows view (`GET workflows`) from the compiled factory. */
export function workflowsResponse(factory: CompiledFactory): WorkflowsResponse {
  return factory.workflows.map((w) => ({
    name: w.pin.name,
    version: w.pin.version,
    digest: w.pin.digest,
    ...(w.definition.metadata.description === undefined
      ? {}
      : { description: w.definition.metadata.description }),
    source: { path: w.source.file, ...(w.source.extends ? { extends: w.source.extends } : {}) },
    stages: w.definition.spec.stages.map((s) => ({
      id: s.id,
      kind: s.kind,
      ...(s.when === undefined ? {} : { when: s.when }),
      ...(s.kind === "agent" ? { agent: s.agent ?? s.id } : {}),
      ...((s.kind === "agent" || s.kind === "gate" || s.kind === "verify_live") && s.gates
        ? { gates: s.gates }
        : {}),
      ...(s.kind === "approval" ? { approval: s.policy } : {}),
      ...(s.kind === "effect" ? { effector: s.effector } : {}),
    })),
    intake: factory.intake
      .filter((i) => i.workflow.split("@")[0] === w.pin.name)
      .map((i) => ({
        source: i.type,
        ...(i.filter ? { filter: JSON.stringify(i.filter) } : {}),
      })),
  }));
}

/** CEL for intake `when` and dedupe-key templates, declaring each binding by its value. */
function intakeCel(expression: string, bindings: Record<string, unknown>) {
  const variables = Object.fromEntries(Object.entries(bindings).map(([k, v]) => [k, fromValue(v)]));
  const compiled = compileCel(expression, { variables } as never);
  if (!compiled.ok) return { ok: false as const, error: compiled.errors[0]?.message ?? "invalid" };
  const result = evaluateCel(compiled.program, bindings);
  return result.ok
    ? { ok: true as const, value: result.value }
    : { ok: false as const, error: result.error.message };
}

const REJECTION: Record<string, string> = {
  requester_not_admitted:
    "The factory didn't start work on this issue: whoever labels or assigns an issue for the factory needs write access to the repository.",
  requester_unknown:
    "The factory didn't start work on this issue: it couldn't tell who labelled or assigned it.",
};

/** The run's own limits: the workflow's defaults over the factory's. */
function limitsOf(config: CompiledWorkflow | undefined): Limits {
  return {
    ...(config?.factoryDefaults.limits ?? {}),
    ...(config?.definition.spec.defaults?.limits ?? {}),
  };
}

export async function prepareAgents(input: {
  args: UpArgs;
  /** The directory holding `.factory/`. */
  root: string;
  /** Where relative paths on the command line (`--prices`) resolve. Default: the process's. */
  cwd?: string;
  stateDir: string;
  store: EventStore;
  source: CoreSource;
  owner: Principal;
  version: string;
  rt: AgentsRuntime;
  warn: (message: string) => void;
  /** `--serve-workers`: the identity and addresses `factory up` already decided. */
  plan?: ServeWorkersPlan;
}): Promise<AgentsStarted> {
  const { args, rt, source, owner, warn } = input;
  const env = rt.env ?? process.env;
  const now = rt.now ?? Date.now;

  // 1. Configuration: .factory/ compiled, with its agents.
  const factoryDir = join(input.root, ".factory");
  const docs = readFactoryDir(factoryDir);
  if (!docs.ok)
    return fail(
      `cannot read ${factoryDir}: ${docs.error.map((e) => `${e.file}: ${e.message}`).join("; ")}`,
    );
  const documents: FactoryDocument[] = docs.value;
  const compiled = await compileFactory(documents, {
    loadAgent: agentLoader(factoryDir),
    effectors: EFFECTOR_SHAPES.map((e) => e.name),
  });
  if (!compiled.ok)
    return fail(
      `.factory/ doesn't compile:\n${compiled.error.map((e) => `  ${e.file}${e.path ? ` ${e.path}` : ""}: ${e.message}`).join("\n")}`,
    );
  const factory = compiled.value;

  // Prices: `--prices <file>` lets the model proxy enforce each run's dollar cap. Without a
  // price a model keeps only the token cap, and the warning says which workflows that affects.
  let prices: PriceInput | undefined = rt.prices;
  if (args.prices) {
    const loaded = loadPricesFile(args.prices, input.cwd ?? process.cwd());
    if (!loaded.ok)
      return fail(
        `--prices ${args.prices}: ${loaded.error.message}${loaded.error.problems.map((p) => `\n  ${p}`).join("")}`,
      );
    prices = loaded.value;
  }
  warnUnpricedModels(factory, prices, warn);
  const factoryDoc = documents.find(
    (d) => (d.data as { kind?: unknown } | null)?.kind === "Factory",
  )?.data as
    | { spec?: { intake?: { sources?: WorkSourceConfig[]; admission?: Admission } } }
    | undefined;
  const intakeSources: WorkSourceConfig[] = [
    ...(factoryDoc?.spec?.intake?.sources ?? []),
    ...factory.workflows.flatMap((w) =>
      (w.definition.spec.intake?.sources ?? []).map((s) => ({
        ...(s as WorkSourceConfig),
        workflow: w.pin.name,
      })),
    ),
  ];

  // `--serve-workers`: who this coordinator is, and where it listens. Checked before anything
  // starts; the store is bound to it by the engine's first transaction (below).
  const plan =
    input.plan ??
    (args.serveWorkers
      ? planServeWorkers(args, input.stateDir, input.cwd ?? process.cwd(), rt.serveWorkers)
      : undefined);

  // 2. Where agents may run.
  const sandboxes = agentSandboxes({
    devLocal: args.devUnsafeLocalSandbox === true,
    ...(rt.gateway ? { gateway: rt.gateway } : {}),
    env,
    ...(rt.localProvider ? { localProvider: rt.localProvider } : {}),
  });
  const pools = new Map<string, CompiledWorkflow["pools"][string]>();
  for (const w of factory.workflows)
    if (w.definition.spec.stages.some((s) => s.kind === "agent"))
      for (const [name, spec] of Object.entries(w.pools)) pools.set(name, spec);
  // A coordinator serving workers runs no agent itself: each worker checks its own sandboxes.
  const refusals = plan
    ? []
    : [...pools].map(([name, spec]) =>
        poolRefusal(name, spec, sandboxes, { devLocal: args.devUnsafeLocalSandbox === true }),
      );
  if (pools.size > 0 && refusals.length > 0 && refusals.every((r) => r !== undefined))
    fail(`no pool can run agents here:\n${refusals.map((r) => `  ${r}`).join("\n")}`);
  for (const r of refusals) if (r) warn(r);
  // Docker and the gateway image, checked now rather than at the first agent stage.
  if (
    !plan &&
    rt.gateway?.preflight &&
    [...pools.values()].some((spec) =>
      spec.providers.some((p) => rt.gateway?.types.includes(p.type)),
    )
  )
    for (const problem of rt.gateway.preflight()) warn(problem);
  if (args.devUnsafeLocalSandbox)
    warn(
      "--dev-unsafe-local-sandbox: agents run on this machine without isolation, as you, with your files and network. Use it only for development.",
    );

  // 3. GitHub: the connection, the bot, the repositories.
  const connection =
    rt.connection ??
    (await upConnection(args.app, rt.credentials, env.GITHUB_TOKEN, args.githubToken));
  const github: GitHubClient = createGitHubClient({
    baseUrl: connection.baseUrl,
    tokenProvider: connection.tokenProvider,
    ...(connection.fetch ? { fetch: connection.fetch } : {}),
  });
  const host = connection.host;
  const web = host === "github.com" ? "https://github.com" : `https://${host}`;
  const bot = rt.bot ?? (await defaultBot(github, args, rt));
  const repos = [
    ...new Set(
      [
        ...(args.repos ?? []),
        ...intakeSources.flatMap((s) => {
          const listed = s.filter?.repos;
          return Array.isArray(listed) ? listed : [];
        }),
      ].map(repository),
    ),
  ];
  const owned = repositoryOwner(repos);
  if (!owned.ok) fail(owned.error.message);
  const repoOwner = (owned as { value: string }).value;

  // 4. Storage and the change source.
  const blobs = directoryBlobStore(join(input.stateDir, "evidence"));
  const gitAuth = rt.gitAuth ?? gitAuthFor(connection.tokenProvider, web);
  const cloneUrl = rt.cloneUrl ?? ((slug: string) => `${web}/${slug}.git`);
  const changes = gitChangeSource({
    cloneUrl,
    gitAuth,
    cacheDir: join(input.stateDir, "changes"),
    author: { login: bot.login, kind: "bot" },
  });

  // 5. The proxies. factory-net first: without it no agent can clone.
  let gitProxy = rt.gitProxy;
  let supervised: Awaited<ReturnType<typeof superviseGitProxy>> | undefined;
  // On the tailnet the git sessions are factory-net node's own: its data plane forwards a
  // relayed worker's git traffic to them.
  if (!gitProxy && plan?.tailnet)
    gitProxy = createGitProxyClient({ socketPath: plan.tailnet.socketPath });
  if (!gitProxy) {
    const binary = findFactoryNet(env);
    if (!binary) fail(FACTORY_NET_MISSING);
    // A coordinator (`--serve-workers`) keeps its git proxy across its own restart, for as long
    // as a session lives, so a running attempt keeps its session (P2-R2a H4, P2-F35).
    supervised = await superviseGitProxy({
      binary: binary as string,
      onLog: warn,
      ...(plan ? { keepFor: input.stateDir } : {}),
    });
    if (!supervised.ok) fail(`the git proxy didn't start: ${supervised.error.message}`);
    gitProxy = (supervised as Extract<typeof supervised, { ok: true }>).value.proxy;
  }
  const modelProxy = await startModelProxy({
    env,
    log: warn,
    ...(prices ? { prices } : {}),
    // A run active before a restart keeps only what is left of its caps: the engine's log
    // remembers its spend, so the proxy's ceiling doesn't start over at the full limit.
    async spentBy(runId) {
      const view = await engine.view(runId);
      return view ? spendOf(view.usage) : undefined;
    },
    ...(rt.modelFetch ? { fetch: rt.modelFetch } : {}),
    // A lease's token works only while its lease is live in this store (ADR-0018).
    ...(plan
      ? {
          live: ({ leaseId }) => liveLease(input.store, leaseId, now()),
          leaseFile: join(input.stateDir, "model-leases.json"),
        }
      : {}),
    now,
  });
  const stopProxies = async () => {
    await modelProxy.close();
    if (supervised?.ok) await supervised.value.close();
  };
  if (modelProxy.providers.length === 0)
    warn(
      "no model API key in the environment (ANTHROPIC_API_KEY or OPENAI_API_KEY): agent stages will fail at their first model call",
    );

  // 6. Effectors, built once the web app's URL is known.
  let baseUrl = "http://127.0.0.1";
  let built: Effector[] | undefined;
  const real = () =>
    (built ??= createEffectors({
      client: github,
      owner: repoOwner,
      botLogin: bot.login,
      runBaseUrl: baseUrl,
    }));
  const checks = createAgentCheckPublisher({
    github,
    runEvents: (runId) => runEvents(source, runId),
    changes,
    detailsUrl: (runId) => `${baseUrl}/runs/${encodeURIComponent(runId)}`,
    isolation: rt.verifier?.isolation === "local" ? "direct" : "container",
  });
  const effectors: Effector[] = EFFECTOR_SHAPES.map((shape) => ({
    ...shape,
    async apply(request, signal) {
      const effector = real().find((e) => e.name === shape.name);
      if (!effector)
        return {
          ok: false,
          error: { code: "unknown_effector", message: shape.name },
          retryable: false,
        };
      const result = await effector.apply(request, signal);
      // The 1a check run attaches to the PR once it exists.
      if (shape.name === "github.open_pull_request" && result.ok) {
        const r = result.result as { number?: unknown; url?: unknown };
        // The PR is open whatever happens to the check run: never let it fail the effect.
        if (typeof r.number === "number" && typeof r.url === "string") {
          const published = await checks
            .publish(
              request.runId,
              { pull: { number: r.number, url: r.url }, workItem: request.workItem },
              AbortSignal.timeout(120_000),
            )
            .catch((error: unknown) => ({
              ok: false as const,
              error: { message: error instanceof Error ? error.message : String(error) },
            }));
          if (!published.ok) warn(`check run for ${request.runId}: ${published.error.message}`);
        }
      }
      return result;
    },
  }));

  // 7. The engine.
  const notify = () => void source.sync().catch(() => undefined);
  const store: EventStore = {
    async transaction(work) {
      const result = await input.store.transaction(work);
      notify();
      return result;
    },
    close: () => input.store.close(),
  };
  const engine = workflowEngine({
    store,
    node: WORKFLOW_NODE,
    blobs,
    approvals: approvalPolicies(),
    budget: budgetPolicy(),
    effectors,
    identity: { owner, agent: bot.principal, overrideActors: [owner] },
    describeChange: (git) => changes.stats(git),
    clock: now,
    // A team's coordinator runs the directory in the same engine as the runs (P2-24).
    ...(plan ? { directory: teamDirectory } : {}),
    ...(plan || rt.coreMonotonic
      ? {
          core: {
            ...(plan ? { identity: plan.identity } : {}),
            ...(rt.coreMonotonic ? { monotonic: rt.coreMonotonic } : {}),
          },
        }
      : {}),
  });
  // Startup step 1 (ADR-0018): migrate and bind the store, or say plainly why it can't be.
  try {
    await checkAuthority(engine, plan?.identity);
  } catch (error) {
    await stopProxies();
    throw error;
  }

  // 8. Gate passes, agent stages, the scheduler, the coordinator.
  const judge = rt.judge ?? judgeFrom(env);
  if (typeof judge === "string") warn(`${judge}; gate passes run without the judge`);
  const gates = createGatePassRunner({
    changes,
    async plan(runId, stage) {
      const view = await engine.view(runId);
      if (!view || !(await engine.loadConfig(view.configDigest)))
        return {
          ok: false,
          error: { code: "config_missing", message: "the run's configuration isn't stored" },
        };
      const config = engine.config(view.configDigest) as CompiledWorkflow;
      const def = config.definition.spec.stages.find((s) => s.id === stage.id);
      const runner =
        (def && "runner" in def && typeof def.runner === "string" ? def.runner : undefined) ??
        config.definition.spec.defaults?.runner ??
        config.factoryDefaults.runner;
      return {
        ok: true,
        value: { gates: config.gates, runners: config.runners, ...(runner ? { runner } : {}) },
      };
    },
    runEvents: (runId) => runEvents(source, runId),
    record: (runId, facts) => engine.recordGateEvents(runId, facts),
    blobs,
    evaluators: buildEvaluators({
      github,
      ...(judge && typeof judge !== "string" ? { judge } : {}),
    }),
    verifier: rt.verifier ?? { isolation: "docker", gitAuth },
    checks,
    now,
    onWarning: warn,
  });
  const judgeCatalog = judge && typeof judge !== "string" ? judge.catalog : [];
  async function runConfig(runId: string) {
    const view = await engine.view(runId);
    // What run.created recorded; a run from before Wave 8 reads its pinned configuration.
    if (!view || !(await engine.loadConfig(view.configDigest)))
      throw new Error("missing pinned workflow");
    const workflow = engine.config(view.configDigest);
    if (!workflow) throw new Error("missing pinned workflow");
    return { limits: view.limits ?? limitsOf(workflow), workflow };
  }
  const gitCredential: AgentStageDeps["gitCredential"] =
    rt.gitCredential ??
    (async (_repo, signal) => {
      const provider = connection.tokenProvider;
      if (provider.getTokenWithExpiry) {
        const result = await provider.getTokenWithExpiry(signal);
        if (result.ok) return result;
      } else {
        // Static and legacy providers have no expiry metadata. Re-read them periodically.
        const result = await provider.getToken(signal);
        if (result.ok)
          return { ok: true, value: { token: result.value, expiresAt: now() + 30 * 60_000 } };
      }
      return {
        ok: false,
        error: { code: "credential_unavailable", message: "no installation token" },
      };
    });
  const executor = laneExecutor({
    sandboxes,
    tokens: modelProxy.tokens,
    modelProxyUrl: modelProxy.url,
    judgeCatalog,
    authorLogin: bot.login,
    runConfig,
    deps: {
      gitProxy: gitProxy as GitProxy,
      gitCredential,
      blobs,
      skills: rt.skills ?? createGitSkillFetcher(),
      botIdentity: bot.git,
      clock: now,
    },
    ...(rt.harnesses ? { harnesses: rt.harnesses } : {}),
  });
  // One reader for everything read back from GitHub (reviews, the merge queue, checks after the
  // merge, reverts), so they share its rate-limit backoff.
  const intakeStop = new AbortController();
  const readBack = reader(connection, { until: 0, failures: 0 }, now, intakeStop.signal, warn);
  const observer = createForgeObserver({
    get: readBack.get,
    now,
    ...(rt.liveGraceMs === undefined ? {} : { graceMs: rt.liveGraceMs }),
  });
  const scheduler = createScheduler({
    engine,
    executor,
    gates,
    effectors,
    observer,
    ...(rt.observeMs === undefined ? {} : { observeMs: rt.observeMs }),
    resolveRepo: rt.resolveRepo ?? repoResolver(github, host),
    resolverInputs: resolverInputs(changes),
    workerId: workerId(),
    // A team's coordinator leaves every attempt to its workers, each lease with its own access.
    ...(plan
      ? {
          localWorker: false,
          node: plan.identity.coordinator,
          access: serveWorkersAccess({
            plan,
            gitProxy: gitProxy as GitProxy,
            gitCredential,
            model: modelProxy.leaseTokens({ runConfig, judgeCatalog, authorLogin: bot.login }),
          }),
        }
      : {}),
    ...(rt.leaseTtlMs === undefined ? {} : { leaseTtlMs: rt.leaseTtlMs }),
    ...(rt.effectVisibilityMs === undefined ? {} : { effectVisibilityMs: rt.effectVisibilityMs }),
    // lease.granted records whole seconds, at least one.
    ...(rt.heartbeatMs === undefined ? {} : { heartbeatMs: Math.max(1000, rt.heartbeatMs) }),
    maxConcurrent: args.maxAgents ?? rt.maxConcurrent ?? 2,
    pollMs: rt.pollMs ?? 1000,
    onError: (error) =>
      warn(`scheduler: ${error instanceof Error ? error.message : String(error)}`),
  });
  const coordinator = createCoordinator({
    engine,
    factory,
    // The same normalised table the proxy enforces, so a cold estimate (no history yet) prices
    // its stages instead of saying $0.
    estimator: costEstimator({ prices: modelProxy.prices }),
    history: () => source.ledger(),
    scheduler,
  });

  // 9. Intake: issues and schedules into the coordinator; rejections as a comment.
  const comment = effectors.find((e) => e.name === "github.comment") as Effector;
  let intake: ReturnType<typeof createWorkIntake>;
  try {
    intake = createWorkIntake({
      ...connection,
      cursorPath: join(input.stateDir, `work-intake-${encodeURIComponent(host)}.json`),
      now,
      onError: warn,
      coordinator,
      sources: intakeSources,
      ...(factoryDoc?.spec?.intake?.admission
        ? { admission: factoryDoc.spec.intake.admission }
        : {}),
      repos,
      botLogin: bot.login,
      cel: intakeCel,
      async notifyRejected(notice: RejectionNotice) {
        const result = await comment.apply(
          {
            runId: "intake",
            stage: { id: "intake", attempt: 1 },
            idempotencyKey: `intake:${notice.deliveryId}`
              .replace(/[\s<>]/g, "_")
              .replace(/-{2,}/g, "-"),
            effect: "github.comment",
            workItem: {
              id: "w_intake",
              title: `Issue #${notice.number}`,
              source: { type: "github.issue", externalId: `#${notice.number}`, url: notice.url },
              requester: { kind: "user", id: notice.requester ?? "unknown" },
              domain: "software",
              repo: notice.repo,
              createdAt: new Date(now()).toISOString(),
            },
            params: {
              number: notice.number,
              body:
                REJECTION[notice.reason] ??
                `The factory didn't start work on this issue (${notice.reason}).`,
            },
          },
          intakeStop.signal,
        );
        if (!result.ok) throw new Error(result.error.message);
      },
    });
  } catch (error) {
    // An intake source the poller can't use: stop what already started, then report it.
    await stopProxies();
    return fail(`intake: ${error instanceof Error ? error.message : String(error)}`);
  }

  // 10. GitHub reviews into approvals.
  const reviews = createReviewBridge({
    get: readBack.get,
    runs: engine,
    coordinator,
    identities: { [owner.id.toLowerCase()]: owner },
    now,
    onWarning: warn,
  });

  const telemetry = runTelemetry({
    env,
    runEvents: (runId) => runEvents(source, runId),
    version: input.version,
    ...(rt.telemetryFetch ? { fetch: rt.telemetryFetch } : {}),
    onWarning: warn,
  });

  // 11. `--serve-workers`: sweep the lease table, then open the data plane and the listeners
  // (ADR-0018's startup steps 2 and 3). The loops start after them, in `start`.
  let serving: ServingWorkers | undefined;
  if (plan) {
    try {
      serving = await startServeWorkers({
        plan,
        stateDir: input.stateDir,
        engine,
        scheduler,
        store: input.store,
        source,
        blobs,
        owner,
        pools: [...pools.keys()],
        modelProxyUrl: modelProxy.url,
        heartbeatMs: Math.max(1000, rt.heartbeatMs ?? Math.floor((rt.leaseTtlMs ?? 60_000) / 3)),
        log: (line) => warn(line),
        warn,
      });
    } catch (error) {
      intakeStop.abort();
      await intake.close().catch(() => undefined);
      await stopProxies();
      await telemetry.close();
      return fail(`can't serve workers: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // The web app on the tailnet (`--web-port`), behind factory-net, answering only its own names.
  let webTailnet: NonNullable<TeamOptions["tailnet"]> | undefined;
  if (plan?.tailnet && args.webPort !== undefined) {
    try {
      webTailnet = {
        net: plan.tailnet.net,
        stateDir: input.stateDir,
        port: args.webPort,
        hosts: await tailnetHosts(plan.tailnet.net, args.webPort),
      };
    } catch (error) {
      await serving?.close();
      intakeStop.abort();
      await intake.close().catch(() => undefined);
      await stopProxies();
      await telemetry.close();
      return fail(error instanceof Error ? error.message : String(error));
    }
  }

  // 12. Loops.
  const stop = new AbortController();
  let schedulerRun: Promise<void> | undefined;
  const timers: ReturnType<typeof setTimeout>[] = [];
  let previous = new Set<string>();
  async function watchRuns() {
    const active = new Set(await engine.active());
    const ended = [...previous].filter((r) => !active.has(r));
    previous = active;
    modelProxy.tokens.revokeEnded(active);
    await telemetry.runsEnded(ended);
  }
  function every(ms: number, work: () => Promise<unknown>) {
    let running = false;
    const loop = async () => {
      if (stop.signal.aborted) return;
      if (!running) {
        running = true;
        try {
          await work();
        } catch (error) {
          warn(error instanceof Error ? error.message : String(error));
        } finally {
          running = false;
        }
      }
      if (!stop.signal.aborted) timers.push(setTimeout(loop, ms));
    };
    void loop();
  }
  async function pollAll() {
    await intake.poll();
    await reviews.poll();
  }
  /** A scan that starts now: one already in flight is waited for first. */
  async function pollOnce() {
    await intake.poll();
    await pollAll();
  }
  let closing: Promise<void> | undefined;

  return {
    coordinator: routed(coordinator, engine),
    blobs,
    workflows: () => workflowsResponse(factory),
    factory,
    modelProxy,
    engine,
    scheduler,
    pollOnce,
    serving,
    team:
      plan && serving
        ? {
            ...teamOptions({
              node: plan.identity.coordinator,
              engine,
              nodes: () => (serving as ServingWorkers).nodes(),
            }),
            ...(webTailnet ? { tailnet: webTailnet } : {}),
          }
        : undefined,
    start(url) {
      baseUrl = url;
      schedulerRun = scheduler.run(stop.signal);
      every(rt.intervalMs ?? 30_000, pollAll);
      every(rt.pollMs ?? 1000, watchRuns);
    },
    close() {
      closing ??= (async () => {
        // No worker claims anything more once the coordinator is stopping.
        await serving?.close();
        stop.abort();
        intakeStop.abort();
        for (const t of timers) clearTimeout(t);
        await intake.close().catch(() => undefined);
        await schedulerRun;
        await watchRuns().catch(() => undefined);
        await sandboxes.close?.();
        await stopProxies();
        await telemetry.close();
      })();
      return closing;
    },
  };
}

/** The bot: the App's `<slug>[bot]`, or, for a token, its user. */
async function defaultBot(
  github: GitHubClient,
  args: UpArgs,
  rt: AgentsRuntime,
): Promise<BotIdentity> {
  const signal = AbortSignal.timeout(30_000);
  if (!args.githubToken) {
    const store =
      rt.credentials ?? (await import("@agentrail/github-app")).platformCredentialStore();
    const listed = await store.list();
    if (listed.ok) {
      const apps = listed.value.apps.filter((a) => args.app === undefined || a.slug === args.app);
      if (apps.length === 1 && apps[0]) return botIdentity(github, apps[0].slug, signal);
    }
  }
  const user = await github.request(
    "user",
    (v) => {
      const login = (v as { login?: unknown } | null)?.login;
      if (typeof login !== "string") throw Error("not a user");
      return login;
    },
    { signal },
  );
  if (!user.ok) return fail(`cannot tell who the factory acts as: ${user.error.message}`);
  return {
    login: user.value,
    principal: { kind: "bot", id: user.value, displayName: user.value },
    git: { name: user.value, email: `${user.value}@users.noreply.github.com` },
  };
}

/** This process as a lease holder: a valid node id (`NodeId`), unique per process. */
export function workerId(): string {
  const host =
    hostname()
      .replace(/[^A-Za-z0-9_.-]/g, "-")
      .replace(/^[^A-Za-z0-9]+/, "") || "host";
  return `${host.slice(0, 40)}-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
}

/** Every event of a run, in log order. */
export async function runEvents(source: CoreSource, runId: string): Promise<FactoryEvent[]> {
  await source.sync();
  const out: FactoryEvent[] = [];
  let after: FactoryEvent["id"] | undefined;
  for (;;) {
    const page = await source.events({ runId, limit: 500, ...(after ? { after } : {}) });
    if (!page.ok) return out;
    out.push(...page.events);
    if (page.events.length < 500) return out;
    after = page.events.at(-1)?.id;
  }
}

/**
 * The coordinator the server calls. Actions on a run the engine doesn't know (a verify-only run
 * of `--verify`) go to `fallback`, which today handles `rerun_gate`.
 */
function routed(
  coordinator: Coordinator,
  engine: ReturnType<typeof workflowEngine>,
): RoutedCoordinator {
  const out: RoutedCoordinator = {
    submitWorkItem: (r) => coordinator.submitWorkItem(r),
    recordIntake: (p) => coordinator.recordIntake(p),
    estimate: (r) => coordinator.estimate(r),
    async act(runId, action, actor, key, ...rest: unknown[]) {
      if (out.fallback && (await engine.view(runId)) === null) return out.fallback(runId, action);
      return (coordinator.act as (...a: unknown[]) => Promise<Result<void>>)(
        runId,
        action,
        actor,
        key,
        ...rest,
      );
    },
  };
  return out;
}
