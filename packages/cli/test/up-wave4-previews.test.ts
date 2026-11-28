/**
 * Previews wired into `factory up` and `factory worker` (P2-48 for P2-41, ADR-0020):
 * `--preview-ports` on both; `factory worker`'s service wrapper passing the five Wave 4 methods
 * (`previewOpened`, `previewClosed`, `previewViewer`, `sessionEvents`, `guidanceDelivered`) to the
 * coordinator; orphans of a dead process reaped at startup over a fake factory-net; and solo
 * `factory up` starting and stopping with its preview range. The coordinator side of the routes
 * isn't built (P2-40b), so no preview opens here.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Fence } from "@agentrail/core";
import type { PeerTransport } from "@agentrail/sync";
import { WORKER_ROUTES } from "@agentrail/sync";
import { afterEach, describe, expect, it } from "vitest";
import type { Status } from "../../net/src/index.ts";
import { parseUpArgs, UP_USAGE } from "../src/up-args.ts";
import { startWorker, type WorkerStarted } from "../src/worker.ts";
import { parseWorkerArgs, WORKER_USAGE } from "../src/worker-args.ts";
import { fakeTailnet } from "./wave3/support.ts";
import { type Checkout, checkout } from "./wave4/support.ts";

const made: Checkout[] = [];
const workers: WorkerStarted[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const w of workers.splice(0)) await w.close();
  for (const c of made.splice(0)) await c.dispose();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

/** A process id no process has (the highest a pid may be): its exposures are orphans. */
const DEAD_PID = 2_147_483_646;

/** factory-net's status, listing one orphan of a dead process, one of this one, and the web app. */
function withExposures(status: Status, node: string): Status {
  return {
    ...status,
    exposed: [
      { port: 7440, target: `unix:/tmp/sf-pv-${DEAD_PID}-AbCdEf/gate.sock`, tls: "none" },
      { port: 7441, target: `unix:/tmp/sf-pv-${process.pid}-AbCdEf/gate.sock`, tls: "none" },
      { port: 8443, target: "unix:/tmp/sf-web-AbCdEf/server.sock", tls: "none" },
    ],
    self: { ...status.self, hostName: node },
  } as Status;
}

describe("--preview-ports", () => {
  it("factory up takes a range with --agents, and refuses a bad one", () => {
    expect(parseUpArgs(["--agents", "--preview-ports", "7460-7469"])).toMatchObject({
      ok: true,
      args: { previewPorts: "7460-7469" },
    });
    expect(parseUpArgs(["--agents", "--preview-ports=7460"])).toMatchObject({
      ok: true,
      args: { previewPorts: "7460-7460" },
    });
    expect(parseUpArgs(["--agents"])).toMatchObject({ ok: true });
    expect((parseUpArgs(["--agents"]) as { args: object }).args).not.toHaveProperty("previewPorts");
    for (const bad of ["7469-7460", "80-90", "7400-70000", "x", ""])
      expect(parseUpArgs(["--agents", "--preview-ports", bad])).toMatchObject({
        ok: false,
        message: expect.stringContaining("--preview-ports needs a port range"),
      });
    expect(parseUpArgs(["--agents", "--preview-ports"])).toMatchObject({ ok: false });
    expect(parseUpArgs(["--preview-ports", "7460-7469"])).toEqual({
      ok: false,
      message: "--preview-ports requires --agents",
    });
    expect(UP_USAGE).toContain("--preview-ports <from-to>");
    expect(UP_USAGE).toContain("7400-7449");
  });

  it("factory worker takes a range, and refuses a bad one", () => {
    const base = ["--coordinator", "unix:/tmp/sync.sock", "--pool", "workers"];
    expect(parseWorkerArgs([...base, "--preview-ports", "7460-7469"])).toMatchObject({
      ok: true,
      args: { previewPorts: "7460-7469" },
    });
    expect((parseWorkerArgs(base) as { args: object }).args).not.toHaveProperty("previewPorts");
    for (const bad of ["7469-7460", "1023-1100", "7400-"])
      expect(parseWorkerArgs([...base, "--preview-ports", bad])).toMatchObject({
        ok: false,
        message: expect.stringContaining("--preview-ports needs a port range"),
      });
    expect(WORKER_USAGE).toContain("--preview-ports <from-to>");
    expect(WORKER_USAGE).toContain("7400-7449");
  });
});

/** A coordinator that answers each worker route from `answers`, and records what it was sent. */
function fakeCoordinator(answers: Record<string, unknown>) {
  const sent: { path: string; body: unknown }[] = [];
  const transport: PeerTransport = {
    async request(_peer, request) {
      const body = request.body ? JSON.parse(new TextDecoder().decode(request.body)) : undefined;
      sent.push({ path: request.path, body });
      const answer = answers[request.path];
      const reply =
        answer === undefined
          ? { ok: false, error: { code: "unavailable", message: "not in this fixture" } }
          : { ok: true, value: answer };
      return {
        ok: true,
        value: {
          status: answer === undefined ? 503 : 200,
          headers: { "content-type": "application/json" },
          body: new TextEncoder().encode(JSON.stringify(reply)),
        },
      };
    },
  };
  return { transport, sent };
}

async function worker(
  options: { tailnet?: ReturnType<typeof fakeTailnet>["net"]; previewPorts?: string } = {},
  answers: Record<string, unknown> = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "sf-p2-48-w-"));
  dirs.push(dir);
  const coordinator = fakeCoordinator(answers);
  const errors: string[] = [];
  const result = await startWorker(
    {
      ...(options.tailnet
        ? {
            coordinator: { transport: "tailnet", host: "coord", port: 7350 },
            tailnetSocket: join(dir, "fn.sock"),
            relay: "http://127.0.0.1:9",
          }
        : { coordinator: { transport: "unix", socketPath: join(dir, "sync.sock") } }),
      pools: ["workers"],
      capacity: 1,
      stateDir: join(dir, "state"),
      ...(options.previewPorts ? { previewPorts: options.previewPorts } : {}),
    },
    {
      cwd: dir,
      out: () => {},
      err: (text) => errors.push(text),
      stop: new Promise(() => {}),
      transport: coordinator.transport,
      ...(options.tailnet ? { net: { ...options.tailnet, fetch: unexpectedFetch } } : {}),
      // No attempt is claimed here: the executor is never asked to run.
      executor: () => ({
        run: async () => {
          throw new Error("no attempt in this test");
        },
      }),
      providers: ["local"],
      mcp: false,
      retryMs: 3_600_000,
      claimWaitMs: 0,
    },
  );
  if (!result.ok) throw new Error(result.message);
  workers.push(result.started);
  return { started: result.started, sent: coordinator.sent, errors };
}

const unexpectedFetch = async () => {
  throw new Error("unexpected tailnet fetch");
};

describe("factory worker's service", () => {
  const fence: Fence = { stream: "lease:r1/implement/1", holder: "w1", epoch: 1, generation: 1 };

  it("passes the five Wave 4 methods to the coordinator's routes", async () => {
    const w = await worker(
      {},
      {
        [WORKER_ROUTES.previewOpened]: { previewId: "pv:l1:3000" },
        [WORKER_ROUTES.previewClosed]: { previewId: "pv:l1:3000" },
        [WORKER_ROUTES.previewViewer]: { allowed: true, expiresAt: 1 },
        [WORKER_ROUTES.sessionEvents]: { accepted: 1 },
        [WORKER_ROUTES.guidanceDelivered]: { recorded: 1 },
      },
    );
    const service = w.started.service;
    const node = w.started.node;
    expect(await service.previewOpened?.(node, fence, { port: 3000, url: "http://x" })).toEqual({
      ok: true,
      value: { previewId: "pv:l1:3000" },
    });
    expect(await service.previewClosed?.(node, fence, { previewId: "pv:l1:3000" })).toEqual({
      ok: true,
      value: { previewId: "pv:l1:3000" },
    });
    expect(
      await service.previewViewer?.(node, fence, {
        previewId: "pv:l1:3000",
        identity: { kind: "tailnet", id: "2", login: "alice" },
      }),
    ).toMatchObject({ ok: true, value: { allowed: true } });
    expect(
      await service.sessionEvents?.(node, fence, [{ type: "text", text: "hi" } as never]),
    ).toEqual({ ok: true, value: { accepted: 1 } });
    expect(
      await service.guidanceDelivered?.(node, fence, [{ id: "g1", outcome: "next_turn" }]),
    ).toEqual({ ok: true, value: { recorded: 1 } });
    const routes = [
      WORKER_ROUTES.previewOpened,
      WORKER_ROUTES.previewClosed,
      WORKER_ROUTES.previewViewer,
      WORKER_ROUTES.sessionEvents,
      WORKER_ROUTES.guidanceDelivered,
    ];
    const calls = w.sent.filter((s) => (routes as string[]).includes(s.path));
    expect(calls.map((c) => c.path)).toEqual(routes);
    for (const call of calls) expect(call.body).toMatchObject({ fence });
  }, 30_000);

  it("over the tailnet, reaps only a dead worker process's preview at startup", async () => {
    const tailnet = fakeTailnet();
    const removed: [number, string][] = [];
    const net = {
      ...tailnet.net,
      async status() {
        const status = await tailnet.net.status();
        return status.ok
          ? { ok: true as const, value: withExposures(status.value, "laptop") }
          : status;
      },
      async unexpose(port: number, owner?: string) {
        removed.push([port, owner ?? ""]);
        return { ok: true as const, value: undefined };
      },
    };
    const w = await worker({ tailnet: net, previewPorts: "7440-7449" });
    expect(w.started.node).toBe("laptop");
    expect(removed).toEqual([[7440, `factory-preview:laptop:${DEAD_PID}`]]);
  }, 30_000);

  it("refuses to start with a range wirePreviews can't use", async () => {
    await expect(worker({ previewPorts: "9000-8000" })).rejects.toThrow(/--preview-ports/);
  }, 30_000);
});

describe("factory up with --preview-ports", () => {
  it("starts and stops cleanly in solo mode", async () => {
    const c = await checkout({});
    made.push(c);
    const started = await c.start({ args: { previewPorts: "7460-7469" } });
    expect(started.agents?.scheduler).toBeDefined();
    await started.close();
    expect(c.warnings.filter((w) => /preview/i.test(w))).toEqual([]);
  }, 60_000);

  it("passes the range to wirePreviews: one it can't use stops the start", async () => {
    const c = await checkout({});
    made.push(c);
    await expect(c.start({ args: { previewPorts: "9000-8000" } })).rejects.toThrow(
      /--preview-ports/,
    );
  }, 60_000);

  it("on a team's coordinator over the tailnet, reaps a dead process's preview at startup", async () => {
    const c = await checkout({ short: true });
    made.push(c);
    const tailnet = fakeTailnet();
    const removed: [number, string][] = [];
    const net = {
      ...tailnet.net,
      async status() {
        const status = await tailnet.net.status();
        return status.ok
          ? { ok: true as const, value: withExposures(status.value, "coord") }
          : status;
      },
      async unexpose(port: number, owner?: string) {
        removed.push([port, owner ?? ""]);
        return tailnet.net.unexpose(port, owner);
      },
    };
    const started = await c.start({
      team: true,
      args: { tailnetSocket: "/fake/fn.sock", previewPorts: "7440-7449" },
      rt: {
        serveWorkers: { machineKey: () => "machine:test-p2-48", net, dataPlane: tailnet.dataPlane },
      },
    });
    const coordinator = started.agents?.serving?.identity.coordinator;
    expect(coordinator).toBeDefined();
    expect(removed.filter(([port]) => port === 7440)).toEqual([
      [7440, `factory-preview:${coordinator}:${DEAD_PID}`],
    ]);
    // The live process's exposure and the web app's stay.
    expect(removed.map(([port]) => port)).not.toContain(7441);
  }, 60_000);
});
