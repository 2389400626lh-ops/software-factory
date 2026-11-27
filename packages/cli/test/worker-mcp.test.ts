/**
 * MCP on a worker host (P2-F48, P2-R3a H1): the front named `gateway.factory.internal` that holds
 * each attempt's run token outside its sandbox, and forwards to the relay's `/mcp` (a relayed
 * worker) or to the coordinator's gateway front on loopback (a worker on its host).
 */
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type ServerResponse } from "node:http";
import { request as httpsRequest } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Fence } from "@agentrail/core";
import type { SandboxProvider } from "@agentrail/sandbox";
import { afterEach, expect, it } from "vitest";
import { gatewayRoutes } from "../../sandbox/src/gateway.ts";
import type { LeaseMcpAccess } from "../../sync/src/contract.ts";
import { openMcpTlsFront } from "../src/up-mcp-http.ts";
import { openWorkerMcp, type WorkerMcp } from "../src/worker-mcp.ts";
import { mcpCall } from "./serve-workers/mcp-fakes.ts";

const fence = (holder: string, generation = 1): Fence => ({
  stream: "lease:run-1:implement",
  holder,
  epoch: 1,
  generation,
});
const access = (
  token: string,
  authority = "gateway.factory.internal:1",
  caPem = "",
): LeaseMcpAccess => ({
  token,
  expiresAt: Date.now() + 60_000,
  authority,
  caPem,
});

const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close().catch(() => undefined);
});

/** A stand-in for factory-net's relay: what reached `/mcp`, answered by `answer`. */
async function fakeRelay(answer?: (res: ServerResponse) => void) {
  const seen: {
    method: string | undefined;
    url: string | undefined;
    authorization: string | undefined;
    apiKey: string | undefined;
  }[] = [];
  const server: Server = createServer((req, res) => {
    seen.push({
      method: req.method,
      url: req.url,
      authorization: req.headers.authorization,
      apiKey: req.headers["x-api-key"] as string | undefined,
    });
    req.resume();
    if (answer) return answer(res);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { through: "relay" } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

async function front(route: Parameters<typeof openWorkerMcp>[0]["route"], now?: () => number) {
  const dir = await mkdtemp(join(tmpdir(), "sf-p2-f48-front-"));
  const mcp = await openWorkerMcp({ stateDir: dir, route, ...(now ? { now } : {}), sweepMs: 50 });
  closers.push(async () => {
    await mcp.close();
    await rm(dir, { recursive: true, force: true });
  });
  return mcp;
}

/** The token the Docker egress gateway would add for this lane: from its binding, outside the box. */
async function boxToken(mcp: WorkerMcp, lane: ReturnType<WorkerMcp["lane"]>) {
  const authority = new URL(lane.mcpServers.gateway ?? "").host;
  const spec = lane.bindSandbox({
    ttlMs: 10_000,
    network: { mode: "allowlist", allow: [authority] },
  });
  const { routes } = await gatewayRoutes(spec, mcp.resolveSecret, mcp.gateway);
  return { spec, token: routes.find((r) => r.host === authority)?.token };
}

it("adds the lease's token outside the box and forwards only it, through the relay's /mcp", async () => {
  const relay = await fakeRelay();
  const mcp = await front({ relay: relay.url });
  mcp.hold("run-1/implement/1", fence("worker-a"), access("test-token-mcp-run-1"), 60_000);
  const lane = mcp.lane("run-1/implement/1");
  // The harness names only this host's front, by its name.
  expect(lane.mcpServers).toEqual({
    gateway: `http://gateway.factory.internal:${mcp.gateway.port}/mcp`,
  });
  const { spec, token } = await boxToken(mcp, lane);
  expect(token).toBe("test-token-mcp-run-1");
  expect(JSON.stringify(spec).includes("test-token-mcp-run-1")).toBe(false);

  const answer = await mcpCall(mcp.gateway, token, { method: "tools/list" });
  expect(answer).toEqual({
    status: 200,
    body: { jsonrpc: "2.0", id: 1, result: { through: "relay" } },
  });
  expect(relay.seen).toEqual([
    {
      method: "POST",
      url: "/mcp",
      authorization: "Bearer test-token-mcp-run-1",
      apiKey: undefined,
    },
  ]);

  // Nothing else is forwarded: no bearer, another, a second credential, another path, another
  // name, another trust anchor.
  expect((await mcpCall(mcp.gateway, undefined, { method: "tools/list" })).status).toBe(403);
  expect(
    (await mcpCall(mcp.gateway, "test-token-mcp-other", { method: "tools/list" })).status,
  ).toBe(403);
  const raw = (path: string, headers: Record<string, string>) =>
    new Promise<number>((resolve) => {
      const r = httpsRequest(
        {
          hostname: "127.0.0.1",
          port: mcp.gateway.port,
          path,
          method: "POST",
          servername: mcp.gateway.serverName,
          ca: mcp.gateway.caPem,
          agent: false,
          headers,
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      r.on("error", () => resolve(0));
      r.end("{}");
    });
  const bearer = { authorization: "Bearer test-token-mcp-run-1" };
  expect(await raw("/mcp", { ...bearer, "x-api-key": "test-token-mcp-run-1" })).toBe(403);
  expect(await raw("/mcp/tools", bearer)).toBe(404);
  expect(await raw("/mcp?x=1", bearer)).toBe(404);
  expect(
    (await mcpCall({ ...mcp.gateway, serverName: "example.com" }, token, { method: "tools/list" }))
      .status,
  ).toBe(0);
  expect(relay.seen).toHaveLength(1);

  // The binding resolves only on the front's own authority, and only while the lane is open.
  const binding = spec.secretBindings?.[0];
  if (!binding) throw new Error("no binding");
  expect(await mcp.resolveSecret({ ...binding, host: "127.0.0.1:1" })).toBeUndefined();
  lane.close();
  expect(await mcp.resolveSecret(binding)).toBeUndefined();
  expect((await mcpCall(mcp.gateway, token, { method: "tools/list" })).status).toBe(403);
  expect(relay.seen).toHaveLength(1);
});

it("never outlives the lease on this host: its deadline, a renewal, and the lease's end", async () => {
  const relay = await fakeRelay();
  const clock = { now: 1_000 };
  const mcp = await front({ relay: relay.url }, () => clock.now);
  const key = "run-1/implement/1";
  mcp.hold(key, fence("worker-a"), access("test-token-mcp-deadline"), 5_000);
  const lane = mcp.lane(key);
  const { token } = await boxToken(mcp, lane);
  expect((await mcpCall(mcp.gateway, token, { method: "tools/list" })).status).toBe(200);
  clock.now += 4_000;
  // A renewal gives the lease more time from now.
  mcp.renewed(fence("worker-a"), 5_000);
  clock.now += 4_000;
  expect((await mcpCall(mcp.gateway, token, { method: "tools/list" })).status).toBe(200);
  // Another fence's renewal moves nothing.
  mcp.renewed(fence("worker-a", 2), 60_000);
  clock.now += 2_000;
  expect((await mcpCall(mcp.gateway, token, { method: "tools/list" })).status).toBe(403);
  expect(() => mcp.lane(key)).toThrow(/lapsed/);
  // The sweep forgets it.
  await new Promise((r) => setTimeout(r, 200));
  expect(mcp.held()).toBe(0);
  expect(() => mcp.lane(key)).toThrow(/no MCP access/);

  // The lease ends (a report, a release, a refused renewal): forgotten at once.
  mcp.hold(key, fence("worker-a", 3), access("test-token-mcp-next"), 60_000);
  const next = mcp.lane(key);
  const second = await boxToken(mcp, next);
  expect((await mcpCall(mcp.gateway, second.token, { method: "tools/list" })).status).toBe(200);
  mcp.forget(fence("worker-a", 3));
  expect((await mcpCall(mcp.gateway, second.token, { method: "tools/list" })).status).toBe(403);
  expect(mcp.held()).toBe(0);
});

it("cuts a stream still open through a lane when its lease ends", async () => {
  let opened: ServerResponse | undefined;
  const relay = await fakeRelay((res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write("event: message\ndata: first\n\n");
    opened = res;
  });
  const mcp = await front({ relay: relay.url });
  mcp.hold("k", fence("worker-a"), access("test-token-mcp-stream"), 60_000);
  const lane = mcp.lane("k");
  const { token } = await boxToken(mcp, lane);
  const ended = new Promise<string>((resolve) => {
    const r = httpsRequest(
      {
        hostname: "127.0.0.1",
        port: mcp.gateway.port,
        path: "/mcp",
        method: "GET",
        servername: mcp.gateway.serverName,
        ca: mcp.gateway.caPem,
        agent: false,
        headers: { authorization: `Bearer ${token}`, accept: "text/event-stream" },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8").on("data", (c: string) => {
          text += c;
          if (text.includes("first")) mcp.forget(fence("worker-a"));
        });
        res.on("close", () => resolve(text));
        res.on("error", () => resolve(text));
      },
    );
    r.on("error", () => resolve("request error"));
    r.end();
  });
  expect(await ended).toContain("data: first");
  expect(opened?.writableEnded).toBe(false);
});

it("on the coordinator's host, forwards to the gateway's own front, pinned to its certificate", async () => {
  const seen: (string | undefined)[] = [];
  const gateway: Server = createServer((req, res) => {
    seen.push(req.headers.authorization);
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { through: "loopback" } }));
  });
  await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
  closers.push(
    () =>
      new Promise<void>((resolve) => {
        gateway.closeAllConnections();
        gateway.close(() => resolve());
      }),
  );
  // The coordinator's own TLS front (up-mcp-http.ts) before its gateway.
  const dir = await mkdtemp(join(tmpdir(), "sf-p2-f48-coordinator-"));
  closers.push(() => rm(dir, { recursive: true, force: true }));
  const coordinator = await openMcpTlsFront(dir, (gateway.address() as AddressInfo).port);
  closers.push(() => coordinator.close());
  const mcp = await front({ loopback: true });
  const authority = `${coordinator.serverName}:${coordinator.port}`;
  mcp.hold(
    "k",
    fence("worker-a"),
    access("test-token-mcp-loopback", authority, coordinator.caPem),
    60_000,
  );
  const { token } = await boxToken(mcp, mcp.lane("k"));
  expect(await mcpCall(mcp.gateway, token, { method: "tools/list" })).toEqual({
    status: 200,
    body: { jsonrpc: "2.0", id: 1, result: { through: "loopback" } },
  });
  expect(seen).toEqual(["Bearer test-token-mcp-loopback"]);
  // A lease whose access names another trust anchor never reaches the gateway.
  mcp.hold(
    "other",
    fence("worker-b"),
    access("test-token-mcp-pinned", authority, mcp.gateway.caPem),
    60_000,
  );
  const pinned = await boxToken(mcp, mcp.lane("other"));
  expect((await mcpCall(mcp.gateway, pinned.token, { method: "tools/list" })).status).toBe(502);
  // Nor one whose authority isn't the gateway's name.
  mcp.hold(
    "named",
    fence("worker-c"),
    access("test-token-mcp-named", `example.com:${coordinator.port}`, coordinator.caPem),
    60_000,
  );
  const named = await boxToken(mcp, mcp.lane("named"));
  expect((await mcpCall(mcp.gateway, named.token, { method: "tools/list" })).status).toBe(502);
  expect(seen).toHaveLength(1);
});

it("binds only a Docker box behind the egress gateway", async () => {
  const relay = await fakeRelay();
  const mcp = await front({ relay: relay.url });
  mcp.hold("k", fence("worker-a"), access("test-token-mcp-docker"), 60_000);
  const lane = mcp.lane("k");
  const created: unknown[] = [];
  const provider = (secretInjection: boolean): SandboxProvider => ({
    id: "docker",
    capabilities: () => ({ secretInjection, egressControl: true }) as never,
    list: async () => [],
    create: async (spec) => {
      created.push(spec);
      return undefined as never;
    },
  });
  const entry = (p: SandboxProvider) => ({ provider: p, env: {}, reach: "loopback" as const });
  expect(() => lane.sandboxDeps({ ssh: entry(provider(true)) })).toThrow(/Docker egress gateway/);
  expect(() => lane.sandboxDeps({ docker: entry(provider(false)) })).toThrow(
    /Docker egress gateway/,
  );
  const deps = lane.sandboxDeps({ docker: entry(provider(true)) });
  const authority = `gateway.factory.internal:${mcp.gateway.port}`;
  await deps.sandboxes.docker?.provider.create({
    ttlMs: 1000,
    network: { mode: "allowlist", allow: [authority] },
  });
  expect(created).toEqual([
    {
      ttlMs: 1000,
      network: { mode: "allowlist", allow: [authority] },
      secretBindings: [{ host: authority, name: expect.stringMatching(/^mcp:/) }],
    },
  ]);
  expect(JSON.stringify(created).includes("test-token-mcp-docker")).toBe(false);
});
