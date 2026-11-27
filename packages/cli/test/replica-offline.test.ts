/**
 * `factory replica` over the tailnet, started while factory-net can't say who this node is
 * (ADR-0013's "replicas keep serving their owners, stale, and say so"; P2-R2a M9).
 *
 * The coordinator is in this process: a team coordinator's engine behind the real sync routes, on
 * a Unix socket. factory-net is a stand-in whose `status` and `fetch` the test turns off and on;
 * its `fetch` carries each request to that socket, as factory-net carries it over the tailnet.
 *
 * And how old the copy is (P2-R2d N13): the time of the last page is kept in the copy's store, so
 * a cold start offline reports the copy's real age, and `--rebuild` clears it.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_ROUTES, type HealthResponse } from "@agentrail/contracts";
import { engine } from "@agentrail/core";
import { type NetClient, send } from "@agentrail/net";
import { coreSource, demoData } from "@agentrail/server";
import { openSqlite } from "@agentrail/store";
import {
  type CoreLog,
  type PeerTransport,
  requestOverUnix,
  sourceLog,
  syncRoutes,
  syncServer,
  unixAuthenticator,
  unixListener,
} from "@agentrail/sync";
import { memoryStore } from "@agentrail/workflow";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  joinedTransport,
  type ReplicaRuntime,
  type ReplicaStarted,
  replicaDomain,
  replicaServer,
  startReplica,
} from "../src/replica.ts";
import type { ReplicaArgs } from "../src/replica-args.ts";
import { OWNER_SOCKET_HEADERS } from "../src/team-client.ts";

const sqliteOpen = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;
const serve = process.versions.bun
  ? (await import("@agentrail/server/serve-bun")).serveBun
  : (await import("@agentrail/server/serve-node")).serveNode;

const OWNER = { kind: "user", id: "tester.owner", displayName: "Tester" } as const;
const IDENTITY = { coordinator: "mini", key: "install:test-coordinator" };
const NOW = Date.parse("2026-11-27T10:00:00Z");

/** factory-net, as far as a replica uses it. `fetches` counts what left this node. */
type FakeNet = Pick<NetClient, "fetch" | "status"> & {
  state: "running" | "starting" | "down";
  hostName: string;
  fetches: number;
};

let dir = "";
let stop: AbortController;
let closed: Promise<void> | undefined;
let coordinator: Awaited<ReturnType<typeof startCoordinator>>;
let started: ReplicaStarted[] = [];

async function startCoordinator() {
  const store = memoryStore();
  const source = await coreSource(store, { node: "workflow", owner: OWNER, identity: IDENTITY });
  const data = demoData(NOW, OWNER);
  await source.append(data.seed.map((fact, i) => ({ ...fact, key: `seed:${i}` })));
  const core = engine(store, "workflow", replicaDomain(), Date.now, { identity: IDENTITY });
  const socketPath = join(dir, "sync.sock");
  const handler = syncServer({
    authenticator: unixAuthenticator({ roles: ["worker", "replica"], pools: [] }),
    routes: [
      syncRoutes({
        log: sourceLog(core as unknown as CoreLog, IDENTITY.coordinator),
        maxWaitMs: 200,
      }),
    ],
  });
  const up = await unixListener({ socketPath }).listen(handler, stop.signal);
  closed = up.closed;
  let live = 0;
  return {
    socketPath,
    /** Every run in the coordinator's history. */
    runs: data.seed
      .filter((fact) => fact.type === "run.created")
      .map((fact) => fact.stream.slice("run:".length))
      .sort(),
    head: () => core.head(),
    /** One more commit in the coordinator's log. */
    async append() {
      const fact = data.live[live] as (typeof data.live)[number];
      await source.append([{ ...fact, key: `live:${live++}` }]);
    },
  };
}

function fakeNet(): FakeNet {
  const net: FakeNet = {
    state: "running",
    hostName: "laptop",
    fetches: 0,
    async status() {
      if (net.state === "down")
        return {
          ok: false,
          error: { code: "unreachable", message: "factory-net's socket isn't there" },
        } as never;
      // Running, or still coming up: `self` is there only once it is Running.
      return {
        ok: true,
        value: {
          backendState: net.state === "running" ? "Running" : "Starting",
          ...(net.state === "running" ? { self: { hostName: net.hostName } } : {}),
        },
      } as never;
    },
    async fetch(url, init = {}) {
      if (net.state !== "running")
        return {
          ok: false,
          error: { code: "unreachable", message: "not on the tailnet" },
        } as never;
      net.fetches++;
      const target = new URL(url);
      const answer = await requestOverUnix(coordinator.socketPath, {
        method: (init.method ?? "GET") as "GET" | "POST" | "PUT",
        path: `${target.pathname}${target.search}`,
        headers: init.headers ?? {},
        ...(init.body === undefined ? {} : { body: init.body as Uint8Array }),
        ...(init.signal === undefined ? {} : { signal: init.signal }),
        timeoutMs: init.timeoutMs ?? 10_000,
      });
      if (!answer.ok) return { ok: false, error: answer.error } as never;
      const { status, headers, body } = answer.value;
      return {
        ok: true,
        value: { status, headers, body, text: () => new TextDecoder().decode(body) },
      } as never;
    },
  };
  return net;
}

beforeEach(async () => {
  // Short, for a Unix socket's path.
  dir = mkdtempSync(join(tmpdir(), "sf-f37-"));
  chmodSync(dir, 0o700);
  stop = new AbortController();
  coordinator = await startCoordinator();
});
afterEach(async () => {
  for (const r of started.splice(0)) await r.close();
  stop.abort();
  await closed;
  rmSync(dir, { recursive: true, force: true });
});

type Output = { out: string[]; err: string[] };
async function start(
  net: FakeNet,
  options: {
    stateDir?: string;
    rebuild?: boolean;
    coordinator?: ReplicaArgs["coordinator"];
  } = {},
): Promise<
  ({ ok: true; replica: ReplicaStarted } | { ok: false; message: string }) & { output: Output }
> {
  const output: Output = { out: [], err: [] };
  const args: ReplicaArgs = {
    coordinator: options.coordinator ?? { transport: "tailnet", host: "mini", port: 7350 },
    stateDir: options.stateDir ?? join(dir, "replica"),
    tailnetSocket: join(dir, "factory-net.sock"),
    rebuild: options.rebuild ?? false,
    port: 0,
  };
  const rt: ReplicaRuntime = {
    cwd: dir,
    out: (text) => output.out.push(text),
    err: (text) => output.err.push(text),
    stop: new Promise(() => {}),
    sqlite: sqliteOpen,
    serve: replicaServer({ serve, owner: OWNER, port: 0 }),
    net,
    waitMs: 200,
    backoffMs: { first: 20, most: 100 },
  };
  const result = await startReplica(args, rt);
  if (!result.ok) return { ok: false, message: result.message, output };
  started.push(result.started);
  return { ok: true, replica: result.started, output };
}

async function stopReplica(replica: ReplicaStarted) {
  started = started.filter((r) => r !== replica);
  await replica.close();
}

async function until<T>(read: () => Promise<T> | T, done: (value: T) => boolean, what: string) {
  const deadline = Date.now() + 30_000;
  let last: T;
  do {
    last = await read();
    if (done(last)) return last;
    await new Promise((r) => setTimeout(r, 25));
  } while (Date.now() < deadline);
  throw new Error(`timed out waiting for ${what}: ${JSON.stringify(last)}`);
}

async function ownerGet<T>(stateDir: string, path: string): Promise<{ status: number; body: T }> {
  const answer = await send({
    socketPath: join(stateDir, "owner.sock"),
    method: "GET",
    path,
    headers: { ...OWNER_SOCKET_HEADERS },
    timeoutMs: 10_000,
  });
  if (!answer.ok) throw new Error(answer.error.message);
  return {
    status: answer.value.status,
    body: JSON.parse(new TextDecoder().decode(answer.value.body)) as T,
  };
}

/**
 * The runs the replica's owner is served, once its server has read the whole copy (it reads the
 * store in the background, so the first answers can be short).
 */
async function servedRuns(stateDir: string): Promise<string[]> {
  const served = await until(
    () => ownerGet<{ id: string }[]>(stateDir, API_ROUTES.runs),
    (answer) => answer.status === 200 && answer.body.length >= coordinator.runs.length,
    "the replica serving every run",
  );
  return served.body.map((run) => run.id).sort();
}

/** What a stopped replica's store keeps as the time of its last page: the raw value, and as read. */
async function keptSync(stateDir: string) {
  const store = await openSqlite(sqliteOpen, join(stateDir, "replica.sqlite"));
  try {
    const raw = await store.transaction((tx) => tx.get("clock", "replica-synced"));
    return { raw, at: raw ? Number(raw) : undefined };
  } finally {
    await store.close();
  }
}

const tailing = (replica: ReplicaStarted) =>
  until(
    () => replica.replicator.status(),
    (s) => s.state === "tailing",
    "the replica tailing",
  );
const caughtUp = (replica: ReplicaStarted) =>
  until(
    async () => [await replica.log.core().head(), await coordinator.head()],
    ([mine, theirs]) => mine?.seq === theirs?.seq && mine?.chain === theirs?.chain,
    "the replica holding the coordinator's head",
  );

describe("a tailnet replica started without factory-net (P2-R2a M9)", () => {
  it("a whole copy serves its owner from disk, stale, and follows the same authority again", async () => {
    const net = fakeNet();
    const stateDir = join(dir, "replica");
    // Joined and copied while on the tailnet: its own name is kept beside the copy.
    const first = await start(net);
    if (!first.ok) throw new Error(first.message);
    await tailing(first.replica);
    await caughtUp(first.replica);
    expect(JSON.parse(readFileSync(join(stateDir, "replica.json"), "utf8"))).toEqual({
      node: "laptop",
      transport: "tailnet",
    });
    expect(coordinator.runs.length).toBeGreaterThan(0);
    expect(await servedRuns(stateDir)).toEqual(coordinator.runs);
    await stopReplica(first.replica);
    // When its last page arrived: what the copy's age is counted from, kept in its store.
    const synced = first.replica.replicator.status().syncedAt as number;
    expect(synced).toBeGreaterThan(0);
    expect((await keptSync(stateDir)).at).toBe(synced);

    for (const state of ["down", "starting"] as const) {
      // A cold start with factory-net stopped, or still coming up: no `self` to ask for.
      net.state = state;
      const before = net.fetches;
      // Some time after the last sync, so the two can't be mistaken for each other.
      await new Promise((r) => setTimeout(r, 30));
      const coldAt = Date.now();
      const cold = await start(net);
      if (!cold.ok) throw new Error(`a whole copy didn't start offline: ${cold.message}`);
      expect(cold.replica.node).toBe("laptop");
      expect(cold.output.err.join("")).toContain("Serving laptop's copy from disk");
      // Its owner reads the copy on the owner socket.
      expect(await servedRuns(stateDir)).toEqual(coordinator.runs);
      // The banner's data: a replica of mini, whole, last synced when the earlier process got
      // its last page (P2-R2d N13). Not "never", and not the time of this start.
      const health = await ownerGet<HealthResponse>(stateDir, API_ROUTES.health);
      expect(health.body.node).toMatchObject({
        id: "laptop",
        role: "replica",
        coordinator: "mini",
        baseline: "complete",
        syncedAt: new Date(synced).toISOString(),
      });
      expect(Date.parse(health.body.node?.syncedAt as string)).toBeLessThan(coldAt);
      expect(cold.output.err.join("")).toContain(
        `as of its last sync (${new Date(synced).toISOString()})`,
      );
      // The transport is retried apart from serving, and nothing leaves this node meanwhile.
      const retrying = await until(
        () => cold.replica.replicator.status(),
        (s) => s.error !== undefined,
        "the replicator retrying",
      );
      expect(retrying.state).not.toBe("tailing");
      expect(retrying.error?.message).toContain("factory-net isn't on the tailnet");
      expect(net.fetches).toBe(before);
      // Failing to reach the coordinator moved nothing: the age is still the last page's.
      expect(retrying.syncedAt).toBe(synced);
      if (state === "down") {
        await stopReplica(cold.replica);
        expect((await keptSync(stateDir)).at).toBe(synced);
      } else {
        // factory-net is back under the same name: the replica follows the same authority on.
        await coordinator.append();
        net.state = "running";
        await tailing(cold.replica);
        await caughtUp(cold.replica);
        expect(await cold.replica.log.authority()).toMatchObject({
          state: "replica",
          following: { coordinator: "mini", key: IDENTITY.key, writer: "workflow" },
        });
        expect(net.fetches).toBeGreaterThan(before);
        // And the copy is as new as its newest page again.
        await until(
          () => cold.replica.replicator.status().syncedAt,
          (at) => at !== undefined && at >= coldAt,
          "a page after factory-net came back",
        );
        const fresh = await ownerGet<HealthResponse>(stateDir, API_ROUTES.health);
        expect(Date.parse(fresh.body.node?.syncedAt as string)).toBeGreaterThanOrEqual(coldAt);
      }
    }
  }, 60_000);

  it("a copy that never kept a sync time says so, and --rebuild clears the one it kept", async () => {
    const net = fakeNet();
    const stateDir = join(dir, "replica");
    const first = await start(net);
    if (!first.ok) throw new Error(first.message);
    await tailing(first.replica);
    await caughtUp(first.replica);
    await stopReplica(first.replica);
    expect((await keptSync(stateDir)).at).toBeGreaterThan(0);

    // A whole copy with no time kept (one made before the time was kept): offline it has none
    // to report, so health gives none and the banner keeps its "never synced" wording.
    const store = await openSqlite(sqliteOpen, join(stateDir, "replica.sqlite"));
    await store.transaction((tx) => tx.put("clock", "replica-synced", ""));
    await store.close();
    net.state = "down";
    const cold = await start(net);
    if (!cold.ok) throw new Error(cold.message);
    const health = await ownerGet<HealthResponse>(stateDir, API_ROUTES.health);
    expect(health.body.node).toMatchObject({ role: "replica", baseline: "complete" });
    expect(health.body.node?.syncedAt).toBeUndefined();
    expect(cold.output.err.join("")).toContain("as of its last sync;");
    await stopReplica(cold.replica);

    // --rebuild, over a Unix socket so it can run with the coordinator away. A copy first:
    const unixDir = join(dir, "u");
    const unix = { transport: "unix", socketPath: coordinator.socketPath } as const;
    const copied = await start(net, { stateDir: unixDir, coordinator: unix });
    if (!copied.ok) throw new Error(copied.message);
    await tailing(copied.replica);
    await caughtUp(copied.replica);
    await stopReplica(copied.replica);
    expect((await keptSync(unixDir)).at).toBeGreaterThan(0);
    // Rebuilt while nothing answers at the coordinator's address: the copy is empty again.
    const rebuilt = await start(net, {
      stateDir: unixDir,
      coordinator: { transport: "unix", socketPath: join(dir, "gone.sock") },
      rebuild: true,
    });
    if (!rebuilt.ok) throw new Error(rebuilt.message);
    expect(rebuilt.replica.rebuilt?.exported).toBeGreaterThan(0);
    expect(rebuilt.replica.replicator.status().syncedAt).toBeUndefined();
    const emptied = await ownerGet<HealthResponse>(unixDir, API_ROUTES.health);
    expect(emptied.body.node).toMatchObject({ role: "replica", baseline: "copying" });
    expect(emptied.body.node?.syncedAt).toBeUndefined();
    await stopReplica(rebuilt.replica);
    // Nothing is kept, and nothing was written to the new, empty store to say so.
    expect(await keptSync(unixDir)).toEqual({ raw: undefined, at: undefined });

    // Copying again keeps a time again.
    const again = await start(net, { stateDir: unixDir, coordinator: unix });
    if (!again.ok) throw new Error(again.message);
    await tailing(again.replica);
    await stopReplica(again.replica);
    expect((await keptSync(unixDir)).at).toBeGreaterThan(0);
  }, 60_000);

  it("a first copy, a partial copy and --rebuild still wait for the tailnet", async () => {
    const net = fakeNet();
    net.state = "down";
    // Never joined from this state directory: no name to start under.
    const fresh = await start(net);
    expect(fresh).toMatchObject({ ok: false });
    expect((fresh as { message: string }).message).toContain("start factory-net node first");
    expect(existsSync(join(dir, "replica", "replica.sqlite"))).toBe(false);

    // Joined, and following the coordinator, but without the baseline: a partial copy.
    const partial = join(dir, "partial");
    mkdirSync(partial, { mode: 0o700 });
    net.state = "running";
    const joined = await start(net, { stateDir: partial });
    if (!joined.ok) throw new Error(joined.message);
    await stopReplica(joined.replica);
    for (const suffix of ["", "-wal", "-shm"])
      rmSync(join(partial, `replica.sqlite${suffix}`), { force: true });
    const store = await openSqlite(sqliteOpen, join(partial, "replica.sqlite"));
    const follower = engine(store, "laptop", replicaDomain(), Date.now, { role: "replica" });
    const followed = await follower.follow({
      epoch: 1,
      writer: "workflow",
      how: "initial",
      ...IDENTITY,
    });
    expect(followed).toMatchObject({ ok: true });
    await store.close();
    net.state = "down";
    const half = await start(net, { stateDir: partial });
    expect(half).toMatchObject({ ok: false });
    expect((half as { message: string }).message).toContain("doesn't hold a whole copy yet");

    // A whole copy, but --rebuild throws it away first: that needs the coordinator.
    net.state = "running";
    const whole = await start(net);
    if (!whole.ok) throw new Error(whole.message);
    await tailing(whole.replica);
    await stopReplica(whole.replica);
    net.state = "down";
    const rebuild = await start(net, { rebuild: true });
    expect(rebuild).toMatchObject({ ok: false });
    expect((rebuild as { message: string }).message).toContain("--rebuild");
    // The copy is still there, and still starts offline.
    const cold = await start(net);
    expect(cold).toMatchObject({ ok: true });
  }, 60_000);

  it("sends nothing under the kept name when factory-net comes back as another node", async () => {
    const net = fakeNet();
    const sent: string[] = [];
    const inner: PeerTransport = {
      async request(_peer, request) {
        sent.push(request.path);
        return { ok: true, value: { status: 200, headers: {}, body: new Uint8Array() } };
      },
    };
    const peer = { transport: "tailnet", host: "mini" } as const;
    const request = { method: "GET", path: "/sync/v1/log", headers: {} } as const;
    const transport = joinedTransport(inner, net, "laptop", false);
    net.state = "down";
    expect(await transport.request(peer, request)).toMatchObject({
      ok: false,
      error: { code: "unreachable" },
    });
    net.state = "running";
    net.hostName = "laptop-2";
    const renamed = await transport.request(peer, request);
    expect(renamed).toMatchObject({ ok: false, error: { code: "unreachable" } });
    expect((renamed as { error: { message: string } }).error.message).toContain("joined as laptop");
    expect(sent).toEqual([]);
    net.hostName = "laptop";
    expect(await transport.request(peer, request)).toMatchObject({ ok: true });
    expect(await transport.request(peer, request)).toMatchObject({ ok: true });
    expect(sent).toHaveLength(2);
  });
});
