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
 * | context | up-context.ts: the context domain in the engine (solo mode too), and its service for the server |
 * | settings and secrets of the integrations | up-integrations.ts: `spec.integrations` and the push sources in factory.yaml, secrets from up-secrets.ts |
 * | MCP | up-mcp.ts: the broker, the supervised gateway, preflight, each local attempt's binding, the connection routes |
 * | push intake | up-intake.ts: webhooks (`--hooks-port`), the relay, Linear (its effectors too) |
 * | people | up-people.ts: the Slack app, the link page, web push, the notification outbox |
 * | factory MCP | up-factory-mcp.ts at `/mcp`: a session claims its own run's attempt (`Dispatcher.claimRun`) |
 * | findings | up-findings.ts: the weekly findings report on this coordinator's timer (P2-44) |
 * | previews | up-previews.ts: the in-process worker's preview gate, on 127.0.0.1 in solo mode (ADR-0020, P2-41) |
 * | team policy | up-policy.ts: the `team_policy` domain in the engine; its read and set for the server (P2-47) |
 * | live sessions | up-wave4-sessions.ts: one ring of each lease's harness events, `runSession`'s stream (ADR-0020 §5) |
 * | task profiles' resources | up-wave4-resources.ts over up-resources.ts: resolved from `.factory/resources` at HEAD when the request is built (ADR-0019 §7, P2-46) |
 * | path reservations | `contextReservations` (@agentrail/workflow) over the context service, given to the dispatcher (`reserveThrough`, P2-40b, P2-49) |
 * | the context prompt's paths, the preview range | up-wave4-wiring.ts: a branch's partition paths (`pathsFor`), `--preview-ports` for the dispatcher (`previewsOn`) |
 *
 * `prepareAgents` builds everything and checks what can be checked before anything starts (the
 * configuration compiles, every secret it names is stored, a pool can run agents, a GitHub
 * identity, factory-net, the store's authority). It sweeps the lease table (in solo mode too)
 * before any listener opens, and only then opens the input gate that everything the server calls
 * passes (P2-R3a M7). `start(url)` starts the loops once the server listens. `close()` first stops
 * input (`stopInput`: the gate admits nothing more, and what it admitted finishes; `factory up`
 * calls it before closing the server), then stops the rest in reverse order: the worker
 * listeners, Slack and the webhook listener, intake and reviews, then the scheduler (which hands
 * running attempts back), then the MCP gateway and the proxies.
 *
 * With `--serve-workers` (ADR-0014) this process is a team's coordinator: no agent runs here, and
 * every attempt is claimed by a worker (`factory worker`) through the worker routes, with a git
 * session, a model-proxy token and (over the tailnet) a data-plane grant per lease. The startup
 * follows ADR-0018: the store is migrated and bound first, the lease table is swept, the listeners
 * open, and only then do the loops start. Without it nothing here changes.
 */
import { mkdirSync } from "node:fs";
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
  Integrations,
  Limits,
  Principal,
  RunActionRequest,
  WorkflowsResponse,
} from "@agentrail/contracts";
import { createEffectors } from "@agentrail/effectors";
import { factorySessions, sessionMismatch } from "@agentrail/factory-mcp";
import { createGitHubClient, type GitHubClient } from "@agentrail/github";
import type { CredentialStore } from "@agentrail/github-app";
import {
  type Connection,
  type RejectionNotice,
  reader,
  repository,
  type WorkSourceConfig,
} from "@agentrail/intake";
import type { Price, PriceInput } from "@agentrail/model-proxy";
import { createGitProxyClient, createNetClient } from "@agentrail/net";
import type { SandboxProvider } from "@agentrail/sandbox";
import {
  blobPolicies,
  type CoreSource,
  type Serve,
  type StartOptions,
  type TeamOptions,
} from "@agentrail/server";
import type { WebSocketLike } from "@agentrail/slack";
import type { EventStore } from "@agentrail/store";
import {
  buildEvaluators,
  createGatePassRunner,
  createGitBranchIntegrator,
  directoryBlobStore,
  type GitAuth,
  gitChangeSource,
  type JudgeAccess,
  sweepGitIntegrationScratch,
  type VerifierSettings,
} from "@agentrail/verify";
import {
  type AgentStageRequest,
  accessIn,
  type BlobStore,
  type CompiledFactory,
  type CompiledWorkflow,
  type Coordinator,
  compileFactory,
  contextReservations,
  createCoordinator,
  createScheduler,
  type Effector,
  type FactoryDocument,
  type GitProxy,
  isTerminal,
  leaseState,
  type PreflightOptions,
  passRunner,
  type Result,
  readFactoryDir,
  type SchedulerOptions,
  sameFence,
  workflowEngine,
} from "@agentrail/workflow";
import { gatewayMcpServers } from "../../agent-stage/src/harnesses.ts";
import { openEncryptedVault } from "../../broker/src/index.ts";
import { createLinearClient, LINEAR_EFFECTOR_SHAPES } from "../../linear/src/index.ts";
import { type OutboundTransport, outboundTransport } from "../../net/src/outbound-transport.ts";
import type { RelayConnection } from "../../relay/src/client.ts";
import { agentLoader } from "./agent-loader.ts";
import { gitAuthFor, judgeFrom } from "./gate.ts";
import { wireAdmission } from "./up-admission.ts";
import type { UpArgs } from "./up-args.ts";
import { wireChecks } from "./up-checks.ts";
import { wireContext } from "./up-context.ts";
import { wireContextPrompt, wireCoordinatorCredentials } from "./up-context-prompt.ts";
import { laneExecutor } from "./up-executor.ts";
import { factoryMcpGitAccess, wireFactoryMcp } from "./up-factory-mcp.ts";
import { type FindingsSchedule, wireFindings } from "./up-findings.ts";
import { FACTORY_NET_MISSING, findFactoryNet, superviseGitProxy } from "./up-git-proxy.ts";
import {
  type BotIdentity,
  botIdentity,
  repoResolver,
  repositoryOwner,
  resolverInputs,
} from "./up-github.ts";
import { wireIntake } from "./up-intake.ts";
import { intakeWithReplies } from "./up-intake-replies.ts";
import { type IntegrationSettings, loadIntegrations } from "./up-integrations.ts";
import { localMcpHook, remoteMcpAccess, wireMcp } from "./up-mcp.ts";
import type { McpGatewayRuntime } from "./up-mcp-docker.ts";
import {
  agentStagesOf,
  loadPricesFile,
  type ModelProxy,
  spendOf,
  startModelProxy,
  warnUnpricedModels,
} from "./up-model-proxy.ts";
import { peopleDirectoryDomain, wirePeople } from "./up-people.ts";
import { wirePolicy } from "./up-policy.ts";
import { wirePreviews } from "./up-previews.ts";
import { createForgeObserver, createReviewBridge } from "./up-reviews.ts";
import { type AgentSandboxes, agentSandboxes, poolRefusal } from "./up-sandboxes.ts";
import { platformSecretStore, type SecretStore } from "./up-secrets.ts";
import {
  checkAuthority,
  directoryNow,
  liveLease,
  planServeWorkers,
  type ServeWorkersPlan,
  type ServeWorkersRuntime,
  type ServingWorkers,
  serveWorkersAccess,
  serveWorkersMcp,
  startServeWorkers,
  teamDirectory,
  teamOptions,
} from "./up-serve-workers.ts";
import { runTelemetry } from "./up-telemetry.ts";
import { upConnection } from "./up-verify.ts";
import { budgetSnapshot, factoryBudgets, teamPolicyView } from "./up-wave4-budgets.ts";
import { mcpScoped, wireProfileResources } from "./up-wave4-resources.ts";
import { type LiveSessions, liveSessions } from "./up-wave4-sessions.ts";
import { partitionPaths, previewRange } from "./up-wave4-wiring.ts";
import { wireWebTls } from "./up-web-tls.ts";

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
  /** Where the integrations' secrets are (P2-39). Default: the platform's (up-secrets.ts). */
  secrets?: SecretStore;
  /**
   * Every outbound call of the integrations: Slack's Web API, Linear, notifications, OAuth (the
   * DNS-checked transport, P2-30). Tests answer with fakes.
   */
  transport?: OutboundTransport;
  /** Slack's Socket Mode WebSocket. Default the runtime's `WebSocket`. */
  slackWebSocket?: (url: string) => WebSocketLike;
  /** Where the MCP gateway runs. Default: a container on its own Docker network. */
  mcpGateway?: McpGatewayRuntime;
  /** The relay's HTTP client (tests). Default `fetch`. */
  relayFetch?: RelayConnection["fetch"];
  /** Linear's GraphQL endpoint (tests: a loopback fake). */
  linearEndpoint?: string;
  /**
   * Runs solo mode's startup sweep (P2-R3a M7). Default: runs it. Tests hold it, to see that
   * nothing is admitted until it ends.
   */
  startupSweep?: (sweep: () => Promise<boolean>) => Promise<unknown>;
  /** How long shutdown waits for admitted requests (default `DRAIN_MS`, 10 s). */
  drainMs?: number;
}

/** What `factory up` passes `startServer` for Wave 3 (P2-38's options and P2-39's mounts). */
export type AgentsServerOptions = Pick<
  StartOptions,
  | "context"
  | "wave4"
  | "connections"
  | "push"
  | "link"
  | "mcp"
  | "factoryMcpSessions"
  | "factoryMcpSessionRevoke"
>;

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
  /** Context, connections, push, the Slack link page and the factory MCP, for the server. */
  server: AgentsServerOptions;
  /** The integrations as configured (P2-39). */
  integrations: IntegrationSettings;
  /**
   * The weekly findings schedule (P2-44), started by `start`. `tick()` waits for a tick in
   * progress (ticks run one at a time), then looks again (tests).
   */
  findings: FindingsSchedule;
  /**
   * The coordinator's one ring of live harness events (ADR-0020 §5), which `runSession` reads.
   * P2-40b's `sessionEvents` handler appends to it.
   */
  sessions: LiveSessions;
  /**
   * What each attempt's request is given as its context pack and intent briefing (P2-42), built
   * with a fanout branch's partition paths (P2-49): the one the scheduler's request builder calls
   * (tests). Undefined without a context service.
   */
  contextPrompt: ReturnType<typeof wireContextPrompt>;
  /** The webhook listener (`--hooks-port`), once started. */
  hooks: { port: number } | undefined;
  /**
   * The factory MCP at `/mcp`, once `start` gave it the server's origin: its session issuer is
   * the coordinator's (`sessions.issue`), for the gateway's upstream credential path.
   */
  factoryMcp(): ReturnType<typeof wireFactoryMcp> | undefined;
  /** Starts the loops. `url` is the web app's base URL, for pull request bodies and check runs. */
  start(url: string): void;
  /**
   * Admits no more input from the server or a listener, and waits (at most `drainMs`) for what
   * was admitted (P2-R3a M7). `close` does this first; `factory up` calls it before it closes
   * the server, so a request in flight finishes against services that are still running.
   */
  stopInput(): Promise<void>;
  /** The input gate's state, and how many admitted calls are running (tests, diagnostics). */
  input: Pick<InputGate, "state" | "inFlight">;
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

/**
 * The pools of every workflow that runs agents: what a pool check refuses here, and what a worker
 * may serve. A workflow whose agents are all fanout branches runs agents too (P2-R3a H6).
 */
export function agentPools(
  factory: CompiledFactory,
): Map<string, CompiledWorkflow["pools"][string]> {
  const pools = new Map<string, CompiledWorkflow["pools"][string]>();
  for (const w of factory.workflows)
    if (agentStagesOf(w).length > 0)
      for (const [name, spec] of Object.entries(w.pools)) pools.set(name, spec);
  return pools;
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
  /** The runtime's HTTP server, for the webhook listener (`--hooks-port`). */
  serve?: Serve;
}): Promise<AgentsStarted> {
  const { args, rt, source, owner, warn } = input;
  const env = rt.env ?? process.env;
  const now = rt.now ?? Date.now;
  const textCredentials = wireCoordinatorCredentials(env, now, warn);
  /** Closed until recovery is done, and again from the start of shutdown (P2-R3a M7). */
  const gate = inputGate();

  // 1. Configuration: .factory/ compiled, with its agents.
  const factoryDir = join(input.root, ".factory");
  const docs = readFactoryDir(factoryDir);
  if (!docs.ok)
    return fail(
      `cannot read ${factoryDir}: ${docs.error.map((e) => `${e.file}: ${e.message}`).join("; ")}`,
    );
  // `.factory/resources`, the resource catalog, isn't read as configuration (`readFactoryDir`).
  const documents: FactoryDocument[] = docs.value;
  const factoryDoc = documents.find(
    (d) => (d.data as { kind?: unknown } | null)?.kind === "Factory",
  )?.data as
    | {
        metadata?: { name?: string };
        spec?: {
          intake?: { sources?: WorkSourceConfig[]; admission?: Admission };
          integrations?: Integrations;
        };
      }
    | undefined;
  const configured = factoryDoc?.spec?.integrations;
  // Linear's effectors exist only where Linear is configured (P2-34).
  const extraShapes = configured?.linear ? LINEAR_EFFECTOR_SHAPES : [];
  const effectorNames = [...EFFECTOR_SHAPES, ...extraShapes].map((e) => e.name);
  const compiled = await compileFactory(documents, {
    loadAgent: agentLoader(factoryDir),
    effectors: effectorNames,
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
  const intakeSources: WorkSourceConfig[] = [
    ...(factoryDoc?.spec?.intake?.sources ?? []),
    ...factory.workflows.flatMap((w) =>
      (w.definition.spec.intake?.sources ?? []).map((s) => ({
        ...(s as WorkSourceConfig),
        workflow: w.pin.name,
      })),
    ),
  ];

  // The integrations' settings and secrets (P2-39), all checked before anything starts. Nothing
  // is read from the credential store unless something is configured.
  const integrations = await loadIntegrations({
    integrations: configured,
    sources: intakeSources,
    factory,
    name: factoryDoc?.metadata?.name ?? "factory",
    secrets: () => textCredentials.secretStore(rt.secrets ?? platformSecretStore()),
    hooks: args.hooksPort !== undefined,
  });
  for (const w of integrations.warnings) warn(w);
  const transport = rt.transport ?? outboundTransport;
  const transportFetch = ((input: string | URL | Request, init?: RequestInit) =>
    transport(
      new URL(input instanceof Request ? input.url : String(input)),
      init ?? {},
    )) as typeof fetch;

  /** The MCP wiring, once it runs (after the store's authority is settled, step 7). */
  let mcp: Awaited<ReturnType<typeof wireMcp>> | undefined;

  // Push intake (P2-34): built now, started once the coordinator exists. Its effectors (Linear's)
  // join the engine's and the scheduler's.
  const pushSettings = integrations.push;
  const linearSettings = pushSettings?.linear;
  const pushWiring = pushSettings
    ? wireIntake({
        stateDir: input.stateDir,
        sources: pushSettings.sources,
        sourceSecrets: pushSettings.sourceSecrets,
        ...(factoryDoc?.spec?.intake?.admission
          ? { admission: factoryDoc.spec.intake.admission }
          : {}),
        cel: intakeCel,
        ...(args.hooksPort !== undefined && input.serve
          ? { hooks: { serve: input.serve, port: args.hooksPort } }
          : {}),
        relays: pushSettings.relays.map((r) => ({
          connection: { origin: r.origin, ...(rt.relayFetch ? { fetch: rt.relayFetch } : {}) },
          endpoint: { sourceId: r.sourceId, endpointId: r.endpointId, privateKey: r.privateKey },
        })),
        ...(linearSettings
          ? {
              linear: {
                sourceId: linearSettings.sourceId,
                organizationId: linearSettings.organizationId,
                appUserId: linearSettings.appUserId,
                poll: linearSettings.poll,
                client: createLinearClient({
                  token: () => linearSettings.token(),
                  fetch: transportFetch,
                  now,
                  ...(rt.linearEndpoint
                    ? {
                        endpoint: rt.linearEndpoint,
                        loopbackTest: rt.linearEndpoint.startsWith("http://127.0.0.1"),
                      }
                    : {}),
                }),
              },
            }
          : {}),
        now,
        onWarning: warn,
      })
    : undefined;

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
  const pools = agentPools(factory);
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
        // An issue source's repositories, and the one a push source (Sentry, Linear) works on.
        ...intakeSources.flatMap((s) => {
          const listed = s.filter?.repos;
          const one = s.filter?.repo;
          return [
            ...(Array.isArray(listed) ? listed : []),
            ...(typeof one === "string" ? [one] : []),
          ];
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
    await mcp?.close().catch((error: unknown) => warn(`MCP: ${String(error)}`));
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
  const checks = wireChecks({
    path: join(input.stateDir, "check-publications.json"),
    source,
    now,
    warn,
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
  effectors.push(...(pushWiring?.effectors ?? []));

  // 7. The engine, with the context domain (solo mode too) and, with MCP, the connection check.
  const context = wireContext({ store: input.store, clock: now });
  // The team policy (P2-47, ADR-0019 §2): its domain on the `team_policy` stream, solo mode too
  // (the server answers 404 there).
  const policy = wirePolicy();
  const mcpSettings = integrations.mcp;
  // The servers are known now; the check is the broker's once it runs (below, after the store's
  // authority is settled). A check asked before that is one that couldn't run, never an empty one.
  const preflight: PreflightOptions | undefined = mcpSettings && {
    actor: `bot:${mcpSettings.team}`,
    server(name) {
      const upstream = mcpSettings.upstreams.find((u) => u.server === name);
      return upstream && { resource: upstream.resource, scopes: [...upstream.scopes] };
    },
    check: {
      check: (request, signal) =>
        mcp
          ? mcp.preflight.check.check(request, signal)
          : Promise.resolve({
              ok: false as const,
              error: {
                code: "mcp_preflight_unavailable",
                message: "MCP connection check unavailable",
              },
            }),
    },
  };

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
    domains: [...context.domains, ...policy.domains],
    // A team's policy (ADR-0019 §3), read from the policy domain's projection: a run's pin is
    // checked against it when it starts. Solo mode has none.
    ...(plan ? { teamPolicy: { view: teamPolicyView } } : {}),
    ...(preflight ? { preflight } : {}),
    // A team's coordinator runs the directory in the same engine as the runs (P2-24), with the
    // Slack link command only trusted local code submits (P2-31).
    ...(plan ? { directory: { ...teamDirectory, domain: peopleDirectoryDomain() } } : {}),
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
  const contextService = context.attach(engine.core.handle);
  const policyService = policy.attach(engine.core);
  // Live sessions (ADR-0020 §5): one ring for this coordinator.
  const sessions = liveSessions(now);
  // P2-42, P2-46 (ADR-0019 §8): each attempt's context pack and intent briefing, built when the
  // coordinator builds its request, so a remote worker's prompt has them too. Another run's title
  // isn't passed (`runTitle`): its requester may not be allowed to see it. A fanout branch's
  // paths are its partition's (P2-F74, P2-49); no contract names a work item's seeds, so none.
  const contextPrompt = wireContextPrompt({
    service: contextService,
    credentials: textCredentials.credentials,
    clock: now,
    pathsFor: partitionPaths(engine),
    onWarning: warn,
  });

  // MCP (P2-30): the broker over the durable vault, and the supervised gateway. Its connection
  // routes are mounted once, by the server (`connections`), behind its authentication.
  if (mcpSettings)
    try {
      const vaultDir = join(input.stateDir, "mcp");
      mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
      mcp = await wireMcp({
        stateDir: input.stateDir,
        team: mcpSettings.team,
        clientKey: mcpSettings.clientKey,
        // The grants are encrypted in the state directory; the key never is (up-secrets.ts).
        vault: await openEncryptedVault(join(vaultDir, "vault.bin"), {
          keychain: { getKey: async () => mcpSettings.vaultKey },
        }),
        grants: mcpSettings.grants,
        upstreams: mcpSettings.upstreams,
        ...(mcpSettings.clientUrl ? { clientUrl: mcpSettings.clientUrl } : {}),
        connectionsChanged: () => engine.connectionsChanged(),
        // A team's coordinator: its stable id, and the run's requester where the directory knows
        // them, for a server whose `grant` is `requester` (P2-F47, R3c H2). Solo: the team's grant.
        ...(plan
          ? {
              coordinatorId: plan.identity.coordinator,
              // The requester as recorded, and only while a current directory user with a role:
              // `aliases` reach past bindings, which may exclude but never grant (ADR-0015).
              requester: async (runId: string) => {
                const who = (await engine.view(runId))?.workItem?.requester;
                if (who?.kind !== "user") return undefined;
                const view = await directory();
                return view.user(who.id) && view.roles(who).length > 0 ? who : undefined;
              },
            }
          : {}),
        onError: (error) => warn(`MCP: ${error.message}`),
        ...(rt.mcpGateway ? { gateway: rt.mcpGateway } : {}),
        transport,
        now,
      });
      sandboxes.useMcp?.({ gateway: mcp.gateway, resolveSecret: mcp.resolveSecret });
    } catch (error) {
      await stopProxies();
      return fail(`MCP: ${error instanceof Error ? error.message : String(error)}`);
    }
  // MCP on a team's workers (P2-F48): each lease's run token rides its handover, and factory-net's
  // data plane forwards the worker's `/mcp` to the gateway's TLS front. `lease` runs at claim time,
  // after the scheduler exists.
  // With a resolved bundle, the run token allows the bundle's servers only (ADR-0019 §7).
  const mintMcp = mcp && remoteMcpAccess(mcp);
  const workerMcp =
    plan && mcp && mintMcp
      ? serveWorkersMcp({
          mint: (lease) => mintMcp({ ...lease, request: mcpScoped(lease.request) }),
          lease: (id) => scheduler.workers.lease(id),
          gateway: mcp.gateway,
        })
      : undefined;

  // Task profiles' resources (P2-46, ADR-0019 §7): resolved from the git catalog at HEAD when an
  // attempt's request is built, only when some profile names resources.
  let profiles: Awaited<ReturnType<typeof wireProfileResources>>;
  try {
    const gateway = mcp?.gateway;
    profiles = await wireProfileResources({
      factory,
      root: input.root,
      stateDir: input.stateDir,
      blobs,
      // The deployment's credential-free gateway URL for a server it deploys (P2-30).
      ...(gateway && mcpSettings
        ? {
            mcpGateway: (server: string) =>
              mcpSettings.upstreams.some((u) => u.server === server)
                ? gatewayMcpServers(`${gateway.serverName}:${gateway.port}`).gateway
                : undefined,
          }
        : {}),
      warn,
    });
  } catch (error) {
    await stopProxies();
    return fail(error instanceof Error ? error.message : String(error));
  }
  const requestOptions = {
    ...(contextPrompt ? { context: contextPrompt } : {}),
    ...(profiles ? { profiles } : {}),
  };

  // Previews (ADR-0020, P2-41): the in-process worker's, on 127.0.0.1 from `--preview-ports` in
  // solo mode. A team's coordinator runs no agent of its own, so its publisher is never used; on
  // the tailnet it still unpublishes what a dead process of this node left behind.
  let previews: ReturnType<typeof wirePreviews>;
  try {
    previews = wirePreviews({
      mode: plan ? (plan.tailnet ? "tailnet" : "team") : "solo",
      ...(args.previewPorts ? { previewPorts: args.previewPorts } : {}),
      // factory-net's own client: the plan's adds the coordinator's owner to every exposure,
      // where a preview's owner is its process's.
      ...(plan?.tailnet
        ? {
            net: rt.serveWorkers?.net ?? createNetClient({ socketPath: plan.tailnet.socketPath }),
          }
        : {}),
      node: plan?.identity.coordinator ?? WORKFLOW_NODE,
      ...(configured?.web?.https ? { https: configured.web.https } : {}),
      configDir: factoryDir,
    });
  } catch (error) {
    await stopProxies();
    return fail(error instanceof Error ? error.message : String(error));
  }
  await previews
    ?.reapOrphans()
    .catch((error: unknown) =>
      warn(
        `couldn't unpublish an old preview: ${error instanceof Error ? error.message : String(error)}`,
      ),
    );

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
      // A fanout branch's pass uses its own stage's runner, the merge pass the fanout's (P2-R3a M5).
      const runner = passRunner(config, stage);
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
  const resolveGitCredential: AgentStageDeps["gitCredential"] =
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
  const gitCredential = textCredentials.gitCredential(resolveGitCredential);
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
    // Each local attempt whose profile names MCP servers gets its own binding to the gateway,
    // for the lease the worker assigned it, checked against core's live lease before and during
    // setup, and closed when the attempt ends (P2-30; P2-F47 for P2-R3a M1).
    ...(mcpSettings
      ? {
          mcp: scopedMcpHook(
            localMcpHook(mcp, {
              record: (id) => scheduler.workers.lease(id),
              expiresAt: (fence, leaseId) =>
                input.store.transaction(async (tx) => {
                  const record = await accessIn(tx, leaseId);
                  if (!record || record.closed || !sameFence(record.fence, fence)) return undefined;
                  const state = await leaseState(tx, fence, now());
                  return state.live ? state.expires : undefined;
                }),
            }),
          ),
        }
      : {}),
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
  // The integrator's bare caches and scratch clones live under the state directory; a crash's
  // leftover scratch goes before anything integrates (P2-R3b L14).
  // Factory MCP holds (P2-F58, F60, F69; R3e N1), read from the engine's store, so they apply from
  // the first claim on: a team's worker listener opens before `start`, and a restarted
  // coordinator's persisted hold must already count then (P2-R3h M2). A hold its session's worker
  // can no longer claim holds nothing (P2-F69). `scheduler` is read when a claim asks.
  const holds = factorySessions(engine.options.store, engine.clock, (view) =>
    sessionMismatch(scheduler.workers, view),
  );
  const integrateDir = join(input.stateDir, "integrate");
  // Stale git locks go, and the cached refs of runs that have finished (P2-F63, R3e N4).
  await sweepGitIntegrationScratch(integrateDir, async (runId) => {
    const view = await engine.view(runId);
    return view !== null && isTerminal(view);
  });
  const scheduler = createScheduler({
    engine,
    executor,
    gates,
    effectors,
    observer,
    ...(rt.observeMs === undefined ? {} : { observeMs: rt.observeMs }),
    resolveRepo: rt.resolveRepo ?? repoResolver(github, host),
    ...(contextPrompt || profiles ? { requestOptions } : {}),
    ...(previews ? { previews: previews.publish } : {}),
    // The one live-session ring (ADR-0020 §5): the dispatcher's `sessionEvents` writes it, and
    // `runSession` reads it.
    sessions: sessions.ring,
    resolverInputs: resolverInputs(changes),
    workerId: workerId(),
    // A team's coordinator leaves every attempt to its workers, each lease with its own access.
    // With MCP the broker's lease deadline moves with each lease (P2-30, ADR-0018).
    ...(plan
      ? {
          localWorker: false,
          node: plan.identity.coordinator,
          access: {
            credentials: textCredentials.credentials,
            ...serveWorkersAccess({
              plan,
              gitProxy: gitProxy as GitProxy,
              gitCredential,
              model: modelProxy.leaseTokens({ runConfig, judgeCatalog, authorLogin: bot.login }),
              ...(workerMcp ? { mcp: workerMcp } : {}),
            }),
            ...(mcp ? { broker: mcp.leaseAccess } : {}),
          },
        }
      : {
          // Solo: the in-process executor opens its own git session; a Factory MCP session, the
          // one untrusted worker here, gets a loopback one from the dispatcher (P2-F49, R3b H3).
          access: {
            credentials: textCredentials.credentials,
            git: factoryMcpGitAccess(gitProxy as GitProxy, gitCredential),
            ...(mcp ? { broker: mcp.leaseAccess } : {}),
          },
        }),
    ...(rt.leaseTtlMs === undefined ? {} : { leaseTtlMs: rt.leaseTtlMs }),
    ...(rt.effectVisibilityMs === undefined ? {} : { effectVisibilityMs: rt.effectVisibilityMs }),
    // lease.granted records whole seconds, at least one.
    ...(rt.heartbeatMs === undefined ? {} : { heartbeatMs: Math.max(1000, rt.heartbeatMs) }),
    maxConcurrent: args.maxAgents ?? rt.maxConcurrent ?? 2,
    pollMs: rt.pollMs ?? 1000,
    // A held run is its session's to claim; the dispatcher reads the hold in its own admission
    // transaction.
    heldFor: (runId, tx) => holds.heldFor(runId, tx),
    // A partitioned fanout's branches merge on the coordinator, through a loopback git session
    // that may push only the stage's integration ref (P2-37b).
    integrator: createGitBranchIntegrator({
      proxy: gitProxy as GitProxy,
      cloneUrl,
      gitCredential,
      cacheDir: integrateDir,
    }),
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
    // P2-40a (ADR-0019 §3): `.factory/` compiled again under the team policy whenever it
    // changes, as it was compiled at start. Wired with the engine's `teamPolicy`: without it, every
    // submit after the first `team_policy.set` would be refused `stale_policy`.
    // A built-in the team policy refuses is left out with a warning, not a failed compile (P2-F82).
    ...wireAdmission({
      documents,
      loadAgent: agentLoader(factoryDir),
      effectors: effectorNames,
      warn,
    }),
  });

  // The team's directory, as the store holds it now: intake's requester, reviews, Slack.
  const directory = directoryNow(input.store, owner);

  // 9. Intake: issues and schedules into the coordinator; rejections as a comment.
  const comment = effectors.find((e) => e.name === "github.comment") as Effector;
  let intake: ReturnType<typeof intakeWithReplies>;
  try {
    intake = intakeWithReplies({
      ...connection,
      repliesPath: join(input.stateDir, `intake-replies-${encodeURIComponent(host)}.json`),
      monotonic: rt.coreMonotonic ?? (() => performance.now()),
      cursorPath: join(input.stateDir, `work-intake-${encodeURIComponent(host)}.json`),
      now,
      onError: warn,
      coordinator,
      // A team's issue requester is the directory user their GitHub id is bound to (P2-F64,
      // R3d H1), so their own MCP grants and Slack's separation of duties find them.
      ...(plan ? { requesterDirectory: directory } : {}),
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

  // 10. GitHub reviews into approvals: a team's through its directory, the lookup Slack uses too.
  const reviews = createReviewBridge({
    get: readBack.get,
    runs: engine,
    coordinator,
    identities: { [owner.id.toLowerCase()]: owner },
    ...(plan ? { directory } : {}),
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
  // Path reservations (P2-40b): a partitioned fanout's branch takes its partition's paths in the
  // context domain before its lease is recorded, and holds them with the lease. Given before the
  // startup sweep, so the sweep releases what a lease that ended while this process was down held.
  scheduler.workers.reserveThrough(contextReservations(contextService, { clock: now }));
  // The preview range (`--preview-ports`), in solo mode too: a preview's URL is recorded only on a
  // port of it. The default range is the dispatcher's own.
  const previewPorts = previewRange(args.previewPorts);
  if (previewPorts) scheduler.workers.previewsOn(previewPorts);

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
        ...(workerMcp ? { mcp: workerMcp } : {}),
      });
    } catch (error) {
      intakeStop.abort();
      await intake.close().catch(() => undefined);
      await stopProxies();
      await telemetry.close();
      return fail(`can't serve workers: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else {
    // Solo mode's startup sweep (P2-R3a M7), as a team's coordinator sweeps before its listeners:
    // a lease that ran out while this factory was down is reclaimed, and every lease no longer
    // live loses its access, before any input (webhooks, the web app, /mcp) is admitted.
    try {
      const sweep = () => scheduler.workers.sweep();
      await (rt.startupSweep ? rt.startupSweep(sweep) : sweep());
    } catch (error) {
      intakeStop.abort();
      await intake.close().catch(() => undefined);
      await stopProxies();
      await telemetry.close();
      return fail(
        `can't recover the leases: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // The web app on the tailnet (`--web-port`), behind factory-net, answering only its own names.
  // Over HTTPS when `integrations.web.https` says where its certificate comes from (P2-F55): web
  // push on phones needs a secure origin.
  let webTailnet: NonNullable<TeamOptions["tailnet"]> | undefined;
  let webOrigin: string | undefined;
  if (plan?.tailnet && args.webPort !== undefined) {
    try {
      const web = await wireWebTls({
        net: plan.tailnet.net,
        stateDir: input.stateDir,
        port: args.webPort,
        configDir: factoryDir,
        ...(configured?.web?.https ? { https: configured.web.https } : {}),
      });
      webTailnet = web.listener;
      webOrigin = web.origin;
    } catch (error) {
      await serving?.close();
      intakeStop.abort();
      await intake.close().catch(() => undefined);
      await stopProxies();
      await telemetry.close();
      return fail(error instanceof Error ? error.message : String(error));
    }
  }

  // 11b. People (P2-31) and push intake (P2-34), once the coordinator and the team's listeners
  // exist. Slack's links point at the web app where teammates reach it: the tailnet's.
  const webBaseUrl = webOrigin ?? `http://127.0.0.1:${args.port}`;
  // HTTPS is for the tailnet web app only: say so rather than leave mobile push off unexplained.
  if (configured?.web?.https && !webTailnet)
    warn(
      plan?.tailnet
        ? "integrations.web.https: no tailnet web app to serve over HTTPS; pass --web-port so phones can use web push"
        : "integrations.web.https: only a team's coordinator on the tailnet (--serve-workers with --web-port) serves the web app over HTTPS; this factory's stays on loopback HTTP, so phones can't use web push",
    );
  if (integrations.slack && !plan)
    warn(
      "Slack: a solo factory's Slack app knows nobody (only a team's directory links Slack accounts, after factory team init on a --serve-workers coordinator), so its cards, commands and mentions come from people it doesn't admit",
    );
  if (integrations.slack && plan && !webTailnet)
    warn(
      "Slack: its cards and the link page point at this machine's loopback web app; pass --web-port so teammates can open them over the tailnet",
    );
  let people: Awaited<ReturnType<typeof wirePeople>> | undefined;
  let pushIntake: Awaited<ReturnType<NonNullable<typeof pushWiring>["start"]>> | undefined;
  try {
    // Outbound webhooks alone start notifications too (P2-R3a H3, P2-F50).
    if (integrations.slack || integrations.webPush || integrations.webhooks?.length) {
      const slack = integrations.slack;
      people = await wirePeople({
        stateDir: input.stateDir,
        webhooks: integrations.webhooks ?? [],
        owner,
        webBaseUrl,
        source,
        policies: blobPolicies(blobs),
        directory,
        // Through the input gate (P2-R3d M2): Slack's intake and taps are refused, to be retried,
        // while factory up starts or drains, as the web's are.
        coordinator: routed(coordinator, engine, gate),
        transport,
        ...(slack
          ? {
              slack: {
                team: slack.team,
                appToken: slack.appToken,
                botToken: slack.botToken,
                intake: {
                  sources: intakeSources,
                  ...(factoryDoc?.spec?.intake?.admission
                    ? { admission: factoryDoc.spec.intake.admission }
                    : {}),
                  cel: intakeCel,
                },
                webSocket:
                  rt.slackWebSocket ?? ((url) => new WebSocket(url) as unknown as WebSocketLike),
                writeLink: (command) =>
                  engine.core.handle(command as Parameters<typeof engine.core.handle>[0]),
              },
            }
          : {}),
        ...(integrations.webPush
          ? {
              push: {
                subject: integrations.webPush.subject,
                privateKey: integrations.webPush.privateKey,
              },
            }
          : {}),
        now,
        ...(rt.coreMonotonic && { monotonic: rt.coreMonotonic }),
        onWarning: (message) => warn(`people: ${message}`),
      });
    }
    // Webhooks and the relay too: a delivery while factory up starts or drains is refused, and the
    // sender retries it (P2-R3d M2).
    if (pushWiring)
      pushIntake = await pushWiring.start({
        coordinator: routed(coordinator, engine, gate),
        // Startup's replay of pending admissions isn't new input: the gate is still closed, and
        // the store's authority was checked before this (P2-R3f H1).
        replay: coordinator,
        directory,
      });
  } catch (error) {
    await people?.stop().catch(() => undefined);
    await serving?.close();
    intakeStop.abort();
    await intake.close().catch(() => undefined);
    await stopProxies();
    await telemetry.close();
    return fail(`can't start: ${error instanceof Error ? error.message : String(error)}`);
  }

  // The factory MCP (P2-32), at `/mcp` once the server's origin is known.
  let factoryMcp: ReturnType<typeof wireFactoryMcp> | undefined;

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
    await pushIntake?.poll();
  }
  /** A scan that starts now: one already in flight is waited for first. */
  async function pollOnce() {
    await intake.poll();
    await pushIntake?.poll();
    await pollAll();
  }
  let closing: Promise<void> | undefined;
  // Recovery is done and every listener this process opens is open: input is admitted from now
  // until shutdown begins (P2-R3a M7).
  gate.open();
  // The weekly findings report (P2-44), on this coordinator only: it writes the store, which a
  // replica never runs. It starts with the loops (`start`): its first tick records the last whole
  // week's report unless one is there, without holding up the listeners' startup.
  const findings = wireFindings({ source, blobs, onWarning: warn, now });
  const drainMs = rt.drainMs ?? DRAIN_MS;
  const stopInput = () =>
    (stopping ??= gate.drain(drainMs).then((all) => {
      if (!all)
        warn(
          `${gate.inFlight()} request(s) still running after ${Math.round(drainMs / 1000)} s; stopping anyway`,
        );
    }));
  let stopping: Promise<void> | undefined;
  const link = people?.link;

  return {
    coordinator: routed(coordinator, engine, gate),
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
            ...gatedTeam(
              gate,
              teamOptions({
                node: plan.identity.coordinator,
                engine,
                nodes: () => (serving as ServingWorkers).nodes(),
              }),
            ),
            ...(webTailnet ? { tailnet: webTailnet } : {}),
          }
        : undefined,
    // Everything the server calls passes the input gate (P2-R3a M7): the connection routes too,
    // in solo mode as in a team's (P2-R3a H1), whenever MCP runs.
    server: {
      context: { service: gated(gate, contextService) },
      wave4: {
        policy: gated(gate, policyService),
        // The budget book and the configured limits now (ADR-0019 §6), for `TEAM_API_ROUTES.budgets`.
        budgets: () =>
          gate.run(
            () =>
              budgetSnapshot({
                engine,
                budgets: factoryBudgets(factory),
                repos,
                team: plan !== undefined,
              }),
            () => Promise.reject(new FactoryUnavailable()),
          ),
        session: sessions.session,
        now,
      },
      ...(mcp
        ? {
            connections: {
              host: gated(gate, mcp.connectionHost),
              broker: gated(gate, mcp.broker),
              teamSubject: mcp.teamSubject,
              // wireMcp tells the engine itself once a grant is stored (connectionsChanged).
            },
          }
        : {}),
      ...(people?.push
        ? {
            push: {
              publicKey: people.push.publicKey,
              subscriptions: gated(gate, people.push.subscriptions),
            },
          }
        : {}),
      ...(link
        ? {
            link: (request, caller) =>
              gate.run(
                () => link(request, caller),
                () => unavailable(request),
              ),
          }
        : {}),
      // The factory MCP (P2-32), from `start` on, when the server's origin is known.
      mcp: (request) =>
        gate.run(
          () => (factoryMcp ? factoryMcp.handle(request) : unavailable(request)),
          () => unavailable(request),
        ),
      // Its sessions, for the owner's own MCP client (`factory mcp session`, P2-F49): the server
      // takes them on the owner socket (a team) or loopback (solo) only.
      factoryMcpSessions: (body) =>
        gate.run(
          () => (factoryMcp ? factoryMcp.issueSession(body) : notReady()),
          () => notReady(),
        ),
      // And their revocation (`factory mcp session --revoke`, P2-F60, R3e N5): the same channels.
      factoryMcpSessionRevoke: (body) =>
        gate.run(
          () => (factoryMcp ? factoryMcp.revokeSession(body) : notReady()),
          () => notReady(),
        ),
    },
    integrations,
    findings,
    sessions,
    contextPrompt,
    hooks: pushIntake?.hooks ? { port: pushIntake.hooks.port } : undefined,
    factoryMcp: () => factoryMcp,
    start(url) {
      baseUrl = url;
      // A session claims its own run's attempt through the dispatcher (`claimRun`, P2-32b).
      factoryMcp = wireFactoryMcp({
        origin: url,
        engine,
        context: contextService,
        dispatcher: scheduler.workers,
      });
      schedulerRun = scheduler.run(stop.signal);
      every(rt.intervalMs ?? 30_000, pollAll);
      every(rt.pollMs ?? 1000, watchRuns);
      checks.start(rt.pollMs ?? 1000);
      // Its failures are warnings, and the next tick retries the window.
      void findings.start();
      // Slack's Socket Mode connection and the notification outbox, now the server listens.
      void people
        ?.start()
        .catch((error: unknown) =>
          warn(`people: ${error instanceof Error ? error.message : String(error)}`),
        );
    },
    stopInput,
    input: gate,
    close() {
      closing ??= (async () => {
        // Nothing the server or a listener hands in is admitted any more, and what was admitted
        // has finished, before anything it may use is closed (P2-R3a M7).
        await stopInput();
        // No worker claims anything more once the coordinator is stopping.
        await serving?.close();
        // Then nothing more comes in: Slack, the webhook listener and the relay.
        await people?.stop().catch(() => undefined);
        await pushIntake?.close().catch(() => undefined);
        stop.abort();
        intakeStop.abort();
        for (const t of timers) clearTimeout(t);
        await intake.close().catch(() => undefined);
        await checks.close();
        await schedulerRun;
        await findings.close();
        await watchRuns().catch(() => undefined);
        await sandboxes.close?.();
        await stopProxies();
        await telemetry.close();
      })();
      return closing;
    },
  };
}

/** An attempt's MCP hook, given the request its gateway binding is scoped by (`mcpScoped`). */
function scopedMcpHook<A extends unknown[], T>(
  hook: (request: AgentStageRequest, ...rest: A) => T,
): (request: AgentStageRequest, ...rest: A) => T {
  return (request, ...rest) => hook(mcpScoped(request), ...rest);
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
  gate: InputGate,
): RoutedCoordinator {
  const refused = () =>
    Promise.resolve({
      ok: false as const,
      error: { code: "unavailable", message: "factory up is starting or stopping: try again" },
    });
  const out: RoutedCoordinator = {
    submitWorkItem: (r) => gate.run(() => coordinator.submitWorkItem(r), refused),
    recordIntake: (p) => gate.run(() => coordinator.recordIntake(p), refused),
    estimate: (r) => gate.run(() => coordinator.estimate(r), refused),
    act: (runId, action, actor, key, ...rest: unknown[]) =>
      gate.run(async () => {
        if (out.fallback && (await engine.view(runId)) === null) return out.fallback(runId, action);
        return (coordinator.act as (...a: unknown[]) => Promise<Result<void>>)(
          runId,
          action,
          actor,
          key,
          ...rest,
        );
      }, refused),
  };
  return out;
}

// ─── The input gate (P2-R3a M7) ─────────────────────────────────────────────────────────────────

/** How long shutdown waits for admitted requests before it closes what they use anyway. */
export const DRAIN_MS = 10_000;

/**
 * What every input `factory up` serves passes: the coordinator, context, connection, push, link
 * and factory MCP calls the server makes (on every listener: loopback, the owner socket, the
 * tailnet), and the directory changes. Closed until startup has recovered (`open`); `drain` (at
 * shutdown) admits nothing more and waits for what was admitted, so the services those calls
 * depend on are closed only after them.
 */
export type InputGate = {
  readonly state: "starting" | "open" | "draining";
  open(): void;
  /** `work()` if open, counted until it settles (a promise) or returns; else `refused()`. */
  run<T>(work: () => T, refused: () => T): T;
  /** Admits nothing more; resolves once nothing admitted is running (true) or after `ms` (false). */
  drain(ms: number): Promise<boolean>;
  /** Calls admitted and still running. */
  inFlight(): number;
};

export function inputGate(): InputGate {
  let state: InputGate["state"] = "starting";
  let running = 0;
  const idle: (() => void)[] = [];
  const settled = () => {
    if (--running === 0) for (const resolve of idle.splice(0)) resolve();
  };
  return {
    get state() {
      return state;
    },
    open() {
      if (state === "starting") state = "open";
    },
    run(work, refused) {
      if (state !== "open") return refused();
      running++;
      let result: ReturnType<typeof work>;
      try {
        result = work();
      } catch (error) {
        settled();
        throw error;
      }
      // Any thenable is counted until it settles (not only a native promise).
      if (typeof (result as { then?: unknown } | null)?.then === "function")
        return Promise.resolve(result).finally(settled) as typeof result;
      settled();
      return result;
    },
    async drain(ms) {
      state = "draining";
      if (running === 0) return true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          new Promise<boolean>((resolve) => idle.push(() => resolve(true))),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), ms);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
    inFlight: () => running,
  };
}

/** Why a call was refused at the gate. */
export class FactoryUnavailable extends Error {
  readonly code = "unavailable";
  constructor() {
    super("factory up is starting or stopping: try again");
  }
}

/** `target`, each of whose methods passes `gate`: refused, it throws `FactoryUnavailable`. */
export function gated<T extends object>(gate: InputGate, target: T): T {
  return new Proxy(target, {
    get(object, key) {
      const value: unknown = Reflect.get(object, key, object);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) =>
        gate.run(
          () => (value as (...a: unknown[]) => unknown).apply(object, args),
          () => {
            throw new FactoryUnavailable();
          },
        );
    },
  });
}

/** A team's server options, whose directory changes pass the gate (reads don't). */
function gatedTeam(gate: InputGate, team: TeamOptions): TeamOptions {
  const change = team.changeDirectory;
  if (!change) return team;
  return {
    ...team,
    changeDirectory: (...args) =>
      gate.run(
        () => change(...args),
        () => Promise.reject(new FactoryUnavailable()),
      ),
  };
}

/** A 503 while the factory MCP's origin isn't known yet, or input is closed. */
function notReady(): Promise<Response> {
  return Promise.resolve(new Response(null, { status: 503, headers: { "retry-after": "1" } }));
}

/** 503: starting or stopping. A request body nobody reads is cancelled. */
async function unavailable(request: Request): Promise<Response> {
  await request.body?.cancel().catch(() => undefined);
  return new Response(null, { status: 503, headers: { "retry-after": "1" } });
}
