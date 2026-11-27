/**
 * P2-R3a H1, the team half (P2-F48): a worker's attempt reaches the coordinator's MCP gateway,
 * across processes. A team coordinator (serve-workers/mcp-coordinator-proc.ts: the dispatcher,
 * `wireMcp` with the real broker before a gateway that enforces the run token as agentgateway
 * does, and `serveWorkersMcp` given to `serveWorkersAccess` and `startServeWorkers`) and
 * `factory worker` (serve-workers/mcp-worker-proc.ts, its attempt scripted as a harness behind
 * the egress gateway) run as processes:
 *
 * - **On the tailnet**, with factory-net's node API, data plane and relay real (only the tailnet
 *   faked on loopback, go/factory-net/internal/api/testdata/fakenode): the worker's `/mcp` goes
 *   through its front, the relay, and the data plane under the lease's grant, to the gateway's
 *   TLS front.
 * - **On the coordinator's host**, over its Unix socket: the worker's front dials the gateway's
 *   TLS front itself, pinned to its certificate.
 *
 * Either way the attempt lists its one allowed tool and calls it, a tool outside its grant is
 * refused, and once its lease ends the token it kept is refused on every path: at its own front,
 * at the data plane, and at the gateway (the broker's lease is over, so no exchange).
 */
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { factoryNetBinary } from "./serve-workers/support.ts";

type Line = Record<string, unknown> & { event?: string };
type Proc = {
  lines: Line[];
  output(): string;
  waitFor(match: (line: Line) => boolean, what: string, ms?: number): Promise<Line>;
  kill(): Promise<void>;
};

function spawnLines(command: string, args: string[]): Proc {
  const child: ChildProcess = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
  const lines: Line[] = [];
  let text = "";
  let pending = "";
  let gone = false;
  const waiters = new Set<() => void>();
  child.stdout?.on("data", (chunk: Buffer) => {
    text += chunk.toString();
    pending += chunk.toString();
    for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
      const line = pending.slice(0, end).trim();
      pending = pending.slice(end + 1);
      if (line.startsWith("{"))
        try {
          lines.push(JSON.parse(line) as Line);
        } catch {
          // Not a JSON line.
        }
    }
    for (const wake of [...waiters]) wake();
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    text += chunk.toString();
  });
  const exited = new Promise<void>((done) =>
    child.once("exit", () => {
      gone = true;
      done();
      for (const wake of [...waiters]) wake();
    }),
  );
  return {
    lines,
    output: () => text,
    waitFor(match, what, ms = 60_000) {
      return new Promise<Line>((ok, fail) => {
        const check = () => {
          const found = lines.find(match);
          if (found || gone) {
            waiters.delete(check);
            clearTimeout(timer);
            if (found) ok(found);
            else fail(new Error(`exited before ${what}:\n${text.slice(-4000)}`));
          }
        };
        const timer = setTimeout(() => {
          waiters.delete(check);
          fail(new Error(`no ${what} in ${ms} ms:\n${text.slice(-4000)}`));
        }, ms);
        waiters.add(check);
        check();
      });
    },
    async kill() {
      if (!gone) child.kill("SIGKILL");
      await exited;
    },
  };
}

const here = (file: string) => fileURLToPath(new URL(file, import.meta.url));
const TAILNET = { coordinator: "coord", syncPort: 7111, dataPlanePort: 7112 } as const;

const procs: Proc[] = [];
const dirs: string[] = [];
afterEach(async () => {
  await Promise.allSettled(procs.splice(0).map((p) => p.kill()));
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function world(tailnet: boolean, options: { olderDataPlane?: boolean } = {}) {
  // The tailnet's private sockets live under the state directory: short paths (macOS: 104 bytes).
  const dir = await mkdtemp("/tmp/sf-p2-f48-");
  dirs.push(dir);
  let net: { socket: string; relay: string } | undefined;
  if (tailnet) {
    const binary = await factoryNetBinary(dir);
    if (!binary) throw new Error("no factory-net: install Go to build it");
    const fake = join(dir, "fakenode");
    await promisify(execFile)(
      "go",
      ["build", "-p", "2", "-o", fake, "./internal/api/testdata/fakenode"],
      {
        cwd: resolve(here("."), "../../../go/factory-net"),
      },
    );
    const socket = join(dir, "fn.sock");
    const node = spawnLines(fake, [
      "--socket",
      socket,
      "--state-dir",
      join(dir, "fn-state"),
      "--worker",
      "worker-a",
      "--coordinator",
      TAILNET.coordinator,
    ]);
    procs.push(node);
    await node.waitFor((l) => l.event === "ready", "the fake tailnet node");
    const relay = spawnLines(binary, [
      "relay",
      "--socket",
      socket,
      "--coordinator",
      `http://${TAILNET.coordinator}:${TAILNET.dataPlanePort}`,
      "--port",
      "0",
    ]);
    procs.push(relay);
    const ready = await relay.waitFor((l) => typeof l.loopback === "string", "the relay");
    net = { socket, relay: String(ready.loopback) };
  }
  const stateDir = join(dir, "coordinator");
  const coordinatorConfig = join(dir, "coordinator.json");
  await writeFile(
    coordinatorConfig,
    JSON.stringify({
      stateDir,
      ttlMs: 20_000,
      heartbeatMs: 1000,
      ...options,
      ...(net
        ? {
            tailnetSocket: net.socket,
            syncPort: TAILNET.syncPort,
            dataPlanePort: TAILNET.dataPlanePort,
          }
        : {}),
    }),
  );
  const coordinator = spawnLines(process.execPath, [
    here("./serve-workers/mcp-coordinator-proc.ts"),
    coordinatorConfig,
  ]);
  procs.push(coordinator);
  const ready = await coordinator.waitFor((l) => l.event === "ready", "the coordinator");
  const run = await coordinator.waitFor((l) => l.event === "run", "the run");
  const workerConfig = join(dir, "worker.json");
  await writeFile(
    workerConfig,
    JSON.stringify({
      stateDir: join(dir, "worker"),
      node: "worker-a",
      gateway: ready.gateway,
      ...(net
        ? {
            tailnet: {
              socket: net.socket,
              host: TAILNET.coordinator,
              port: TAILNET.syncPort,
              relay: net.relay,
            },
          }
        : { socket: ready.socket }),
    }),
  );
  const worker = spawnLines(process.execPath, [
    here("./serve-workers/mcp-worker-proc.ts"),
    workerConfig,
  ]);
  procs.push(worker);
  return { coordinator, worker, runId: String(run.runId) };
}

async function listsCallsAndIsRefused(tailnet: boolean) {
  const { coordinator, worker, runId } = await world(tailnet);
  const welcome = await worker.waitFor((l) => l.event === "ready", "the worker's welcome");
  // Its hello said it can reach the gateway.
  expect(welcome.mcp).toBe(true);
  const step = (name: string) =>
    worker.waitFor(
      (l) => l.event === "mcp" && (l.step === name || l.step === "failed" || l.step === "lane"),
      `the attempt's ${name}`,
    );

  // The harness's one MCP server is this host's front, by the gateway's name; the token is in
  // no sandbox spec.
  const servers = await step("servers");
  expect(servers).toMatchObject({ step: "servers", inSpec: false });
  expect(String((servers.servers as Record<string, string>).gateway)).toMatch(
    /^http:\/\/gateway\.factory\.internal:\d+\/mcp$/,
  );
  // It lists its one allowed tool, and calls it.
  expect(await step("list")).toMatchObject({
    step: "list",
    status: 200,
    result: { tools: [{ name: "tracker_list_issues" }] },
  });
  expect(await step("call")).toMatchObject({
    step: "call",
    status: 200,
    result: { content: [{ type: "text", text: expect.stringContaining("TRK-1") }] },
  });
  // A tool outside its grant is refused at the gateway, and never reaches the MCP server.
  expect(await step("outside")).toMatchObject({
    step: "outside",
    status: 200,
    error: "unknown tool: tracker_delete_issue",
  });
  if (tailnet)
    // The relay's `/mcp` reaches the gateway through the data plane, under the lease's grant.
    expect(await step("relay")).toMatchObject({ step: "relay", status: 200 });
  await coordinator.waitFor(
    (l) => l.event === "upstream" && l.tool === "list_issues",
    "the MCP server's call",
  );
  // Only the allowed tool ever reached the MCP server. (The worker's probes, below, start while
  // the lease is still live, so they may add more calls to it before the lease ends.)
  expect(
    new Set(coordinator.lines.filter((l) => l.event === "upstream").map((l) => l.tool)),
  ).toEqual(new Set(["list_issues"]));
  expect(coordinator.lines).toContainEqual({
    event: "gateway",
    method: "tools/call",
    outcome: "not_allowed",
  });

  // The attempt reports; its lease ends; the token it kept is refused on every path.
  await worker.waitFor((l) => l.event === "reported" && l.runId === runId, "the report");
  const dead = await worker.waitFor(
    (l) => {
      if (l.event !== "probe") return false;
      const p = l as {
        front: { status: number };
        gateway: { error?: string };
        relay?: { status: number };
      };
      return (
        p.front.status === 403 &&
        p.gateway.error === "upstream authorization failed" &&
        (!tailnet || p.relay?.status === 403)
      );
    },
    "the kept token refused everywhere",
    60_000,
  );
  expect(dead).toMatchObject({
    front: { status: 403 },
    gateway: { status: 200, error: "upstream authorization failed" },
  });
  if (tailnet) expect(dead).toMatchObject({ relay: { status: 403 } });
  // The gateway refused it because the broker did: no exchange after the lease.
  expect(coordinator.lines).toContainEqual({
    event: "gateway",
    method: "tools/call",
    outcome: "exchange_refused",
  });
  // Nothing reached the MCP server once the broker refused the lease's exchange: a probe may be
  // served while the lease is still live (it starts before the attempt reports), never after.
  const refused = coordinator.lines.findIndex(
    (l) => l.event === "gateway" && l.outcome === "exchange_refused",
  );
  const served = coordinator.lines.flatMap((l, i) => (l.event === "upstream" ? [i] : []));
  expect(refused).toBeGreaterThan(-1);
  expect(served.length).toBeGreaterThan(0);
  expect(served.every((i) => i < refused)).toBe(true);
}

it(
  "on the tailnet, a worker's attempt lists and calls its one allowed tool through its relay and the data plane, and its token dies with the lease",
  () => listsCallsAndIsRefused(true),
  180_000,
);

it(
  "on the coordinator's host, a worker's attempt reaches the gateway's own front, and its token dies with the lease",
  () => listsCallsAndIsRefused(false),
  120_000,
);

it("on the tailnet with a factory-net older than its coordinator, the coordinator starts and says so, and a relayed worker's MCP attempt fails closed", async () => {
  const { coordinator, worker } = await world(true, { olderDataPlane: true });
  const warned = await coordinator.waitFor((l) => l.event === "warn", "the coordinator's warning");
  expect(String(warned.message)).toContain("can't forward a worker's MCP requests");
  expect(String(warned.message)).toContain("until factory-net is restarted");
  // The worker can reach it, and says so; the coordinator gives its lease no MCP token, so its
  // attempt never runs without the tools its profile names.
  expect((await worker.waitFor((l) => l.event === "ready", "the worker's welcome")).mcp).toBe(true);
  const lane = await worker.waitFor((l) => l.event === "mcp", "the attempt's lane");
  expect(lane).toMatchObject({
    step: "lane",
    error: "the coordinator granted this lease no MCP access",
  });
  expect(coordinator.lines.some((l) => l.event === "gateway")).toBe(false);
}, 180_000);
