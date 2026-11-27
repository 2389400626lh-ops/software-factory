import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { type FactoryMcpSessionResponse, TEAM_API_ROUTES } from "@agentrail/contracts";
import { createApp, memorySource, startServer, type TeamOptions } from "@agentrail/server";
import { expect, it } from "vitest";
import { runAsync } from "../../cli/src/main.ts";
import { wireFactoryMcp } from "../../cli/src/up-factory-mcp.ts";
import { harness } from "../../context/test/helpers.ts";
import { serveNode } from "../../server/src/serve-node.ts";
import { requester, setup } from "../../workflow/test/fixture.ts";
import { TOOLS } from "../src/index.ts";

const origin = "http://127.0.0.1:7347";
const path = TEAM_API_ROUTES.factoryMcpSessions;
const me = { kind: "user", id: "owner" } as const;
const team: TeamOptions = {
  node: "local",
  directory: () => ({
    owner: me.id,
    users: [{ id: me.id, roles: ["admin"], status: "active", identities: [] }],
    groups: [],
    bindings: [],
  }),
};
function post(body: unknown, from = origin) {
  return new Request(from + path, {
    method: "POST",
    headers: {
      host: new URL(from).host,
      origin: from,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}
async function fixture() {
  const t = await setup({ scheduler: { localWorker: false } });
  const runId = await t.submit();
  const wire = (origin: string) =>
    wireFactoryMcp({
      origin,
      engine: t.engine,
      dispatcher: t.scheduler.workers,
      context: harness().service,
    });
  return { t, runId, wire, options: { version: "test", source: memorySource(), me } };
}

it("issues sessions only on the owner socket in team mode and loopback in solo mode", async () => {
  const f = await fixture();
  const { issueSession, sessions } = f.wire(origin);
  const options = { ...f.options, port: () => 7347, factoryMcpSessions: issueSession };
  const app = createApp({ ...options, team });
  const solo = createApp(options);
  const pendingTeam = createApp({ ...options, team: { ...team, directory: () => null } });
  const body = { runId: f.runId, ttlSeconds: 30, scopes: ["work.get"] };
  for (const api of [solo, pendingTeam]) {
    expect((await api.fetchOn("owner_socket")(post(body, "http://localhost"))).status).toBe(403);
    expect((await api.fetch(post(body))).status).toBe(201);
  }
  const defaults = (await (
    await solo.fetch(post({ runId: f.runId }))
  ).json()) as FactoryMcpSessionResponse;
  expect(defaults.scopes).toEqual(TOOLS);
  expect(defaults.expiresAt).toBe(new Date(f.t.clock.now + 3600_000).toISOString());
  const denied = await app.fetch(post(body));
  expect(denied.status).toBe(403);
  expect(await denied.json()).toMatchObject({ ok: false, code: "role_required" });
  expect((await app.fetchOn("tailnet")(post(body))).status).toBe(403);
  const response = await app.fetchOn("owner_socket")(post(body, "http://localhost"));
  expect(response.status).toBe(201);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const issued = (await response.json()) as FactoryMcpSessionResponse;
  expect(issued.url).toBe(`${origin}/mcp`);
  expect(issued.expiresAt).toBe(new Date(f.t.clock.now + 30_000).toISOString());
  expect(await sessions.authenticate(issued.token)).toMatchObject({
    runId: f.runId,
    scopes: ["work.get"],
  });
  for (const invalid of [
    { ttlSeconds: 28_801 },
    { ttlSeconds: 0 },
    { ttlSeconds: 0.5 },
    { scopes: ["unknown"] },
    { scopes: "submit" },
    { runId: "../run" },
  ]) {
    expect((await solo.fetch(post({ ...body, ...invalid }))).status).toBe(400);
  }
  expect((await solo.fetch(post({ runId: "r_unknown" }))).status).toBe(404);
  expect((await f.t.act(f.runId, { kind: "cancel" }, requester)).ok).toBe(true);
  expect((await solo.fetch(post(body))).status).toBe(404);
});

it("prints a usable CLI session once on stdout over the owner socket and solo loopback", async () => {
  const f = await fixture();
  const dir = await mkdtemp("/tmp/sf-f49-");
  try {
    for (const throughOwner of [true, false]) {
      let wiring: ReturnType<typeof f.wire>;
      const server = await startServer({
        ...f.options,
        port: 0,
        serve: serveNode,
        ...(throughOwner && { ownerSocket: join(dir, "owner.sock"), team }),
        factoryMcpSessions: (body) => wiring.issueSession(body),
        mcp: (r) => wiring.handle(r),
      });
      try {
        wiring = f.wire(server.url);
        const args = [
          "mcp",
          "session",
          ...(throughOwner ? ["--state-dir", dir] : ["--port", String(server.port)]),
        ];
        const result = await runAsync(
          [...args, "--run", f.runId, "--scopes", "work.get,submit", "--ttl", "120"],
          { cwd: dir },
        );
        expect(result.code).toBe(0);
        expect(result.stderr).toBe("");
        expect(result.stdout.includes(`${server.url}/mcp`)).toBe(true);
        const tokens = [...result.stdout.matchAll(/Bearer ([A-Za-z0-9_-]{43})/g)];
        expect(tokens.length).toBe(1);
        const request = await fetch(`${server.url}/mcp`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${tokens[0]?.[1]}`,
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        });
        expect(request.status).toBe(200);
        expect(
          ((await request.json()) as { result: { tools: { name: string }[] } }).result.tools.map(
            (tool) => tool.name,
          ),
        ).toEqual(["work.get", "submit"]);
        const refused = await runAsync([...args, "--run", "r_unknown"], { cwd: dir });
        expect(refused.code).toBe(1);
        expect(refused.stdout).toBe("");
        expect(refused.stderr).toContain("run");
      } finally {
        await server.close();
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
