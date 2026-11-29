/**
 * A coordinator serving `WORKER_ROUTES` with fake access (a git proxy, factory-net's data plane,
 * model tokens), and workers reaching it over the JSON loopback, each with its own fake clocks.
 * A coordinator restart is a new engine and dispatcher on the same store, with the same fakes:
 * factory-net and its sessions outlive the coordinator's process. A restart may leave adapters
 * out, or start under other core options (a copy's solo entry point). The routes re-authenticate
 * a worker through `directory` when a claim is about to be assigned (R1a-H8): tests change a
 * worker's `identity` there, with no call from the worker. The dispatcher renews the leases it
 * holds (a claim until its assignment is handed out, a report while it is checked) on
 * `leaseTimers`, which fire only when a test fires them; `hooks` run once, inside a grant check
 * or an access step, so a test can make it slow on the coordinator's clock. A claim's handover is
 * bounded on `mono`, the coordinator's monotonic clock, which moves only when a test moves it.
 */
import type { NodeId } from "@agentrail/contracts";
import type { EngineOptions } from "@agentrail/core";
import { relayGitRemote } from "@agentrail/net";
import type { EventStore, StoreTransaction } from "@agentrail/store";
import {
  type AgentStageExecutor,
  type AgentStageRequest,
  type BlobStore,
  type BrokerRenewal,
  type CompiledFactory,
  compileFactory,
  createWorkerRunner,
  type FactoryDocument,
  type GitProxy,
  gitChangeHash,
  type LeaseAccess,
  memoryBlobStore,
  memoryOutbox,
  memoryStore,
  sha256Hex,
  type WorkClaim,
  type WorkerHello,
  type WorkerRunner,
} from "@agentrail/workflow";
import { factoryYaml, loadAgent, runnerYaml, START, setup } from "../../workflow/test/fixture.ts";
import type { PeerIdentity } from "../src/contract.ts";
import { leaseBlobs, workerClient } from "../src/worker-client.ts";
import { reauthenticateWith, workerRoutes } from "../src/worker-routes.ts";
import {
  type FakeGitProxy,
  fakeDataPlane,
  fakeGitProxy,
  fakeModelTokens,
  loopback,
  manualTimers,
} from "./worker-fakes.ts";

/** One agent stage that pushes a change: one attempt per run, and the run ends with it. */
export const implementFlow: FactoryDocument = {
  file: ".factory/workflows/implement.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "WorkflowTemplate",
    metadata: { name: "acme.implement", version: 1 },
    spec: {
      artifacts: { change: { type: "git/change" } },
      stages: [
        {
          id: "implement",
          kind: "agent",
          agent: "implementer",
          permissions: "workspace_write",
          outputs: ["change"],
        },
      ],
    },
  },
};

export async function factoryWith(pools?: Record<string, unknown>): Promise<CompiledFactory> {
  const compiled = await compileFactory(
    [factoryYaml(pools ? { pools } : {}), runnerYaml, implementFlow],
    { loadAgent },
  );
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.error));
  return compiled.value;
}

export async function coordinatorFor(
  options: {
    factory?: CompiledFactory;
    ttlMs?: number;
    requestPrepareMs?: number;
    /** No git proxy at the coordinator: leases get no git session. */
    noGit?: boolean;
    /** The fake git proxy's options (a record limit, no freeze, a slow freeze). */
    git?: Parameters<typeof fakeGitProxy>[1];
    /** The core engine's options (team mode: the coordinator's identity). */
    core?: EngineOptions;
    /** The store to start on (one with a hook between transactions). */
    store?: EventStore;
    /** Runs while a claim's request is prepared (the repository's base is resolved). */
    preparing?: (signal: AbortSignal) => void | Promise<void>;
  } = {},
) {
  const clock = { now: START };
  /** The coordinator's monotonic clock, which bounds a claim's handover (R1e). */
  const mono = { now: 0 };
  const git = fakeGitProxy(clock, options.git);
  const plane = fakeDataPlane(clock);
  const models = fakeModelTokens(clock);
  /**
   * The broker's lease deadlines, in epoch seconds (P2-07), and its revocations. A renewal
   * answers as the broker's registry does (P2-F27): `no_token` for a lease no token was
   * registered under, `renewed` with the deadline in force for one in `deadlines` (a test
   * registers one there), `ended` once it was revoked; `answer` answers instead when set (the
   * broker's own registry). `failing`: the next revocations count a failed upstream revocation,
   * as `RevocationResult` does, with `pendingUntil` (epoch seconds) when set. `expiring`: the
   * next revocations leave a token no upstream can revoke (`failed: 0, pending: 1`), lapsing at
   * `pendingUntil`.
   */
  const broker: {
    renewed: [string, string, number][];
    revoked: [string, string][];
    deadlines: Map<string, number>;
    answer?: (runId: string, leaseId: string, expiresAt: number) => BrokerRenewal;
    failing: number;
    expiring: number;
    pendingUntil?: number;
  } = { renewed: [], revoked: [], deadlines: new Map(), failing: 0, expiring: 0 };
  /** Who each worker is as the transport would prove it now; `down`: WhoIs doesn't answer. */
  const directory = { peers: new Map<NodeId, PeerIdentity>(), down: false };
  /** The dispatcher's renewal timers (one per lease it holds), fired by the test. */
  const leaseTimers = manualTimers();
  /**
   * Each runs once, the next time its step runs, before the step answers: `checking` in a grant
   * check (WhoIs), `minting` in a model token's mint, `installing` in a data-plane grant's install,
   * `closing` in a git session's close (one that throws makes the close fail).
   */
  const hooks: Partial<
    Record<"checking" | "minting" | "installing" | "closing", () => void | Promise<void>>
  > = {};
  const once = async (name: keyof typeof hooks) => {
    const hook = hooks[name];
    delete hooks[name];
    await hook?.();
  };
  const errors: unknown[] = [];
  const factory = options.factory ?? (await factoryWith());
  const allAccess: LeaseAccess = {
    ...(options.noGit
      ? {}
      : {
          git: {
            proxy: {
              ...git.proxy,
              close: async (id: string) => {
                await once("closing");
                return git.proxy.close(id);
              },
            },
            credential: async () => ({
              ok: true as const,
              value: { token: "test-token-forge", expiresAt: clock.now + 3_600_000 },
            }),
            reach: () => "docker" as const,
          },
        }),
    model: {
      ...models.model,
      mint: async (lease) => {
        await once("minting");
        return models.model.mint(lease);
      },
    },
    dataPlane: {
      ...plane.plane,
      installGrant: async (grant) => {
        await once("installing");
        return plane.plane.installGrant(grant);
      },
    },
    broker: {
      renewLease: (runId, leaseId, expiresAt): BrokerRenewal => {
        broker.renewed.push([runId, leaseId, expiresAt]);
        if (broker.answer) return broker.answer(runId, leaseId, expiresAt);
        if (broker.revoked.some(([, id]) => id === leaseId)) return { status: "ended" };
        const deadline = broker.deadlines.get(leaseId);
        if (deadline === undefined) return { status: "no_token" };
        const next = Math.max(deadline, expiresAt);
        broker.deadlines.set(leaseId, next);
        return { status: "renewed", expiresAt: next };
      },
      revokeLease: async (runId, leaseId) => {
        broker.revoked.push([runId, leaseId]);
        const until =
          broker.pendingUntil === undefined ? {} : { pendingUntil: broker.pendingUntil };
        if (broker.expiring > 0) {
          broker.expiring -= 1;
          return { revoked: 0, failed: 0, pending: 1, ...until };
        }
        if (broker.failing === 0) return { revoked: 1, failed: 0, pending: 0 };
        broker.failing -= 1;
        return { revoked: 0, failed: 1, pending: 1, ...until };
      },
    },
  };
  // The sync server's own helper, over an authenticator that reads `directory` (WhoIs and the
  // directory as they stand now) for the node the request declared.
  const reauthenticate = reauthenticateWith({
    async authenticate(caller) {
      await once("checking");
      if (directory.down)
        return { ok: false, error: { code: "unavailable", message: "WhoIs didn't answer" } };
      const now = directory.peers.get(caller.declaredNode);
      if (!now || now.roles.length === 0)
        return {
          ok: false,
          error: { code: "forbidden", message: "this node has no factory grant" },
        };
      return { ok: true, value: structuredClone(now) };
    },
  });
  type Start = {
    store?: EventStore;
    blobs?: ReturnType<typeof memoryBlobStore>;
    core?: EngineOptions;
    /** The adapters this process starts without. */
    without?: (keyof LeaseAccess)[];
  };
  const start = (from: Start = {}) => {
    const access: LeaseAccess = { ...allAccess };
    for (const name of from.without ?? []) delete access[name];
    const core = "core" in from ? from.core : options.core;
    return setup({
      factory,
      clock,
      ...(from.store ? { store: from.store } : {}),
      ...(from.blobs ? { blobs: from.blobs } : {}),
      ...(core ? { core } : {}),
      ...(options.ttlMs === undefined ? {} : { leaseTtlMs: options.ttlMs }),
      scheduler: {
        localWorker: false,
        access,
        leaseTimers,
        leaseMonotonic: () => mono.now,
        ...(options.requestPrepareMs === undefined
          ? {}
          : { requestPrepareMs: options.requestPrepareMs }),
        onError: (e) => errors.push(e),
        ...(options.preparing
          ? {
              resolveRepo: async (slug: string, signal: AbortSignal) => {
                await options.preparing?.(signal);
                return {
                  ok: true as const,
                  value: {
                    cloneUrl: `https://github.example/${slug}.git`,
                    baseRef: "main",
                    baseSha: "a".repeat(40),
                  },
                };
              },
            }
          : {}),
      },
    });
  };
  let t = await start(options.store ? { store: options.store } : {});
  const serve = () => workerRoutes(t.scheduler.workers, { reauthenticate });
  let routes = serve();
  let runs = 0;
  return {
    clock,
    mono,
    git,
    plane,
    models,
    broker,
    directory,
    leaseTimers,
    hooks,
    errors,
    get t() {
      return t;
    },
    routes: () => routes,
    /**
     * A new coordinator process on the same store; it sweeps before it serves (ADR-0018).
     * `without`: adapters it starts without; `core`: other core options than the first start's.
     */
    async restart(change: Pick<Start, "core" | "without" | "store"> = {}) {
      t = await start({ store: t.store, blobs: t.blobs, ...change });
      await t.scheduler.workers.sweep();
      routes = serve();
    },
    /**
     * Another engine on the same store, under `core`'s options: one with an identity binds a
     * store started in solo mode to it at its first transaction, so this coordinator (started
     * without one) may write it no more.
     */
    async rival(core: EngineOptions) {
      const other = await start({ store: t.store, blobs: t.blobs, core });
      await other.engine.core.authority();
      return other;
    },
    submit() {
      runs += 1;
      return t.submit({
        workflow: "acme.implement",
        dedupeKey: `acme/app#${100 + runs}`,
        source: { type: "github.issue", externalId: `#${100 + runs}`, deliveryId: `w-${runs}` },
      });
    },
  };
}

export type Coordinator = Awaited<ReturnType<typeof coordinatorFor>>;

/**
 * A store whose answer to one transaction that reads or writes core's lease row (a claim, a
 * renewal, a confirmation, a release) is slow: `after` runs once the transaction committed and
 * before its caller hears of it, on the `skip + 1`-th such transaction from when it was set.
 */
export function slowAnswers() {
  const inner = memoryStore();
  const hook: { skip: number; after: (() => void) | undefined } = { skip: 0, after: undefined };
  const store: EventStore = {
    close: () => inner.close(),
    async transaction<T>(work: (tx: StoreTransaction) => Promise<T>) {
      let leased = false;
      const out = await inner.transaction((tx) =>
        work({
          ...tx,
          get(bucket, key) {
            if (bucket === "lease" && key.startsWith("run:")) leased = true;
            return tx.get(bucket, key);
          },
          put(bucket, key, value) {
            if (bucket === "lease" && key.startsWith("run:")) leased = true;
            return tx.put(bucket, key, value);
          },
        }),
      );
      if (leased && hook.after) {
        if (hook.skip > 0) hook.skip -= 1;
        else {
          const after = hook.after;
          hook.after = undefined;
          after();
        }
      }
      return out;
    },
  };
  return { store, hook };
}

export type Step =
  | "push"
  | "hang"
  | "crash"
  | { push: string }
  | { question: string; push: string }
  /** No push: the head an earlier lease pushed is the agent's head (Phase 1's resume path). */
  | { unchanged: string };

export const shaFor = (req: AgentStageRequest, salt = "") =>
  sha256Hex(`${req.runId}:${req.stage.id}:${req.stage.attempt}${salt}`).slice(0, 40);

/**
 * An agent that works as the real executor does with git: it opens its session through the
 * runner's `GitProxy`, pushes through the fake proxy, confirms through `pushes`, and stores its
 * transcript in the worker's own blob store (uploaded with the report).
 */
export function agent(
  forge: FakeGitProxy,
  git: () => GitProxy,
  blobs: () => BlobStore,
  script: Step[] = [],
) {
  const requests: AgentStageRequest[] = [];
  const executor: AgentStageExecutor = {
    async run(req, hooks) {
      requests.push(req);
      const step = script.shift() ?? "push";
      const usage = { costUsd: 0.5 };
      if (step === "crash") return new Promise(() => {});
      const opened = await git().open({
        runId: req.runId,
        stage: req.stage,
        repo: req.repo.slug,
        upstream: req.repo.cloneUrl,
        pushRefs: req.pushRef ? [req.pushRef] : [],
        credential: async () => ({ ok: false, error: { code: "none", message: "none" } }),
        expiresAt: 0,
        reach: "docker",
      });
      if (!opened.ok) return { kind: "failed", error: opened.error, retryable: true, usage };
      const session = opened.value;
      // A resumed session restores its state archive first: from this worker's store, or the
      // coordinator's under the lease (`WORKER_ROUTES.blob` GET).
      const archive = req.resume?.stateArchive;
      if (archive && !(await blobs().get(archive.hash)))
        return {
          kind: "failed",
          error: { code: "archive_missing", message: "the resume archive can't be read" },
          retryable: true,
          usage,
        };
      if (step === "hang") {
        while (!hooks.signal.aborted && (await hooks.heartbeat()))
          await new Promise((r) => setTimeout(r, 1));
        return { kind: "canceled", usage };
      }
      const ref = req.pushRef ?? "";
      const head =
        typeof step === "object" && "unchanged" in step
          ? step.unchanged
          : typeof step === "object"
            ? step.push
            : shaFor(req);
      if (!(typeof step === "object" && "unchanged" in step)) forge.push(session.id, ref, head);
      const confirmed = await git().pushes(session.id);
      if (!confirmed.ok) return { kind: "failed", error: confirmed.error, retryable: true, usage };
      const transcript = await blobs().put(
        `${JSON.stringify({ turn: req.stage.attempt })}\n`,
        "application/x-ndjson",
      );
      const evidence = {
        kind: "transcript" as const,
        hash: transcript,
        mediaType: "application/x-ndjson",
      };
      const stateArchive = {
        hash: await blobs().put(`state of ${req.runId}`, "application/x-tar"),
        mediaType: "application/x-tar",
      };
      if (typeof step === "object" && "question" in step)
        return {
          kind: "question",
          questionId: `q-${req.stage.attempt}`,
          question: step.question,
          usage,
          transcript: evidence,
          resume: {
            version: 1,
            harness: "claude-code",
            driver: "test",
            runId: req.runId,
            stageId: req.stage.id,
            sessionId: "harness-session",
            turns: 1,
            cwd: "/workspace",
            stateFiles: [],
            stateArchive,
            usage: {
              inputTokens: 0,
              outputTokens: 0,
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              reasoningTokens: 0,
            },
            cost: { usd: 0, source: "unknown" },
          } as never,
        };
      const change = {
        repo: req.repo.slug,
        ref,
        baseRef: req.repo.baseRef,
        baseSha: req.repo.baseSha,
        headSha: head,
      };
      return {
        kind: "submitted",
        artifacts: [
          { name: "change", type: "git/change", hash: gitChangeHash(change), git: change },
        ],
        usage,
        transcript: evidence,
      };
    },
  };
  return Object.assign(executor, { requests, script });
}

export const HELLO: WorkerHello = {
  protocol: 1,
  version: "test",
  pools: ["local"],
  providers: ["docker"],
  harnesses: ["claude-code"],
  capacity: { agents: 1 },
};

/** A worker over the loopback, with the grant `identity` carries and its own fake clocks. */
export function workerFor(
  c: Coordinator,
  node: NodeId,
  options: {
    pools?: string[];
    tags?: string[];
    script?: Step[];
    hello?: Partial<WorkerHello>;
    /** A person's own machine: the directory user its owner resolved to. */
    owner?: string;
  } = {},
) {
  const identity: PeerIdentity = {
    transport: "tailnet",
    node,
    key: `stable-${node}`,
    roles: ["worker"],
    pools: options.pools ?? ["local"],
    tags: options.tags ?? [],
    ...(options.owner ? { owner: { kind: "user" as const, id: options.owner } } : {}),
  };
  // The directory holds the same object: a test changes the grant there, and the worker's calls
  // carry the change too.
  c.directory.peers.set(node, identity);
  const link = loopback(c.routes, identity);
  const coordinator = { transport: "tailnet" as const, host: "mini" };
  const service = workerClient({ transport: link.transport, coordinator });
  const remote = leaseBlobs({ transport: link.transport, coordinator });
  const local = memoryBlobStore();
  const outbox = memoryOutbox();
  const mono = { now: 0 };
  const timers = manualTimers();
  const errors: unknown[] = [];
  const hello: WorkerHello = { ...HELLO, ...options.hello };
  const holder: { runner?: WorkerRunner } = {};
  const executor = agent(
    c.git,
    () => (holder.runner as WorkerRunner).gitProxy,
    () => (holder.runner as WorkerRunner).blobs() as BlobStore,
    options.script ?? [],
  );
  const runner = createWorkerRunner({
    service,
    worker: node,
    executor,
    hello,
    clocks: { wall: () => c.clock.now, monotonic: () => mono.now },
    leaseBlobs: { local, remote },
    outbox,
    claimWaitMs: 0,
    timers,
    gitRemote: (url) => relayGitRemote(url, "http://127.0.0.1:7071"),
    onError: (e) => errors.push(e),
  });
  holder.runner = runner;
  return {
    node,
    identity,
    link,
    service,
    remote,
    local,
    outbox,
    runner,
    mono,
    timers,
    executor,
    errors,
    hello: () => service.hello(node, hello),
    claim: (claimId: string, extra: Partial<WorkClaim> = {}) =>
      service.claim(node, { claimId, free: 1, waitMs: 0, ...extra }, new AbortController().signal),
    /** Both of its clocks move. */
    advance(ms: number) {
      mono.now += ms;
    },
    /** Runs until its attempts are done and its reports answered or parked. */
    async settle() {
      for (let i = 0; i < 500 && runner.count() > 0; i++)
        await new Promise((r) => setTimeout(r, 1));
    },
  };
}

export type Worker = ReturnType<typeof workerFor>;

/** Ticks the coordinator until it has nothing left to do. */
export async function tick(c: Coordinator, rounds = 5) {
  for (let i = 0; i < rounds; i++) await c.t.scheduler.tick();
}
