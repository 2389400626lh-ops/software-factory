/**
 * The worker host's per-lease access (Wave 3c, P2-F59), through a real `factory worker`
 * (`startWorker`) with two slots, a scripted attempt in place of a harness, and a fake
 * coordinator behind the worker routes:
 *
 * - **R3d H2.** Two sibling fanout branches share their stage id and attempt number. Each lease's
 *   model token and MCP lane are its own, by the exact lease and fence the runner assigned, and
 *   one branch finishing or renewing leaves the other's usable.
 * - **R3d M5.** The host's MCP front lives no longer than the runner's own deadline for the lease
 *   (send time, margin, both clocks), and its lanes and their open streams end when the runner
 *   stops the attempt.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NodeId, StageInstance } from "@agentrail/contracts";
import type { Fence } from "@agentrail/core";
import { type PeerTransport, type WorkerAttemptAssignment, workerRoutes } from "@agentrail/sync";
import type {
  AgentStageHooks,
  AgentStageOutcome,
  AgentStageRequest,
  AttemptReport,
  LeaseGrant,
} from "@agentrail/workflow";
import { afterEach, expect, it } from "vitest";
import { baseRequest } from "../../agent-stage/test/support.ts";
import { gatewayRoutes } from "../../sandbox/src/gateway.ts";
import type { LeaseMcpAccess } from "../../sync/src/contract.ts";
import type { LeaseId } from "../../workflow/src/contract.ts";
import { openMcpTlsFront } from "../src/up-mcp-http.ts";
import type { AgentSandboxes } from "../src/up-sandboxes.ts";
import { startWorker, type WorkerExecutorContext } from "../src/worker.ts";
import type { WorkerMcpLane } from "../src/worker-mcp.ts";
import { mcpCall } from "./serve-workers/mcp-fakes.ts";

const NODE = "worker-a";
const RUN = "r_fanout";
const TTL = 60_000;
/** `leaseMargin(60 s)`: the runner's deadline is the claim's send time plus 54 s. */
const MARGIN = 6_000;

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close().catch(() => undefined);
});

/** Waits until `check` holds, polling; a test that waits on processes allows seconds. */
async function until(check: () => boolean, what: string, ms = 10_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** The worker's clocks, moved by the test: the runner and the host's MCP front read the same. */
function fakeClocks() {
  const c = { wall: 1_700_000_000_000, mono: 50_000 };
  return {
    c,
    clocks: { wall: () => c.wall, monotonic: () => c.mono },
    advance(ms: number, which: "both" | "wall" = "both") {
      c.wall += ms;
      if (which === "both") c.mono += ms;
    },
  };
}

/** The coordinator's MCP gateway on its host: a loopback server behind its own TLS front. */
async function coordinatorGateway() {
  const seen: (string | undefined)[] = [];
  const streams: ServerResponse[] = [];
  const server: Server = createServer((req, res) => {
    seen.push(req.headers.authorization);
    req.resume();
    if (req.method === "GET") {
      // A server-sent stream that stays open until something cuts it.
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("event: message\ndata: first\n\n");
      streams.push(res);
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({ jsonrpc: "2.0", id: 1, result: { bearer: req.headers.authorization } }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const dir = await mkdtemp(join(tmpdir(), "sf-p2-f59-gateway-"));
  closers.push(() => rm(dir, { recursive: true, force: true }));
  const front = await openMcpTlsFront(dir, (server.address() as AddressInfo).port);
  closers.push(() => front.close());
  return {
    seen,
    streams,
    access: (token: string): LeaseMcpAccess => ({
      token,
      expiresAt: Date.now() + TTL,
      authority: `${front.serverName}:${front.port}`,
      caPem: front.caPem,
    }),
  };
}

type Branch = {
  branch: string;
  stage: StageInstance;
  lease: LeaseGrant;
  modelToken: string;
  mcpToken: string;
};

const branchOf = (branch: string, generation: number): Branch => {
  const stage: StageInstance = { id: "implement", attempt: 1, branch };
  const fence: Fence = { stream: `run:${RUN}/${branch}`, holder: NODE, epoch: 1, generation };
  return {
    branch,
    stage,
    lease: {
      leaseId: `${RUN}:implement.${branch}:1:g${generation}e1` as LeaseId,
      fence,
      expiresAt: Date.now() + TTL,
      ttlMs: TTL,
      remainingMs: TTL,
      heartbeatMs: 60_000,
    },
    modelToken: `test-token-model-${branch}`,
    mcpToken: `test-token-mcp-${branch}`,
  };
};

/**
 * A coordinator for one worker, behind the real worker routes: it hands out `assignments` in
 * order, one per claim, and records renewals and reports. `delay` runs inside a claim or a
 * renewal before it answers (a slow reply on the worker's clocks).
 */
function fakeCoordinator(assignments: Omit<WorkerAttemptAssignment, "claimId">[]) {
  const queue = [...assignments];
  const reports = new Map<string, AttemptReport>();
  const renewals: Fence[] = [];
  const hooks: { claim?: () => void; renew?: () => void } = {};
  const leaseOf = (fence: Fence) =>
    assignments.find((a) => JSON.stringify(a.lease.fence) === JSON.stringify(fence))?.lease;
  const routes = workerRoutes({
    admit() {},
    blobs: {
      read: async () => ({ ok: true, value: null }),
      write: async () => ({ ok: false, error: { code: "not_allowed", message: "no blobs here" } }),
    },
    async hello() {
      return {
        ok: true,
        value: {
          coordinator: "fixture",
          epoch: 1,
          pools: ["workers"],
          tags: [],
          leaseTtlMs: TTL,
          heartbeatMs: 60_000,
          serverTime: Date.now(),
        },
      };
    },
    async claim(_worker, { claimId }, signal) {
      const next = queue.shift();
      if (!next) {
        await new Promise((r) => {
          const t = setTimeout(r, 100);
          signal?.addEventListener("abort", () => {
            clearTimeout(t);
            r(undefined);
          });
        });
        return { ok: true, value: null };
      }
      hooks.claim?.();
      return { ok: true, value: { claimId, ...next } };
    },
    async renew(_worker, fence) {
      const lease = leaseOf(fence);
      if (!lease) return { ok: false, error: { code: "stale_fence", message: "no such lease" } };
      renewals.push(fence);
      hooks.renew?.();
      return {
        ok: true,
        value: { leaseId: lease.leaseId, ttlMs: TTL, expiresAt: Date.now() + TTL },
      };
    },
    async pushes() {
      return { ok: false, error: { code: "not_allowed", message: "no pushes here" } };
    },
    async report(_worker, fence, report) {
      const lease = leaseOf(fence);
      if (!lease) return { ok: false, error: { code: "stale_fence", message: "no such lease" } };
      reports.set(lease.leaseId, report);
      return { ok: true, value: { leaseId: lease.leaseId, duplicate: false } };
    },
    async release(_worker, fence) {
      const lease = leaseOf(fence);
      return lease
        ? { ok: true, value: { leaseId: lease.leaseId } }
        : { ok: false, error: { code: "stale_fence", message: "no such lease" } };
    },
  });
  const transport: PeerTransport = {
    async request(_address, request) {
      return {
        ok: true,
        value: await routes.handle(
          {
            transport: "unix",
            key: NODE,
            node: NODE as NodeId,
            roles: ["worker"],
            pools: ["workers"],
          },
          {
            ...request,
            headers: request.headers ?? {},
            body: request.body ?? new Uint8Array(),
            signal: request.signal ?? new AbortController().signal,
          },
        ),
      };
    },
  };
  return { transport, reports, renewals, hooks };
}

/** What one scripted attempt got from the worker host, and how the test ends it. */
type Deferred<T> = { promise: Promise<T>; resolve(value: T): void };

type Running = {
  request: AgentStageRequest;
  hooks: AgentStageHooks;
  model?: string | undefined;
  lane?: WorkerMcpLane;
  /** What the Docker egress gateway would add for the lane's binding, outside the box. */
  boxToken?: string | undefined;
  error?: string;
  ready: Deferred<void>;
  finish: Deferred<AgentStageOutcome>;
};

/**
 * The attempt's lookups, as the production executor makes them: its model token and its MCP lane,
 * by the lease the runner assigned and bound to the attempt's signal.
 */
const lookup = {
  token: (ctx: WorkerExecutorContext, hooks: AgentStageHooks) => ctx.token(hooks.lease),
  lane: (ctx: WorkerExecutorContext, hooks: AgentStageHooks) => {
    if (!ctx.mcp) throw new Error("no MCP on this worker");
    return ctx.mcp(hooks.lease, hooks.signal);
  },
};

async function boxToken(lane: WorkerMcpLane) {
  const authority = new URL(lane.mcpServers.gateway ?? "").host;
  const spec = lane.bindSandbox({
    ttlMs: 10_000,
    network: { mode: "allowlist", allow: [authority] },
  });
  const { routes } = await gatewayRoutes(spec, lane.resolveSecret, lane.gateway);
  return routes.find((r) => r.host === authority)?.token;
}

/**
 * A real two-slot worker running scripted attempts. Each attempt waits at `gate` (when given)
 * before it sets up, so its setup runs after every claim, then holds its lane open until the
 * test finishes it.
 */
async function worker(options: {
  assignments: Omit<WorkerAttemptAssignment, "claimId">[];
  clocks?: ReturnType<typeof fakeClocks>;
  gate?: Promise<void>;
  /** The Docker egress gateway's sandboxes (`dockerGatewaySandboxes()` in production). */
  gateway?: AgentSandboxes;
}) {
  const coordinator = fakeCoordinator(options.assignments);
  const running = new Map<string, Running>();
  const dir = await mkdtemp(join(tmpdir(), "sf-p2-f59-worker-"));
  closers.push(() => rm(dir, { recursive: true, force: true }));
  const errors: string[] = [];
  let context: WorkerExecutorContext | undefined;
  const result = await startWorker(
    {
      coordinator: { transport: "unix", socketPath: join(dir, "coordinator.sock") },
      node: NODE,
      pools: ["workers"],
      capacity: 2,
      stateDir: join(dir, "state"),
    },
    {
      cwd: dir,
      out: () => {},
      err: (text) => errors.push(text),
      stop: new Promise(() => {}),
      transport: coordinator.transport,
      providers: ["docker"],
      mcp: true,
      claimWaitMs: 100,
      retryMs: 50,
      ...(options.clocks ? { clocks: options.clocks.clocks } : {}),
      ...(options.gateway ? { gateway: options.gateway } : {}),
      executor: (ctx) => {
        context = ctx;
        return {
          async run(request, hooks) {
            const entry: Running = {
              request,
              hooks,
              ready: Promise.withResolvers(),
              finish: Promise.withResolvers(),
            };
            running.set(request.stage.branch ?? request.stage.id, entry);
            try {
              await options.gate;
              entry.model = lookup.token(ctx, hooks);
              entry.lane = lookup.lane(ctx, hooks);
              entry.boxToken = await boxToken(entry.lane);
            } catch (error) {
              entry.error = (error as Error).message;
            }
            entry.ready.resolve();
            // It ignores its signal: the host ends its access whether the attempt cooperates or not.
            const outcome = await entry.finish.promise;
            entry.lane?.close();
            return outcome;
          },
        };
      },
    },
  );
  if (!result.ok) throw new Error(result.message);
  const started = result.started;
  closers.push(async () => {
    for (const r of running.values()) r.finish.resolve({ kind: "canceled", usage: { costUsd: 0 } });
    await started.close();
  });
  const attempt = async (branch: string) => {
    await until(() => running.has(branch), `the attempt of ${branch}`);
    const r = running.get(branch) as Running;
    await r.ready.promise;
    return r;
  };
  return {
    started,
    coordinator,
    running,
    attempt,
    errors,
    context: () => {
      if (!context) throw new Error("the worker built no executor");
      return context;
    },
  };
}

const assignment = (
  b: Branch,
  gateway: Awaited<ReturnType<typeof coordinatorGateway>>,
): Omit<WorkerAttemptAssignment, "claimId"> => {
  const request = baseRequest({
    runId: RUN,
    stage: "implement",
    baseSha: "a".repeat(40),
    agent: {
      meta: { name: "fixture", description: "Change a file.", permissions: "workspace_write" },
      instructions: "Change the file.",
      digest: `sha256:${"a".repeat(64)}`,
    },
    outputs: [{ name: "change", type: "git/change" }],
  });
  request.stage = b.stage;
  return {
    lease: b.lease,
    request,
    access: {
      model: { token: b.modelToken, expiresAt: Date.now() + TTL },
      mcp: gateway.access(b.mcpToken),
    },
  };
};

const done: AgentStageOutcome = {
  kind: "failed",
  error: { code: "test_done", message: "done" },
  retryable: false,
  usage: { costUsd: 0 },
};

/** A tools/list through a lane's front with the token its binding resolves. */
const list = (lane: WorkerMcpLane | undefined, token: string | undefined) => {
  if (!lane) throw new Error("no lane");
  return mcpCall(lane.gateway, token, { method: "tools/list" });
};

/** Opens a server-sent stream through the lane; resolves when the stream ends. */
function stream(lane: WorkerMcpLane | undefined, token: string | undefined) {
  if (!lane) throw new Error("no lane");
  const opened = Promise.withResolvers<void>();
  const ended = new Promise<string>((resolve) => {
    const r = httpsRequest(
      {
        hostname: "127.0.0.1",
        port: lane.gateway.port,
        path: "/mcp",
        method: "GET",
        servername: lane.gateway.serverName,
        ca: lane.gateway.caPem,
        agent: false,
        headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8").on("data", (c: string) => {
          text += c;
          if (text.includes("first")) opened.resolve();
        });
        res.on("close", () => resolve(text));
        res.on("error", () => resolve(text));
      },
    );
    r.on("error", () => {
      opened.resolve();
      resolve("request error");
    });
    r.end();
  });
  return { opened: opened.promise, ended };
}

it("R3d H2: two sibling branches on one worker keep their own model token and MCP lane", async () => {
  const gateway = await coordinatorGateway();
  const b1 = branchOf("b1", 1);
  const b2 = branchOf("b2", 2);
  const gate = Promise.withResolvers<void>();
  const w = await worker({
    assignments: [assignment(b1, gateway), assignment(b2, gateway)],
    gate: gate.promise,
  });
  // Both claimed and running at once; only then does either set up.
  await until(() => w.running.size === 2, "both branches running");
  expect(w.started.runner.running().map((r) => r.stage)).toEqual([b1.stage, b2.stage]);
  gate.resolve();
  const one = await w.attempt("b1");
  const two = await w.attempt("b2");
  expect(one.error).toBeUndefined();
  expect(two.error).toBeUndefined();
  expect(one.model).toBe(b1.modelToken);
  expect(two.model).toBe(b2.modelToken);
  expect(one.boxToken).toBe(b1.mcpToken);
  expect(two.boxToken).toBe(b2.mcpToken);
  expect((await list(one.lane, one.boxToken)).status).toBe(200);
  expect((await list(two.lane, two.boxToken)).status).toBe(200);
  // A branch's binding never resolves the other's token, nor its token through the other's lane.
  expect(gateway.seen).toEqual([`Bearer ${b1.mcpToken}`, `Bearer ${b2.mcpToken}`]);

  // One renews: the other is unchanged and usable.
  expect(await one.hooks.heartbeat()).toBe(true);
  expect(w.coordinator.renewals).toEqual([b1.lease.fence]);
  expect((await list(two.lane, two.boxToken)).status).toBe(200);
  expect((await list(one.lane, one.boxToken)).status).toBe(200);

  // One finishes: its access ends, and the other's stays.
  one.finish.resolve(done);
  await until(() => w.coordinator.reports.has(b1.lease.leaseId), "b1's report");
  expect((await list(one.lane, one.boxToken)).status).toBe(403);
  expect((await list(two.lane, two.boxToken)).status).toBe(200);
  expect(lookup.token(w.context(), two.hooks)).toBe(b2.modelToken);
  expect(lookup.token(w.context(), one.hooks)).toBeUndefined();
  two.finish.resolve(done);
  await until(() => w.coordinator.reports.has(b2.lease.leaseId), "b2's report");
  expect((await list(two.lane, two.boxToken)).status).toBe(403);
  expect(w.errors).toEqual([]);
}, 30_000);

/** Resolves with the stream's text once it ends, or "still open" after `ms`. */
const endedWithin = (s: { ended: Promise<string> }, ms = 5_000) =>
  Promise.race([s.ended, new Promise<string>((r) => setTimeout(() => r("still open"), ms))]);

/** One branch on a worker with the test's clocks: its lane set up, a stream open through it. */
async function oneLane(clocks: ReturnType<typeof fakeClocks>, delayClaimMs = 0) {
  const gateway = await coordinatorGateway();
  const b1 = branchOf("b1", 1);
  const w = await worker({ assignments: [assignment(b1, gateway)], clocks });
  // The claim goes out at this instant; its reply arrives `delayClaimMs` later.
  const sent = { ...clocks.c };
  w.coordinator.hooks.claim = () => clocks.advance(delayClaimMs);
  const one = await w.attempt("b1");
  expect(one.error).toBeUndefined();
  expect(one.boxToken).toBe(b1.mcpToken);
  expect((await list(one.lane, one.boxToken)).status).toBe(200);
  const s = stream(one.lane, one.boxToken);
  await s.opened;
  return { w, one, b1, gateway, sent, s };
}

/** Moves the worker's clocks to `ms` after `from` on both clocks. */
const moveTo = (clocks: ReturnType<typeof fakeClocks>, from: { mono: number }, ms: number) =>
  clocks.advance(from.mono + ms - clocks.c.mono);

it("R3d M5: a delayed claim reply: the front's lease ends at the runner's deadline, from the claim's send", async () => {
  const clocks = fakeClocks();
  const { w, one, sent, s } = await oneLane(clocks, 5_000);
  // The reply came 5 s after the send: the lease has 60 s from the coordinator's handover, so
  // the runner's deadline is the send plus 60 s, less its margin; the reply plus 60 s is later.
  moveTo(clocks, sent, TTL - MARGIN - 1);
  expect((await list(one.lane, one.boxToken)).status).toBe(200);
  expect(lookup.token(w.context(), one.hooks)).toBe("test-token-model-b1");
  moveTo(clocks, sent, TTL - MARGIN);
  expect((await list(one.lane, one.boxToken)).status).toBe(403);
  expect(lookup.token(w.context(), one.hooks)).toBeUndefined();
  // The stream already open through the lane is cut too.
  expect(await endedWithin(s)).toContain("data: first");
  // And a lane can't be opened for it any more.
  expect(() => lookup.lane(w.context(), one.hooks)).toThrow(/lapsed/);
}, 30_000);

it("R3d M5: a delayed renewal reply moves the front's deadline from the renewal's send, not its reply", async () => {
  const clocks = fakeClocks();
  const { w, one, b1 } = await oneLane(clocks);
  const renewSent = { ...clocks.c, mono: clocks.c.mono + 30_000 };
  moveTo(clocks, renewSent, 0);
  w.coordinator.hooks.renew = () => clocks.advance(5_000);
  expect(await one.hooks.heartbeat()).toBe(true);
  expect(w.coordinator.renewals).toEqual([b1.lease.fence]);
  moveTo(clocks, renewSent, TTL - MARGIN - 1);
  expect((await list(one.lane, one.boxToken)).status).toBe(200);
  moveTo(clocks, renewSent, TTL - MARGIN);
  expect((await list(one.lane, one.boxToken)).status).toBe(403);
}, 30_000);

it("R3d M5: a wall clock that moved on alone (a sleeping laptop) ends the front's lease and its open stream", async () => {
  const clocks = fakeClocks();
  const { one, s } = await oneLane(clocks);
  clocks.advance(TTL - MARGIN, "wall");
  expect((await list(one.lane, one.boxToken)).status).toBe(403);
  expect(await endedWithin(s)).toContain("data: first");
}, 30_000);

it("R3d M5: the runner stopping the attempt (a cancel) closes its lane and cuts its open stream", async () => {
  const clocks = fakeClocks();
  const { w, one, b1, s } = await oneLane(clocks);
  // The attempt ignores its signal and keeps its lane: the host closes it anyway.
  w.started.runner.abort(b1.lease.leaseId);
  expect(await endedWithin(s)).toContain("data: first");
  expect((await list(one.lane, one.boxToken)).status).toBe(403);
  one.finish.resolve(done);
  await until(() => w.coordinator.reports.has(b1.lease.leaseId), "b1's report");
}, 30_000);

it("P2-F73: names a missing Docker gateway image at startup, as factory up does", async () => {
  let checked = 0;
  const gateway: AgentSandboxes = {
    types: ["docker"],
    preflight() {
      checked += 1;
      return ["the Docker preview gateway image sf-preview:missing is missing"];
    },
    async open() {
      return { ok: false, error: { code: "gateway_missing", message: "not in this test" } };
    },
  };
  const w = await worker({ assignments: [], gateway });
  expect(checked).toBe(1);
  expect(w.errors).toContain(
    "factory worker: the Docker preview gateway image sf-preview:missing is missing\n",
  );
});
