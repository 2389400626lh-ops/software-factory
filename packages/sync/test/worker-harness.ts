/**
 * A coordinator serving `WORKER_ROUTES` with fake access (a git proxy, factory-net's data plane,
 * model tokens), and workers reaching it over the JSON loopback, each with its own fake clocks.
 * A coordinator restart is a new engine and dispatcher on the same store, with the same fakes:
 * factory-net and its sessions outlive the coordinator's process.
 */
import type { NodeId } from "@agentrail/contracts";
import { relayGitRemote } from "@agentrail/net";
import type { EventStore } from "@agentrail/store";
import {
  type AgentStageExecutor,
  type AgentStageRequest,
  type BlobStore,
  type CompiledFactory,
  compileFactory,
  createWorkerRunner,
  type FactoryDocument,
  type GitProxy,
  gitChangeHash,
  type LeaseAccess,
  memoryBlobStore,
  memoryOutbox,
  sha256Hex,
  type WorkClaim,
  type WorkerHello,
  type WorkerRunner,
} from "@agentrail/workflow";
import { factoryYaml, loadAgent, runnerYaml, START, setup } from "../../workflow/test/fixture.ts";
import type { PeerIdentity } from "../src/contract.ts";
import { leaseBlobs, workerClient } from "../src/worker-client.ts";
import { workerRoutes } from "../src/worker-routes.ts";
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
    /** No git proxy at the coordinator: leases get no git session. */
    noGit?: boolean;
    /** The fake git proxy's options (a record limit, no freeze, a slow freeze). */
    git?: Parameters<typeof fakeGitProxy>[1];
  } = {},
) {
  const clock = { now: START };
  const git = fakeGitProxy(clock, options.git);
  const plane = fakeDataPlane(clock);
  const models = fakeModelTokens(clock);
  /** The broker's lease deadlines, in epoch seconds (P2-07). */
  const broker: { renewed: [string, string, number][]; revoked: [string, string][] } = {
    renewed: [],
    revoked: [],
  };
  const errors: unknown[] = [];
  const factory = options.factory ?? (await factoryWith());
  const access: LeaseAccess = {
    ...(options.noGit
      ? {}
      : {
          git: {
            proxy: git.proxy,
            credential: async () => ({
              ok: true as const,
              value: { token: "test-token-forge", expiresAt: clock.now + 3_600_000 },
            }),
            reach: () => "docker" as const,
          },
        }),
    model: models.model,
    dataPlane: plane.plane,
    broker: {
      renewLease: (runId, leaseId, expiresAt) => {
        broker.renewed.push([runId, leaseId, expiresAt]);
        return true;
      },
      revokeLease: async (runId, leaseId) => {
        broker.revoked.push([runId, leaseId]);
      },
    },
  };
  const start = (from?: { store: EventStore; blobs: ReturnType<typeof memoryBlobStore> }) =>
    setup({
      factory,
      clock,
      ...(from ?? {}),
      ...(options.ttlMs === undefined ? {} : { leaseTtlMs: options.ttlMs }),
      scheduler: { localWorker: false, access, onError: (e) => errors.push(e) },
    });
  let t = await start();
  let routes = workerRoutes(t.scheduler.workers);
  let runs = 0;
  return {
    clock,
    git,
    plane,
    models,
    broker,
    errors,
    get t() {
      return t;
    },
    routes: () => routes,
    /** A new coordinator process on the same store; it sweeps before it serves (ADR-0018). */
    async restart() {
      t = await start({ store: t.store, blobs: t.blobs });
      await t.scheduler.workers.sweep();
      routes = workerRoutes(t.scheduler.workers);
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
