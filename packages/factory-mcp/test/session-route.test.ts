import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type FactoryMcpSessionResponse, TEAM_API_ROUTES } from "@agentrail/contracts";
import { createApp, memorySource, startServer, type TeamOptions } from "@agentrail/server";
import { serveNode } from "@agentrail/server/serve-node";
import { type CompiledFactory, compileFactory, LOCAL_GRANT } from "@agentrail/workflow";
import { expect, it } from "vitest";
import { runAsync } from "../../cli/src/main.ts";
import { wireFactoryMcp } from "../../cli/src/up-factory-mcp.ts";
import { harness } from "../../context/test/helpers.ts";
import {
  factoryYaml,
  loadAgent,
  requester,
  runnerYaml,
  setup,
} from "../../workflow/test/fixture.ts";
import { DEFAULT_TOOLS } from "../src/index.ts";

const origin = "http://127.0.0.1:7347";
const issue = TEAM_API_ROUTES.factoryMcpSessions;
const revoke = TEAM_API_ROUTES.factoryMcpSessionRevoke;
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
function post(path: string, body: unknown, from = origin) {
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
async function fixture(factory?: CompiledFactory) {
  let lookup: ReturnType<typeof wireFactoryMcp>["heldFor"] | undefined;
  const t = await setup({
    ...(factory && { factory }),
    scheduler: { localWorker: false, heldFor: (id, tx) => lookup?.(id, tx) },
  });
  const runId = await t.submit();
  const wire = (origin: string) => {
    const mcp = wireFactoryMcp({
      origin,
      engine: t.engine,
      dispatcher: t.scheduler.workers,
      context: harness().service,
    });
    lookup = mcp.heldFor;
    return mcp;
  };
  return { t, runId, wire, options: { version: "test", source: memorySource(), me } };
}

it("uses the same owner channels for issuing and revoking, including on uninitialized teams", async () => {
  const f = await fixture();
  const { issueSession, revokeSession, sessions } = f.wire(origin);
  const options = {
    ...f.options,
    port: () => 7347,
    factoryMcpSessions: issueSession,
    factoryMcpSessionRevoke: revokeSession,
  };
  const app = createApp({ ...options, team });
  const solo = createApp(options);
  const pendingTeam = createApp({ ...options, team: { ...team, directory: () => null } });
  const body = { runId: f.runId, ttlSeconds: 30, scopes: ["work.get"] };
  for (const path of [issue, revoke]) {
    for (const api of [solo, pendingTeam])
      expect((await api.fetchOn("owner_socket")(post(path, body, "http://localhost"))).status).toBe(
        403,
      );
    expect((await app.fetch(post(path, body))).status).toBe(403);
    expect((await app.fetchOn("tailnet")(post(path, body))).status).toBe(403);
  }
  for (const api of [solo, pendingTeam]) {
    const response = await api.fetch(post(issue, { runId: f.runId }));
    expect(response.status).toBe(201);
    const defaults = (await response.json()) as FactoryMcpSessionResponse;
    expect(defaults.scopes).toEqual(DEFAULT_TOOLS);
    expect(defaults.scopes.some((s) => s.startsWith("peer."))).toBe(false);
    expect(defaults.expiresAt).toBe(new Date(f.t.clock.now + 3600_000).toISOString());
    expect((await api.fetch(post(revoke, { token: defaults.token }))).status).toBe(204);
  }
  const owner = app.fetchOn("owner_socket");
  const response = await owner(post(issue, body, "http://localhost"));
  expect(response.status).toBe(201);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const issued = (await response.json()) as FactoryMcpSessionResponse;
  expect(issued.url).toBe(`${origin}/mcp`);
  expect(issued.expiresAt).toBe(new Date(f.t.clock.now + 30_000).toISOString());
  expect(await sessions.authenticate(issued.token)).toMatchObject({
    runId: f.runId,
    scopes: ["work.get"],
  });
  expect(await sessions.heldFor(f.runId)).toBeUndefined();
  const child = await sessions.child(issued.token, {
    runId: f.runId,
    scopes: [],
    expiresAt: f.t.clock.now + 1000,
  });
  for (const token of [issued.token, issued.token, "test-token-unknown".padEnd(43, "x")]) {
    const res = await owner(post(revoke, { token }, "http://localhost"));
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
  }
  expect(await sessions.authenticate(child)).toBeUndefined();
  expect(await sessions.authenticate(issued.token)).toBeUndefined();
  for (const invalid of [
    { ttlSeconds: 28_801 },
    { ttlSeconds: 0 },
    { ttlSeconds: 0.5 },
    { scopes: ["unknown"] },
    { scopes: "submit" },
    { runId: "../run" },
  ]) {
    expect((await solo.fetch(post(issue, { ...body, ...invalid }))).status).toBe(400);
  }
  expect((await solo.fetch(post(issue, { runId: "r_unknown" }))).status).toBe(404);
  expect((await f.t.act(f.runId, { kind: "cancel" }, requester)).ok).toBe(true);
  expect((await solo.fetch(post(issue, body))).status).toBe(404);
});

for (const [label, pool, profile, message] of [
  [
    "local",
    { providers: [{ type: "local", isolation: "direct" }] },
    false,
    /provider.*docker.*ssh/i,
  ],
  [
    "tagged",
    { providers: [{ type: "docker", isolation: "container" }], worker_tags: ["gpu"] },
    false,
    /tag.*gpu/i,
  ],
  ["MCP", { providers: [{ type: "docker", isolation: "container" }] }, true, /MCP/i],
] as const) {
  it(`explains the ${label} mismatch without reserving the run`, async () => {
    const compiled = await compileFactory(
      [
        factoryYaml({ pools: { local: pool } }),
        runnerYaml,
        ...(profile
          ? [
              {
                file: ".factory/profiles/tracker.yaml",
                data: {
                  apiVersion: "factory/v1beta1",
                  kind: "TaskProfile",
                  metadata: { name: "tracker" },
                  spec: {
                    match: "true",
                    mcp: [{ server: "tracker", tools: ["read"] }],
                    context: { budget_tokens: 1000 },
                  },
                },
              },
            ]
          : []),
      ],
      { loadAgent },
    );
    if (!compiled.ok) throw Error(JSON.stringify(compiled.error));
    const f = await fixture(compiled.value);
    const w = f.wire(origin);
    const execution = await w.issueSession({ runId: f.runId });
    expect(execution.status).toBe(422);
    expect(((await execution.json()) as { error: string }).error).toMatch(message);
    expect(await w.heldFor(f.runId)).toBeUndefined();

    const observer = await w.issueSession({ runId: f.runId, scopes: ["work.get"] });
    expect(observer.status).toBe(201);
    expect(await w.heldFor(f.runId)).toBeUndefined();

    // Seed an execution hold as stored before eligibility was checked.
    const previous = await w.sessions.issue({
      runId: f.runId,
      scopes: ["work.claim"],
      expiresAt: f.t.clock.now + 60000,
    });
    const oldWorker = (await w.sessions.authenticate(previous))?.worker;
    await f.t.store.transaction(async (tx) => {
      const key = "factory-mcp:sessions";
      const entries = JSON.parse((await tx.get("authority", key)) ?? "{}") as Record<
        string,
        { worker: string; holdsRun?: true }
      >;
      const entry = Object.values(entries).find((e) => e.worker === oldWorker);
      if (!entry) throw Error("missing session");
      entry.holdsRun = true;
      await tx.put("authority", key, JSON.stringify(entries));
    });
    await f.t.drain();
    expect(await w.heldFor(f.runId)).toBeUndefined();
    const response = await w.handle(
      new Request(`${origin}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${previous}`,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "work.claim", arguments: { key: "legacy" } },
        }),
      }),
    );
    const result = (await response.json()) as { result: { content: { text: string }[] } };
    expect(JSON.parse(result.result.content[0]?.text ?? "{}").data).toMatchObject({
      ok: false,
      error: "ineligible",
      message: expect.stringMatching(message),
    });
    const dispatcher = f.t.scheduler.workers;
    dispatcher.admit("capable", LOCAL_GRANT);
    expect(
      (
        await dispatcher.hello("capable", {
          protocol: 1,
          version: "test",
          pools: ["*"],
          providers: ["*"],
          harnesses: ["*"],
          capacity: { agents: 1 },
        })
      ).ok,
    ).toBe(true);
    expect(
      await dispatcher.claim(
        "capable",
        { claimId: "retry", free: 1, waitMs: 0 },
        new AbortController().signal,
      ),
    ).toMatchObject({
      ok: true,
      value: { request: { runId: f.runId } },
    });
  });
}

it("holds the run for the issued worker across restart until revoke or exact expiry", async () => {
  const f = await fixture();
  const w = f.wire(origin);
  const body = { runId: f.runId, ttlSeconds: 30 };
  const responses = await Promise.all([w.issueSession(body), w.issueSession(body)]);
  expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
  const issued = (await responses
    .find((r) => r.status === 201)
    ?.json()) as FactoryMcpSessionResponse;
  const worker = (await w.sessions.authenticate(issued.token))?.worker;
  expect(typeof worker).toBe("string");
  const child = await w.sessions.child(issued.token, {
    runId: f.runId,
    scopes: ["work.claim"],
    expiresAt: f.t.clock.now + 1000,
  });
  expect((await w.sessions.authenticate(child))?.worker).not.toBe(worker);
  const restarted = f.wire(origin);
  expect(await restarted.heldFor(f.runId)).toBe(worker);
  expect(await f.t.store.transaction((tx) => restarted.heldFor(f.runId, tx))).toBe(worker);
  expect(await restarted.heldFor("r_other")).toBeUndefined();
  await restarted.revokeSession({ token: issued.token });
  expect(await w.heldFor(f.runId)).toBeUndefined();
  const next = (await (await w.issueSession(body)).json()) as FactoryMcpSessionResponse;
  const nextWorker = (await w.sessions.authenticate(next.token))?.worker;
  expect(nextWorker).not.toBe(worker);
  f.t.clock.now += 29_999;
  expect(await restarted.heldFor(f.runId)).toBe(nextWorker);
  f.t.clock.now++;
  expect(await restarted.heldFor(f.runId)).toBeUndefined();
  expect((await restarted.issueSession(body)).status).toBe(201);
});

it("refuses an already issued bearer at authentication when its run finishes", async () => {
  const f = await fixture();
  const w = f.wire(origin);
  const issued = (await (
    await w.issueSession({ runId: f.runId })
  ).json()) as FactoryMcpSessionResponse;
  const call = () =>
    w.handle(
      new Request(`${origin}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${issued.token}`,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
  expect((await call()).status).toBe(200);
  expect((await f.t.act(f.runId, { kind: "cancel" }, requester)).ok).toBe(true);
  expect((await call()).status).toBe(401);
  expect(await w.sessions.authenticate(issued.token)).toBeUndefined();
  expect(await w.heldFor(f.runId)).toBeUndefined();
});

it("hands the client a protected config and revokes over the owner socket and solo loopback", async () => {
  const f = await fixture();
  const dir = await mkdtemp("/tmp/sf-p2-f60-session-");
  try {
    for (const throughOwner of [true, false]) {
      let wiring: ReturnType<typeof f.wire>;
      const server = await startServer({
        ...f.options,
        port: 0,
        serve: serveNode,
        ...(throughOwner && { ownerSocket: join(dir, "owner.sock"), team }),
        factoryMcpSessions: (body) => wiring.issueSession(body),
        factoryMcpSessionRevoke: (body) => wiring.revokeSession(body),
        mcp: (r) => wiring.handle(r),
      });
      try {
        wiring = f.wire(server.url);
        const args = [
          "mcp",
          "session",
          ...(throughOwner ? ["--state-dir", dir] : ["--port", String(server.port)]),
        ];
        const cli = (...flags: string[]) => runAsync([...args, ...flags], { cwd: dir });
        const file = throughOwner ? "team.json" : "solo.json";
        const path = join(dir, file);
        expect((await cli("--run", f.runId)).code).toBe(2);
        expect((await cli("--run", f.runId, "--write", file, "--token-only")).code).toBe(2);
        const result = await cli(
          "--run",
          f.runId,
          "--write",
          file,
          "--scopes",
          "work.get,submit",
          "--ttl",
          "120",
        );
        expect(result.code).toBe(0);
        const data = await readFile(path, "utf8");
        const config = JSON.parse(data).mcpServers.factory;
        const token = config.headers.Authorization.slice("Bearer ".length);
        expect(/^[A-Za-z0-9_-]{43}$/.test(token)).toBe(true);
        expect((result.stdout + result.stderr).includes(token)).toBe(false);
        expect(result.stdout).toContain(`${server.url}/mcp`);
        expect(result.stdout).toContain(new Date(f.t.clock.now + 120_000).toISOString());
        expect((await stat(path)).mode & 0o777).toBe(0o600);
        expect(config.type).toBe("http");
        expect(config.url).toBe(`${server.url}/mcp`);
        const request = await fetch(config.url, {
          method: "POST",
          headers: {
            ...config.headers,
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
        expect((await cli("--revoke", "--token-file", file)).code).toBe(0);
        expect(await wiring.sessions.authenticate(token)).toBeUndefined();

        // Existing files (including symlinks) survive, and a failed handoff leaves no hold.
        const link = `${path}.link`;
        await symlink(path, link);
        for (const dest of [path, link]) {
          expect((await cli("--run", f.runId, "--write", dest)).code).toBe(1);
          expect((await readFile(path, "utf8")) === data).toBe(true);
          expect(await wiring.heldFor(f.runId)).toBeUndefined();
        }

        const script = await cli("--run", f.runId, "--token-only");
        expect(script.code).toBe(0);
        expect(/^[A-Za-z0-9_-]{43}\n$/.test(script.stdout)).toBe(true);
        expect(script.stderr).toBe("");
        const raw = script.stdout.trim();
        const invalid = await cli("--revoke", "test-token-on-argv".padEnd(43, "x"));
        expect(invalid.code).toBe(2);
        expect((invalid.stdout + invalid.stderr).includes("test-token-on-argv")).toBe(false);
        expect(await wiring.sessions.authenticate(raw)).toBeDefined();
        if (throughOwner) {
          await writeFile(join(dir, "token"), script.stdout, { mode: 0o600 });
          expect((await cli("--revoke", "--token-file", "token")).code).toBe(0);
        } else {
          const bin = fileURLToPath(new URL("../../cli/src/bin.ts", import.meta.url));
          const child = spawn(process.execPath, [bin, ...args, "--revoke"], { cwd: dir });
          const output: Buffer[] = [];
          child.stdout.on("data", (chunk) => output.push(chunk));
          child.stderr.on("data", (chunk) => output.push(chunk));
          const done = new Promise<number | null>((resolve, reject) => {
            child.once("error", reject);
            child.once("close", resolve);
          });
          child.stdin.end(script.stdout);
          expect(await done).toBe(0);
          expect(Buffer.concat(output).toString().includes(raw)).toBe(false);
        }
        expect(await wiring.sessions.authenticate(raw)).toBeUndefined();
        const refused = await cli("--run", "r_unknown", "--write", "missing.json");
        expect(refused.code).toBe(1);
        expect(refused.stdout).toBe("");
        expect(refused.stderr).toContain("run");
        await expect(stat(join(dir, "missing.json"))).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        await server.close();
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);
