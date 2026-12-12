import { execFileSync } from "node:child_process";
// Synthetic MCP client and coordinator, following MCP Streamable HTTP and ADR-0006/0014.
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { join } from "node:path";
import { memorySource, type RunningServer, startServer } from "@agentrail/server";
import { serveNode } from "@agentrail/server/serve-node";
import { openSqlite } from "@agentrail/store";
import { deviceFingerprint } from "@agentrail/sync";
import type { GitProxy } from "@agentrail/workflow";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, it } from "vitest";
import { z } from "zod";
import { startFakeGitProxy } from "../../agent-stage/test/fake-git-proxy.ts";
import { forgeRepository, git as runGit } from "../../agent-stage/test/support.ts";
import { runAsync } from "../../cli/src/main.ts";
import {
  factoryMcpGitAccess,
  listenRemoteFactoryMcp,
  openFactoryTailnetAdapter,
  wireFactoryMcp,
} from "../../cli/src/up-factory-mcp.ts";
import { lapsingProxy } from "../../cli/test/serve-workers/git-rpc.ts";
import { harness as contextHarness } from "../../context/test/helpers.ts";
import { sqliteOpen } from "../../core/test/stores.ts";
import {
  fakeDataPlane,
  fakeGitProxy,
  fakeModelTokens,
} from "../../workflow/test/dispatch-fakes.ts";
import { START, setup } from "../../workflow/test/fixture.ts";
import {
  type FactoryMcpOptions,
  factoryMcpHandler,
  factorySessions,
  remoteFactoryAdapter,
  sessionResponseFor,
  TOOLS,
} from "../src/index.ts";

const origin = "http://127.0.0.1:7358";
const url = new URL("/mcp", origin);
async function client(token: string, handle: URL | ((r: Request) => Promise<Response>)) {
  const c = new Client({ name: "factory-test", version: "1" });
  await c.connect(
    new StreamableHTTPClientTransport(handle instanceof URL ? handle : url, {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
      ...(typeof handle === "function" && {
        fetch: (input, init) => handle(new Request(String(input), init)),
      }),
    }),
  );
  return {
    version: c.getServerVersion()?.version,
    list: async () => (await c.listTools()).tools.map((t) => t.name),
    async call(name: string, args: Record<string, unknown> = {}) {
      const r = await c.callTool({ name, arguments: args });
      const block = (r.content as { text: string }[])[0];
      if (!block) throw new Error("missing reply");
      const result = JSON.parse(block.text);
      expect(result.notice).toContain("untrusted");
      return result.data;
    },
    close: () => c.close(),
  };
}
/** A fanout of two branches that share a blackboard (P2-37). */
const blackboardFlow = {
  file: ".factory/workflows/fanout.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "WorkflowTemplate",
    metadata: { name: "acme.fanout", version: 1 },
    spec: {
      artifacts: { change: { type: "git/change" } },
      stages: [
        {
          id: "generate",
          kind: "fanout",
          width: 2,
          share: "blackboard",
          stage: {
            kind: "agent",
            agent: "implementer",
            permissions: "workspace_write",
            outputs: ["change"],
          },
          select: { strategy: "best_by", by: "-diff.lines" },
        },
      ],
    },
  },
};

async function fixture(workflow?: string, liveGit?: { proxy: GitProxy; baseSha: string }) {
  const clock = { now: liveGit ? Date.now() : START };
  const git = fakeGitProxy(clock);
  const plane = fakeDataPlane(clock);
  const t = await setup({
    clock,
    docs: [
      blackboardFlow,
      {
        file: ".factory/profiles/brief.yaml",
        data: {
          apiVersion: "factory/v1beta1",
          kind: "TaskProfile",
          metadata: { name: "brief" },
          spec: { match: "true", context: { budget_tokens: 512 } },
        },
      },
    ],
    gates: ["failed"],
    scheduler: {
      localWorker: false,
      ...(liveGit && {
        resolveRepo: async () => ({
          ok: true as const,
          value: {
            cloneUrl: "https://forge.example/acme/app.git",
            baseRef: "main",
            baseSha: liveGit.baseSha,
          },
        }),
      }),
      access: {
        credentials: () => ["test-token-registered-opaque"],
        dataPlane: plane.plane,
        model: fakeModelTokens(clock).model,
        git: factoryMcpGitAccess(liveGit?.proxy ?? git.proxy, async () => ({
          ok: true,
          value: { token: "test-token-forge", expiresAt: clock.now + 3600000 },
        })),
      },
    },
  });
  // A second ready run first in the dispatcher's candidates: only the session's run is claimed.
  const other = await t.submit({
    dedupeKey: "acme/app#99",
    workflow: "dev.issue-to-pr",
    requester: { kind: "user", id: "teammate" },
  });
  const runId = await t.submit(workflow ? { workflow } : {});
  await t.drain();
  const dispatcher = t.scheduler.workers;
  const ctx = contextHarness();
  const wire = (origin: string) =>
    wireFactoryMcp({
      origin,
      context: ctx.service,
      engine: t.engine,
      dispatcher,
      claimRun: dispatcher.claimRun,
    });
  const wiring = wire(origin);
  const grant = { runId, scopes: TOOLS, expiresAt: clock.now + 86400000 };
  const token = await wiring.sessions.issue(grant);
  return { t, ctx, clock, runId, other, grant, token, wire, plane, git, ...wiring };
}

function configured(f: Awaited<ReturnType<typeof fixture>>, options: Partial<FactoryMcpOptions>) {
  return factoryMcpHandler({
    origin,
    engine: f.t.engine,
    dispatcher: f.t.scheduler.workers,
    sessions: f.sessions,
    context: f.ctx.service,
    ...options,
  });
}

it("advertises its package version and accepts a coordinator version override", async () => {
  const f = await fixture();
  for (const [handle, version] of [
    [f.handle, "0.2.0"],
    [configured(f, { version: "test-release" }), "test-release"],
  ] as const) {
    const c = await client(f.token, handle);
    expect(c.version).toBe(version);
    await c.close();
  }
});

it("authenticates a configured HTTPS destination and checks Origin against that destination", async () => {
  const f = await fixture();
  const remote = "https://coordinator.example.test";
  const other = "https://other.example.test";
  const peer = { transport: "https", key: "test-peer" } as const;
  const remoteToken = await f.sessions.issue({ ...f.grant, peer });
  let proven: typeof peer | undefined;
  const handle = configured(f, { allowedOrigins: [remote], verifiedPeer: () => proven });
  const request = (dest: string, from?: string, token?: string) =>
    new Request(`${dest}/mcp`, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        ...(token && { authorization: `Bearer ${token}` }),
        ...(from && { origin: from }),
      },
    });
  expect((await f.handle(request(remote, remote, f.token))).status).toBe(403);
  expect((await handle(request(remote, remote, f.token))).status).toBe(403);
  expect((await handle(request(remote, remote, remoteToken))).status).toBe(403);
  proven = peer;
  expect((await handle(request(remote, remote, remoteToken))).status).toBe(200);
  expect((await handle(request(remote, undefined, remoteToken))).status).toBe(200);
  for (const [dest, from] of [
    [remote, other],
    [remote, origin],
    [origin, remote],
    [other, other],
  ] as const)
    expect((await handle(request(dest, from, f.token))).status).toBe(403);
  expect((await handle(request(remote, remote))).status).toBe(401);
  expect((await handle(request(remote, remote, "test-token-unknown".padEnd(43, "x")))).status).toBe(
    401,
  );
  f.clock.now = f.grant.expiresAt;
  expect((await handle(request(remote, remote, f.token))).status).toBe(401);
});

it.each(["ask", "propose_action"] as const)(
  "requires context.record to record %s under a live lease",
  async (name) => {
    const f = await fixture();
    const calls: string[] = [];
    const handle = configured(f, {
      onAsk: async () => {
        calls.push("ask");
        return { ok: true, questionId: "q1" };
      },
      onProposeAction: async () => {
        calls.push("propose_action");
        return { ok: true, proposalId: "p1" };
      },
    });
    const session = await client(
      await f.sessions.issue({ ...f.grant, scopes: ["work.claim", name] }),
      handle,
    );
    try {
      const { claim } = await session.call("work.claim", { key: "lease" });
      const args =
        name === "ask"
          ? { question: "Which branch?" }
          : { action: "github.comment", summary: "Post result" };
      expect(await session.call(name, { ...args, leaseId: claim.leaseId, key: "record" })).toEqual({
        ok: false,
        error: "scope_required",
        scope: "context.record",
      });
      expect(calls).toEqual([]);
    } finally {
      await session.close();
    }
  },
);

it("records bounded questions and action proposals only under the caller's live lease", async () => {
  const f = await fixture();
  const records: unknown[] = [];
  const handle = configured(f, {
    onAsk: async (args, session) => {
      records.push([args, session.runId]);
      return { ok: true, questionId: "q1" };
    },
    onProposeAction: async (args, session) => {
      records.push([args, session.runId]);
      return { ok: true, proposalId: "p1" };
    },
  });
  const c = await client(f.token, handle);
  const rival = await client(await f.sessions.issue(f.grant), handle);
  const unwired = await client(f.token, f.handle);
  const claim = (await c.call("work.claim", { key: "lease" })).claim;
  const base = { leaseId: claim.leaseId, key: "record" };
  const ask = {
    ...base,
    question: "Which branch?",
    options: ["stable", "main"],
    context: "Release",
  };
  const propose = {
    ...base,
    action: "github.comment",
    summary: "Post result",
    params: { body: "Verified" },
  };
  try {
    for (const [name, args, receipt, error] of [
      ["ask", ask, { ok: true, questionId: "q1" }, "ask_unavailable"],
      ["propose_action", propose, { ok: true, proposalId: "p1" }, "propose_action_unavailable"],
    ] as const) {
      expect(await rival.call(name, args)).toEqual({ ok: false, error: "unknown_claim" });
      expect(await unwired.call(name, args)).toEqual({ ok: false, error });
      expect(await c.call(name, args)).toEqual(receipt);
    }
    await expect(c.call("ask", { ...ask, options: ["x".repeat(4097)] })).rejects.toThrow();
    await expect(c.call("propose_action", { ...propose, action: "post this!" })).rejects.toThrow();
    await expect(
      c.call("propose_action", { ...propose, params: { body: "x".repeat(65537) } }),
    ).rejects.toThrow();
    f.clock.now = claim.expiresAt;
    expect(await c.call("ask", ask)).toEqual({ ok: false, error: "unknown_claim" });
    expect(await c.call("propose_action", propose)).toEqual({ ok: false, error: "unknown_claim" });
    expect(records).toEqual([
      [ask, f.runId],
      [propose, f.runId],
    ]);
  } finally {
    await Promise.all([c.close(), rival.close(), unwired.close()]);
  }
});

it("returns approved text skills and routes every MCP request to a new stage", async () => {
  const f = await fixture();
  const searches: unknown[] = [];
  const c = await client(
    f.token,
    configured(f, {
      onRequestResources: async (args, session) => {
        searches.push([args, session.runId]);
        return {
          ok: true,
          skills: [
            { name: "review", text: "Read the patch." },
            { name: "follow-up", text: "Check the tests." },
          ],
        };
      },
    }),
  );
  try {
    expect(await c.call("resources.request", { kind: "skill", query: "review", max: 1 })).toEqual({
      ok: true,
      skills: [{ name: "review", text: "Read the patch." }],
    });
    expect(await c.call("resources.request", { kind: "mcp", query: "search" })).toEqual({
      ok: false,
      error: "requires_new_stage",
      message:
        "Adding a new MCP server requires a harness restart in a new stage with policy approval.",
    });
    await expect(
      c.call("resources.request", { kind: "skill", query: "review", max: 0 }),
    ).rejects.toThrow();
    expect(searches).toEqual([[{ kind: "skill", query: "review", max: 1 }, f.runId]]);
  } finally {
    await c.close();
  }
});

it("discovers and invokes registered tools only with the wrapper and target scopes", async () => {
  const f = await fixture();
  const calls: unknown[] = [];
  const definition = {
    name: "lookup",
    description: "Read a record",
    inputSchema: z.strictObject({ id: z.string() }),
  };
  const description = {
    name: "lookup",
    description: "Read a record",
    inputSchema: expect.objectContaining({
      type: "object",
      required: ["id"],
      properties: { id: { type: "string" } },
    }),
  };
  const handle = configured(f, {
    extraTools: [
      {
        ...definition,
        scope: "context.get",
        call: async (args, s) => {
          calls.push([args, s.runId]);
          return "found";
        },
      },
    ],
  });
  const parent = await client(f.token, handle);
  const childToken = await f.sessions.child(f.token, {
    ...f.grant,
    expiresAt: f.grant.expiresAt - 1,
    scopes: ["tools.describe", "tools.call"],
  });
  const child = await client(childToken, handle);
  const narrow = await client(
    await f.sessions.child(f.token, {
      ...f.grant,
      expiresAt: f.grant.expiresAt - 1,
      scopes: ["context.get"],
    }),
    handle,
  );
  try {
    expect(await parent.list()).not.toContain("lookup");
    expect(await parent.call("tools.describe")).toEqual({ tools: [description] });
    expect(await parent.call("tools.describe", { name: "lookup" })).toEqual({
      tools: [description],
    });
    expect(await child.call("tools.describe")).toEqual({ tools: [] });
    expect(await child.call("tools.describe", { name: "lookup" })).toEqual({ tools: [] });
    const args = { name: "lookup", arguments: { id: "one" } };
    expect(await parent.call("tools.call", args)).toBe("found");
    expect(await parent.call("tools.call", { ...args, arguments: { id: 2 } })).toMatchObject({
      ok: false,
    });
    expect(await child.call("tools.call", args)).toEqual({ ok: false, error: "tool_unavailable" });
    for (const name of [
      "tools.describe",
      "tools.call",
      "ask",
      "resources.request",
      "propose_action",
    ])
      await expect(narrow.call(name)).rejects.toThrow("Tool unavailable");
    expect(calls).toEqual([[{ id: "one" }, f.runId]]);
  } finally {
    await Promise.all([parent.close(), child.close(), narrow.close()]);
  }
});

it("stores hashed bearers, survives restart and enforces every child boundary", async () => {
  const f = await fixture();
  const sessions = factorySessions(f.t.store, () => f.clock.now);
  const child = {
    ...f.grant,
    expiresAt: f.grant.expiresAt - 1000,
    scopes: ["context.get"] as const,
  };
  const token = await sessions.child(f.token, child);
  expect(await sessions.authenticate(token)).toMatchObject(child);
  for (const bearer of [f.token, token]) {
    const key = createHash("sha256").update(bearer).digest("hex");
    const row = await f.t.store.transaction((tx) => tx.get("authority", "factory-mcp:sessions"));
    expect(JSON.parse(row ?? "{}")[key]).toMatchObject({ runId: f.runId });
    expect(row?.includes(bearer)).toBe(false);
    expect(await f.t.store.transaction((tx) => tx.get("authority", bearer))).toBeUndefined();
  }
  for (const extra of [
    { runId: "r_other" },
    { scopes: TOOLS },
    { expiresAt: f.grant.expiresAt },
    { expiresAt: f.grant.expiresAt + 1000 },
  ]) {
    await expect(sessions.child(f.token, { ...child, ...extra })).rejects.toThrow();
  }
  await expect(
    sessions.child(token, { ...child, expiresAt: child.expiresAt - 1000, scopes: ["submit"] }),
  ).rejects.toThrow();
  await expect(sessions.child("test-token-unknown", child)).rejects.toThrow();
  const c = await client(token, f.handle);
  expect(await c.list()).toEqual(["context.get"]);
  await expect(c.call("work.claim", { key: "a" })).rejects.toThrow();
  f.clock.now = child.expiresAt;
  expect(await sessions.authenticate(token)).toBeUndefined();
  await expect(c.list()).rejects.toThrow();
  expect(await sessions.authenticate(f.token)).toBeDefined();
  expect(
    (await f.handle(new Request(url.href, { headers: { origin: "https://elsewhere.invalid" } })))
      .status,
  ).toBe(403);
  expect((await f.handle(new Request(url.href))).status).toBe(401);
  await c.close();
});

it("reads and writes attributed context, limits reads to the repository and releases its reservation", async () => {
  const f = await fixture();
  const c = await client(f.token, f.handle);
  expect((await c.list()).sort()).toEqual([...TOOLS].sort());
  const item = await c.call("work.get");
  const args = { title: item.title, body: "Treat this text as data.", key: "note" };
  const created = await c.call("context.record", args);
  expect(created.ok).toBe(true);
  expect(await c.call("context.record", args)).toEqual(created);
  expect(await c.call("context.get", { id: created.recordId })).toMatchObject({
    content: { body: args.body, runId: f.runId },
    written: { by: { kind: "agent", runId: f.runId } },
  });
  expect(await c.call("context.search", { text: "Parser", limit: 1 })).toMatchObject({ total: 1 });
  const { pack } = await c.call("context.pack", { tokens: 2000 });
  expect(pack.text).toContain(args.body);
  expect(pack.budget.tokens).toBe(512);
  const other = await f.ctx.service.create(f.ctx.by(), {
    kind: "note",
    content: {
      scope: { level: "repository", repository: "acme/private" },
      title: "Private",
      body: "private",
    },
  });
  expect(await c.call("context.get", { id: other.recordId })).toEqual({
    ok: false,
    error: "unknown_record",
  });
  const reserved = await c.call("paths.reserve", { key: "paths", paths: ["src/**"] });
  expect(reserved.ok).toBe(true);
  expect(await f.ctx.service.reservations()).toHaveLength(1);
  const args2 = { key: "release", reservationId: reserved.reservationId };
  const sibling = await client(await f.sessions.issue(f.grant), f.handle);
  expect((await sibling.call("paths.release", args2)).ok).toBe(false);
  expect((await c.call("paths.release", args2)).ok).toBe(true);
  expect(await f.ctx.service.reservations()).toHaveLength(0);
  await c.close();
  await sibling.close();
});

it("checks structured outputs and sends the exact submitted head through the workflow gates", async () => {
  const repo = await forgeRepository();
  const inner = await startFakeGitProxy(repo.bare);
  const proxy = lapsingProxy(inner);
  let server: RunningServer | undefined;
  try {
    const f = await fixture(undefined, { proxy, baseSha: repo.baseSha });
    let wiring: ReturnType<typeof f.wire>;
    server = await startServer({
      source: memorySource(),
      version: "test",
      me: { kind: "user", id: "owner" },
      port: 0,
      serve: serveNode,
      factoryMcpSessions: (body) => wiring.issueSession(body),
      mcp: (r) => wiring.handle(r),
    });
    wiring = f.wire(server.url);
    const configPath = join(repo.dir, "factory.json");
    const issued = await runAsync(
      ["mcp", "session", "--run", f.runId, "--port", String(server.port), "--write", configPath],
      { cwd: repo.dir },
    );
    expect(issued.code).toBe(0);
    const { url, headers } = JSON.parse(await readFile(configPath, "utf8")).mcpServers.factory;
    const c = await client(headers.Authorization.slice("Bearer ".length), new URL(url));
    const first = await c.call("work.claim", { key: "triage" });
    expect(first).toMatchObject({ ok: true, claim: { stage: { id: "triage" } } });
    expect(await c.call("work.claim", { key: "triage" })).toEqual(first);
    const leaseId = first.claim.leaseId;
    // The session's run, never the other ready run ahead of it.
    expect((await f.t.scheduler.workers.lease(leaseId))?.runId).toBe(f.runId);
    expect((await f.t.view(f.other)).current).toMatchObject({ kind: "agent", phase: "ready" });
    // A run's own lease has no blackboard.
    expect(await c.call("blackboard.read", { leaseId })).toMatchObject({
      ok: false,
      error: "not_allowed",
    });
    const rival = await client(await f.sessions.issue(f.grant), f.handle);
    expect(await rival.call("work.claim", { key: "triage" })).toEqual({ ok: true, claim: null });
    expect((await rival.call("progress", { leaseId, key: "p" })).ok).toBe(false);
    expect(
      (await c.call("progress", { leaseId, key: "p", message: "Reviewing the work item." })).ok,
    ).toBe(true);
    const triage = (content: string) => ({
      leaseId,
      outputs: [{ name: "triage", mediaType: "application/json", content }],
    });
    expect(await c.call("submit", triage("{}"))).toEqual({ ok: false, error: "invalid_artifact" });
    const report = triage(
      JSON.stringify({ class: "bugfix", risk: "low", summary: "Handle empty input" }),
    );
    expect((await rival.call("submit", report)).ok).toBe(false);
    await expect(c.call("submit", { ...report, gatesPassed: true })).rejects.toThrow();
    const raced = await Promise.all([c.call("submit", report), c.call("submit", report)]);
    expect(raced.every((r) => r.ok)).toBe(true);
    expect(raced.map((r) => r.duplicate).sort()).toEqual([false, true]);
    expect(await c.call("submit", report)).toMatchObject({ ok: true, duplicate: true });
    await f.t.drain();
    const { claim } = await c.call("work.claim", { key: "implement" });
    expect(claim.stage.id).toBe("implement");
    expect(inner.opened.every((request) => request.reach === "loopback")).toBe(true);
    expect(f.plane.grant(`dp:${claim.leaseId}`)).toBeUndefined();
    expect(JSON.stringify(claim).includes("test-token-model")).toBe(false);
    expect(typeof claim.remoteUrl).toBe("string");
    expect(new URL(claim.remoteUrl).hostname).toBe("127.0.0.1");
    const work = join(repo.dir, "work");
    await writeFile(join(work, "src", "math.js"), "export const add = (a, b) => a + b;\n");
    await runGit(work, ["add", "src/math.js"]);
    await runGit(work, [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "-m",
      "Implement change",
    ]);
    const headSha = await runGit(work, ["rev-parse", "HEAD"]);
    await runGit(work, ["push", "-q", claim.remoteUrl, `HEAD:${claim.pushRef}`]).catch(() => {
      throw new Error("push through the lease remote failed");
    });
    expect(await repo.refSha(claim.pushRef)).toBe(headSha);
    const change = (headSha: string) => ({
      leaseId: claim.leaseId,
      outputs: [{ name: "change", headSha }],
    });
    expect((await c.call("submit", change("c".repeat(40)))).ok).toBe(false);
    expect((await c.call("submit", change(headSha))).ok).toBe(true);
    await f.t.drain();
    expect(f.t.gates.requests.map((r) => r.change.git.headSha)).toEqual([headSha]);
    expect((await f.t.view(f.runId)).artifacts.change?.git?.commit).toBe(headSha);
    const gated = (await f.t.events(f.runId)).find((e) => e.type === "gate.pass_completed");
    expect(gated?.payload).toMatchObject({
      artifactHash: (await f.t.view(f.runId)).artifacts.change?.hash,
      outcome: "failed",
    });
    expect((await f.t.view(f.runId)).current).toMatchObject({
      kind: "agent",
      stage: { id: "implement", attempt: 2 },
    });
    await c.close();
    await rival.close();
  } finally {
    await server?.close();
    proxy.stop();
    await inner.stop();
    await repo.dispose();
  }
}, 30_000);

it("refuses an expired or reclaimed claim and leaves other runs alone", async () => {
  const f = await fixture();
  const other = await client(await f.sessions.issue({ ...f.grant, runId: "r_unknown" }), f.handle);
  expect(await other.call("work.claim", { key: "claim" })).toEqual({ ok: true, claim: null });
  const c = await client(f.token, f.handle);
  const { claim } = await c.call("work.claim", { key: "claim" });
  f.clock.now = claim.expiresAt + 1;
  expect((await c.call("progress", { leaseId: claim.leaseId, key: "p" })).ok).toBe(false);
  await f.t.scheduler.workers.sweep();
  const rival = await client(await f.sessions.issue(f.grant), f.handle);
  const next = await rival.call("work.claim", { key: "claim" });
  expect(next.claim.leaseId).not.toBe(claim.leaseId);
  expect(
    (
      await c.call("submit", {
        leaseId: claim.leaseId,
        outputs: [
          {
            name: "triage",
            mediaType: "application/json",
            content: '{"class":"docs","risk":"low","summary":"old"}',
          },
        ],
      })
    ).ok,
  ).toBe(false);
  await Promise.all([c.close(), other.close(), rival.close()]);
});

it("lets each branch's session read the blackboard and append under its own lease, once per note", async () => {
  const f = await fixture("acme.fanout");
  const one = await client(f.token, f.handle);
  const two = await client(await f.sessions.issue(f.grant), f.handle);
  const a = (await one.call("work.claim", { key: "a" })).claim;
  const b = (await two.call("work.claim", { key: "b" })).claim;
  expect([a.stage, b.stage]).toEqual([
    { id: "generate", attempt: 1, branch: "b1" },
    { id: "generate", attempt: 1, branch: "b2" },
  ]);
  expect(a.inputs.map((i: { name: string }) => i.name)).toContain("fanout_blackboard");
  expect(await two.call("blackboard.read", { leaseId: b.leaseId })).toEqual({
    ok: true,
    notes: [],
  });
  const text = "Memoizing breaks on multi-byte quotes; don't retry.";
  const first = await one.call("blackboard.append", { leaseId: a.leaseId, text });
  expect(first).toMatchObject({ ok: true, noteId: "n_01" });
  // A retried note lands once, with its first answer.
  expect(await one.call("blackboard.append", { leaseId: a.leaseId, text })).toEqual(first);
  const read = await two.call("blackboard.read", { leaseId: b.leaseId });
  expect(read).toEqual({
    ok: true,
    notes: [expect.objectContaining({ noteId: "n_01", branch: "b1", text })],
    digest: first.digest,
  });
  // Each session acts only under its own lease.
  for (const [tool, args] of [
    ["blackboard.read", { leaseId: a.leaseId }],
    ["blackboard.append", { leaseId: a.leaseId, text: "mine now", previousDigest: first.digest }],
  ] as const)
    expect(await two.call(tool, args)).toEqual({ ok: false, error: "unknown_claim" });
  // Even opt-in peer grants cannot route an independent run into a fanout branch.
  expect(await one.call("peer.inbox", { leaseId: a.leaseId })).toMatchObject({
    error: "unknown_claim",
  });
  const second = await two.call("blackboard.append", {
    leaseId: b.leaseId,
    text: "Profile: 61% of time in quote scanning.",
    previousDigest: first.digest,
  });
  expect(second).toMatchObject({ ok: true, noteId: "n_02" });
  // A note over a revision older than the board's is refused, with the reason.
  const stale = await one.call("blackboard.append", {
    leaseId: a.leaseId,
    text: "Trying a table-driven scanner.",
    previousDigest: first.digest,
  });
  expect(stale).toMatchObject({ ok: false, error: "invalid_report" });
  expect(stale.message).toContain("read it again");
  await expect(one.call("blackboard.append", { leaseId: a.leaseId, text: "" })).rejects.toThrow();
  await expect(
    one.call("blackboard.append", { leaseId: a.leaseId, text, previousDigest: "latest" }),
  ).rejects.toThrow();
  const notes = (await f.t.events(f.runId)).filter((e) => e.type === "blackboard.note_appended");
  expect(notes.map((e) => (e.payload as { branch: string }).branch)).toEqual(["b1", "b2"]);
  expect((notes[0]?.payload as { text: string } | undefined)?.text).toBe(text);
  // A session scoped without the blackboard doesn't see it.
  const narrow = await client(
    await f.sessions.child(f.token, {
      ...f.grant,
      expiresAt: f.grant.expiresAt - 1000,
      scopes: ["work.get", "work.claim"],
    }),
    f.handle,
  );
  expect(await narrow.list()).toEqual(["work.get", "work.claim"]);
  await Promise.all([one.close(), two.close(), narrow.close()]);
});

it("scrubs blackboard notes before storage and sibling reads and deduplicates after restart", async () => {
  // factory-net uses a loopback port, the dispatcher-assigned id and a 32-byte base64url secret.
  const git = fakeGitProxy({ now: Date.now() });
  const f = await fixture("acme.fanout", {
    baseSha: "1".repeat(40),
    proxy: {
      ...git.proxy,
      async open(request) {
        const opened = await git.proxy.open(request);
        if (!opened.ok) return opened;
        return {
          ok: true,
          value: {
            ...opened.value,
            remoteUrl: `http://127.0.0.1:7070/${opened.value.id}/${"a".repeat(43)}`,
          },
        };
      },
    },
  });
  const one = await client(f.token, f.handle);
  const two = await client(await f.sessions.issue(f.grant), f.handle);
  try {
    const a = (await one.call("work.claim", { key: "one" })).claim;
    const b = (await two.call("work.claim", { key: "two" })).claim;
    expect((await two.call("progress", { leaseId: b.leaseId, key: "renew" })).ok).toBe(true);
    const values = [
      f.token,
      a.remoteUrl,
      b.remoteUrl,
      "test-token-model-2",
      "test-token-registered-opaque",
      `ghp_${"b".repeat(36)}`,
    ];
    const text = `check ${values.join(" ")}`;
    const clean = `check ${values.map(() => "[redacted]").join(" ")}`;
    const args = { leaseId: a.leaseId, text };
    const receipt = await one.call("blackboard.append", args);
    expect(receipt.ok).toBe(true);
    const read = await two.call("blackboard.read", { leaseId: b.leaseId });
    expect(read.notes[0].text === clean).toBe(true);
    const restarted = await setup({
      store: f.t.store,
      blobs: f.t.blobs,
      factory: f.t.factory,
      clock: f.clock,
      scheduler: { localWorker: false },
    });
    const wire = wireFactoryMcp({
      engine: restarted.engine,
      dispatcher: restarted.scheduler.workers,
      context: f.ctx.service,
      origin,
    });
    const again = await client(f.token, wire.handle);
    try {
      expect(await again.call("blackboard.append", args)).toEqual(receipt);
      const relayedUrl = b.remoteUrl.replace("127.0.0.1:7070/", "[::1]:6060/git/");
      const ordinaryUrl = `http://127.0.0.1:7070/docs/${"x".repeat(43)}`;
      const dockerHosts = ["host.docker.internal", "10.0.0.1", "172.17.0.1", "192.168.1.1"];
      const dockerUrls = dockerHosts.map((host, i) => {
        const token = String(i).repeat(43);
        return `http://${host}:7070/gs:fixture/${token} ${token}`;
      });
      const unmatched = [
        ordinaryUrl,
        `http://localhost:7070/gs:fixture/${"y".repeat(44)}`,
        `http://172.32.0.1:7070/gs:fixture/${"z".repeat(43)}`,
      ].join(" ");
      const next = await again.call("blackboard.append", {
        leaseId: a.leaseId,
        previousDigest: receipt.digest,
        text: [b.remoteUrl, relayedUrl, ...dockerUrls, unmatched].join(" "),
      });
      expect(next.ok).toBe(true);
      const board = await again.call("blackboard.read", { leaseId: a.leaseId });
      const expected = [
        "[redacted]",
        "[redacted]",
        ...dockerHosts.map(() => "[redacted] [redacted]"),
        unmatched,
      ].join(" ");
      expect(board.notes[1].text === expected).toBe(true);
      const events = (await f.t.events(f.runId)).filter(
        (e) => e.type === "blackboard.note_appended",
      );
      expect(events[1]?.payload.text === expected).toBe(true);
    } finally {
      await again.close();
    }
    const events = (await f.t.events(f.runId)).filter((e) => e.type === "blackboard.note_appended");
    expect(events).toHaveLength(2);
    expect((events[0]?.payload as { text: string } | undefined)?.text === clean).toBe(true);
    expect(values.some((value) => JSON.stringify(events).includes(value))).toBe(false);
  } finally {
    await Promise.all([one.close(), two.close()]);
  }
});

it("pages blackboard notes using the returned cursor and checks the page arguments", async () => {
  const f = await fixture("acme.fanout");
  const c = await client(f.token, f.handle);
  try {
    const { claim } = await c.call("work.claim", { key: "page" });
    const leaseId = claim.leaseId;
    const first = await c.call("blackboard.append", { leaseId, text: "First" });
    const second = await c.call("blackboard.append", {
      leaseId,
      text: "Second",
      previousDigest: first.digest,
    });
    const page = await c.call("blackboard.read", { leaseId, limit: 1 });
    expect(page).toEqual({
      ok: true,
      notes: [expect.objectContaining({ noteId: first.noteId })],
      digest: second.digest,
      next: expect.any(String),
    });
    expect(await c.call("blackboard.read", { leaseId, after: page.next, limit: 200 })).toEqual({
      ok: true,
      notes: [expect.objectContaining({ noteId: second.noteId })],
      digest: second.digest,
    });
    expect(
      await c.call("blackboard.read", { leaseId, after: `sha256:${"0".repeat(64)}` }),
    ).toMatchObject({
      ok: false,
      error: "invalid_report",
    });
    for (const args of [
      { limit: 0 },
      { limit: 201 },
      { limit: 1.5 },
      { limit: "1" },
      { after: 1 },
      { after: "" },
      { after: "x".repeat(129) },
    ])
      await expect(c.call("blackboard.read", { leaseId, ...args })).rejects.toThrow(
        "Invalid tool arguments",
      );
  } finally {
    await c.close();
  }
});

it("requires context.record for a progress message and lets a child renew only its own claim", async () => {
  const f = await fixture();
  const parent = await client(f.token, f.handle);
  const child = await client(
    await f.sessions.child(f.token, {
      ...f.grant,
      scopes: ["work.claim", "progress"],
      expiresAt: f.grant.expiresAt - 1,
    }),
    f.handle,
  );
  try {
    const lease = (await parent.call("work.claim", { key: "parent" })).claim;
    expect(await child.call("progress", { leaseId: lease.leaseId, key: "child" })).toEqual({
      ok: false,
      error: "unknown_claim",
    });
    const own = await client(
      await f.sessions.issue({ ...f.grant, runId: f.other, scopes: ["work.claim", "progress"] }),
      f.handle,
    );
    try {
      const { claim } = await own.call("work.claim", { key: "work" });
      const progress = { leaseId: claim.leaseId, key: "note" };
      expect((await own.call("progress", progress)).ok).toBe(true);
      expect((await own.call("progress", { ...progress, message: "private-progress" })).ok).toBe(
        false,
      );
      expect(
        await f.ctx.service.search({ repository: "acme/app", text: "private-progress" }),
      ).toMatchObject({ total: 0 });
    } finally {
      await own.close();
    }
  } finally {
    await Promise.all([child.close(), parent.close()]);
  }
});

it("prunes expired sessions and revokes grants across restarts", async () => {
  const f = await fixture();
  const short = { ...f.grant, expiresAt: f.clock.now + 1000 };
  const expired = await f.sessions.issue(short);
  const live = await f.sessions.issue(f.grant);
  const restarted = factorySessions(f.t.store, () => f.clock.now);
  f.clock.now = short.expiresAt;
  expect(await restarted.prune()).toBe(1);
  expect(await restarted.prune()).toBe(0);
  expect(await restarted.authenticate(expired)).toBeUndefined();
  const child = await restarted.child(f.token, {
    ...f.grant,
    scopes: ["work.get"],
    expiresAt: f.grant.expiresAt - 1,
  });
  expect(await restarted.revoke(f.token)).toBe(true);
  expect(await restarted.authenticate(child)).toBeUndefined();
  expect(await f.sessions.authenticate(f.token)).toBeUndefined();
  expect(await restarted.revoke(f.token)).toBe(false);
  expect(await f.sessions.authenticate(live)).toBeDefined();
});

it("bounds declared and streamed MCP bodies at 33 MiB while accepting larger valid tool calls", async () => {
  const f = await fixture();
  const headers = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    authorization: `Bearer ${f.token}`,
  };
  const rpc = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const post = (body: string | ReadableStream<Uint8Array>, extra?: Record<string, string>) =>
    f.handle(
      new Request(url.href, {
        method: "POST",
        headers: { ...headers, ...extra },
        body,
        duplex: "half",
      } as RequestInit),
    );
  expect((await post(" ".repeat(4 * 1024 * 1024) + rpc)).status).toBe(200);
  const max = 33 * 1024 * 1024;
  expect((await post(rpc, { "content-length": String(max + 1) })).status).toBe(413);
  const chunk = new Uint8Array(1024 * 1024);
  let remaining = 36;
  const oversized = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (remaining-- > 0) controller.enqueue(chunk);
      else controller.close();
    },
  });
  expect((await post(oversized)).status).toBe(413);
});

it("migrates existing digest rows, prunes on issue, and keeps revocation across a reopen", async () => {
  const dir = await mkdtemp("/tmp/sf-f49-sessions-");
  const path = join(dir, "sessions.sqlite");
  let store = await openSqlite(sqliteOpen, path);
  try {
    let now = START;
    const legacyToken = "test-token-legacy".padEnd(43, "x");
    const key = `factory-mcp:session:${createHash("sha256").update(legacyToken).digest("hex")}`;
    const original = {
      runId: "r_legacy",
      expiresAt: now + 3600_000,
      scopes: ["progress"] as const,
      worker: "mcp-legacy",
    };
    await store.transaction((tx) => tx.put("authority", key, JSON.stringify(original)));
    const sessions = factorySessions(store, () => now);
    const expired = await sessions.issue({ ...original, expiresAt: now + 1 });
    now++;
    const live = await sessions.issue(original);
    expect(await sessions.prune()).toBe(0);
    expect(await sessions.authenticate(expired)).toBeUndefined();
    expect(await sessions.authenticate(legacyToken)).toEqual(original);
    expect(await sessions.revoke(legacyToken)).toBe(true);
    await store.close();
    store = await openSqlite(sqliteOpen, path);
    const reopened = factorySessions(store, () => now);
    expect(await reopened.authenticate(legacyToken)).toBeUndefined();
    expect(await reopened.authenticate(live)).toBeDefined();
  } finally {
    await store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

async function checkRemoteClaim(
  f: Awaited<ReturnType<typeof fixture>>,
  rpc: Awaited<ReturnType<typeof client>>,
  key: string,
) {
  const triage = await rpc.call("work.claim", { key: "triage" });
  expect(triage.ok).toBe(true);
  expect(
    (
      await rpc.call("submit", {
        leaseId: triage.claim.leaseId,
        outputs: [
          {
            name: "triage",
            mediaType: "application/json",
            content: JSON.stringify({ class: "bugfix", risk: "low", summary: "Fix regression" }),
          },
        ],
      })
    ).ok,
  ).toBe(true);
  await f.t.drain();
  const result = await rpc.call("work.claim", { key: "implement" });
  expect(result.ok).toBe(true);
  const claim = result.claim;
  expect(new URL(claim.remoteUrl).origin).toBe("http://127.0.0.1:9000");
  expect(f.plane.grant(`dp:${claim.leaseId}`)?.peerId).toBe(key);
  const session = f.git.sessions().at(-1);
  if (!session) throw new Error("Missing git session");
  const head = "e".repeat(40);
  expect(f.git.push(session.id, claim.pushRef, head).ok).toBe(true);
  expect(
    (
      await rpc.call("submit", {
        leaseId: claim.leaseId,
        outputs: [{ name: "change", headSha: head }],
      })
    ).ok,
  ).toBe(true);
}
it("uses the host signing adapter and TLS frontend for a peer-bound scoped extension", async () => {
  const f = await fixture();
  f.clock.now = Date.now();
  const dir = await mkdtemp("/tmp/sf-p3-22-mcp-");
  const close: Array<() => Promise<unknown>> = [];
  try {
    const reserved = createServer();
    await new Promise<void>((r) => reserved.listen(0, "127.0.0.1", r));
    const addr = reserved.address();
    if (!addr || typeof addr === "string") throw Error("missing port");
    await new Promise<void>((r) => reserved.close(() => r()));
    const publicOrigin = `https://127.0.0.1:${addr.port}`;
    const privateKey = generateKeyPairSync("ed25519").privateKey;
    const peer = { transport: "https", key: deviceFingerprint(privateKey) } as const;
    const mcp = wireFactoryMcp({
      origin,
      publicOrigin,
      engine: f.t.engine,
      dispatcher: f.t.scheduler.workers,
      context: f.ctx.service,
      sessionRelay: {
        ready: async () => true,
        confirms: async (id, p) => f.plane.grant(id)?.peerId === p.key,
      },
      coordinator: { credentials: () => [] },
      extraTools: [
        {
          name: "echo",
          description: "Return input",
          scope: "work.get",
          inputSchema: z.object({ v: z.string() }),
          call: async (a) => a.v,
        },
      ],
    });
    const keyFile = join(dir, "key"),
      certFile = join(dir, "cert");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
        "-keyout",
        keyFile,
        "-out",
        certFile,
      ],
      { stdio: "ignore" },
    );
    const cert = await readFile(certFile);
    let active = true;
    const front = await listenRemoteFactoryMcp({
      wire: mcp,
      origin: publicOrigin,
      transport: "https",
      port: addr.port,
      host: "127.0.0.1",
      cert,
      key: await readFile(keyFile),
      roleFor: async (d) => (d.key === peer.key && active ? "mcp_client" : undefined),
    });
    close.push(front.close);
    const issued = await mcp.issueSession({
      runId: f.runId,
      peer,
      scopes: ["work.get", "tools.call", "tools.describe", "work.claim", "submit"],
    });
    expect(issued.status).toBe(201);
    const session = sessionResponseFor([publicOrigin]).parse(await issued.json());
    expect(sessionResponseFor([]).safeParse(session).success).toBe(false);
    const adapter = await remoteFactoryAdapter({
      origin: publicOrigin,
      session,
      localGitRemote: async (_lease, remoteUrl) =>
        `http://127.0.0.1:9000/git${new URL(remoteUrl).pathname}`,
      device: { key: privateKey, node: "laptop", ca: cert },
    });
    close.push(adapter.close);
    const local = await client(adapter.token, new URL(adapter.url));
    close.push(local.close);
    expect(await local.list()).toContain("tools.call");
    expect(await local.call("tools.call", { name: "echo", arguments: { v: "checked" } })).toBe(
      "checked",
    );
    await checkRemoteClaim(f, local, peer.key);
    active = false;
    await expect(local.list()).rejects.toThrow();
    active = true;
    await mcp.revokeSession({ token: session.token });
    await expect(local.list()).rejects.toThrow();
  } finally {
    for (const fn of close.reverse()) await fn();
    await rm(dir, { recursive: true, force: true });
  }
}, 30000);

it("admits a tailnet session over the private socket only for its current WhoIs key", async () => {
  const f = await fixture();
  const dir = await mkdtemp("/tmp/sf-p3-22-whois-");
  f.clock.now = Date.now();
  const publicOrigin = "https://factory.example.test";
  const peer = { transport: "tailnet", key: "stable-laptop" } as const;
  const wire = wireFactoryMcp({
    origin,
    publicOrigin,
    engine: f.t.engine,
    dispatcher: f.t.scheduler.workers,
    context: f.ctx.service,
    sessionRelay: {
      ready: async () => true,
      confirms: async (id, p) => f.plane.grant(id)?.peerId === p.key,
    },
  });
  const issue = () => wire.issueSession({ runId: f.runId, peer });
  const attempts = await Promise.all([issue(), issue()]);
  expect(attempts.map((r) => r.status).sort()).toEqual([201, 409]);
  const session = sessionResponseFor([publicOrigin]).parse(
    await attempts.find((r) => r.status === 201)?.json(),
  );
  let key: string = peer.key;
  let socketPath = "";
  const front = await listenRemoteFactoryMcp({
    origin: publicOrigin,
    wire,
    transport: "tailnet",
    port: 443,
    owner: "test-owner",
    stateDir: dir,
    net: {
      async expose(req) {
        socketPath = req.target.slice(5);
        return { ok: true, value: { port: 443, target: req.target, tls: "tailnet-cert" } };
      },
      async unexpose() {
        return { ok: true, value: undefined };
      },
      async whois() {
        return {
          ok: true,
          value: {
            kind: "tagged",
            node: { id: key, name: "laptop", hostName: "laptop", tailscaleIPs: [] },
            tags: ["tag:mcp-client"],
            user: null,
            capMap: { "agentrail.dev/cap/factory": [{ role: "mcp_client" }] },
          },
        };
      },
    },
  });
  const make = (headers: Record<string, string>) =>
    new Promise<number | undefined>((resolve, reject) => {
      const req = httpRequest(
        {
          socketPath,
          path: "/mcp",
          method: "POST",
          headers: {
            host: new URL(publicOrigin).host,
            origin: publicOrigin,
            "factory-net-remote-addr": "100.64.0.1:1234",
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${session.token}`,
            ...headers,
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
    });
  try {
    const adapter = await openFactoryTailnetAdapter({
      session,
      origin: publicOrigin,
      relayOrigin: "http://127.0.0.1:9000",
      net: {
        async fetch(url, init) {
          expect(url).toBe(`${publicOrigin}/mcp`);
          return await new Promise((resolve, reject) => {
            const req = httpRequest(
              {
                socketPath,
                path: "/mcp",
                method: init?.method,
                headers: {
                  ...init?.headers,
                  host: new URL(publicOrigin).host,
                  "factory-net-remote-addr": "100.64.0.1:1234",
                },
              },
              (res) => {
                const chunks: Buffer[] = [];
                res.on("data", (chunk) => chunks.push(chunk));
                res.on("error", reject);
                res.on("end", () => {
                  const body = Buffer.concat(chunks);
                  resolve({
                    ok: true,
                    value: {
                      body,
                      headers: { "content-type": String(res.headers["content-type"]) },
                      status: res.statusCode ?? 500,
                      text: () => body.toString(),
                    },
                  });
                });
              },
            );
            req.on("error", reject);
            req.end(init?.body);
          });
        },
      },
    });
    const rpc = await client(adapter.token, new URL(adapter.url));
    try {
      await checkRemoteClaim(f, rpc, peer.key);
    } finally {
      await rpc.close();
      await adapter.close();
    }
    expect(await make({})).toBe(200);
    expect(await make({ host: "evil.invalid" })).toBe(403);
    expect(await make({ origin: "https://other.invalid" })).toBe(403);
    expect(await make({ authorization: "Bearer test-token-gateway" })).toBe(401);
    key = "different-peer";
    expect(await make({})).toBe(403);
    await wire.revokeSession({ token: session.token });
    key = peer.key;
    expect(await make({})).toBe(401);
  } finally {
    await front.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("delivers pending live guidance until the owning MCP session acknowledges it", async () => {
  const f = await fixture();
  const a = await client(f.token, f.handle);
  const b = await client(await f.sessions.issue(f.grant), f.handle);
  try {
    const { claim } = await a.call("work.claim", { key: "a" });
    const item = await a.call("work.get");
    const message = "Check the parser";
    expect(
      (await f.t.act(f.runId, { kind: "guide", live: "next_turn", message }, item.requester)).ok,
    ).toBe(true);
    const base = { key: "heartbeat", leaseId: claim.leaseId };
    const pending = await a.call("progress", base);
    expect(pending.guidance).toMatchObject([{ mode: "next_turn", message }]);
    expect((await a.call("progress", base)).guidance).toEqual(pending.guidance);
    const ack = { ...base, delivered: [{ id: pending.guidance[0].id, outcome: "next_turn" }] };
    expect(await b.call("progress", ack)).toMatchObject({ ok: false, error: "unknown_claim" });
    expect((await a.call("progress", ack)).guidance).toBeUndefined();
    expect((await a.call("progress", ack)).ok).toBe(true);
    expect(
      (await f.t.types(f.runId)).filter((t) => t === "session.guidance_delivered"),
    ).toHaveLength(1);
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
});

it("routes a private question and one reply across active MCP runs in the same repository", async () => {
  const f = await fixture();
  const a = await client(f.token, f.handle);
  const token = await f.sessions.issue({ ...f.grant, runId: f.other });
  const b = await client(token, f.handle);
  try {
    const { claim: x } = await a.call("work.claim", { key: "a" });
    const { claim: y } = await b.call("work.claim", { key: "b" });
    const sender = { leaseId: x.leaseId },
      recipient = { leaseId: y.leaseId };
    expect(await a.list()).toContain("peer.ask");
    expect(await a.call("peer.list", sender)).toMatchObject({
      peers: [{ runId: f.other, requester: "teammate" }],
    });
    const question = {
      ...sender,
      key: "parser",
      toRunId: f.other,
      question: "Parser? " + f.token + " test-token-registered-opaque",
    };
    const q = await a.call("peer.ask", question);
    expect(q.ok).toBe(true);
    expect(typeof q.questionId).toBe("string");
    expect(await a.call("peer.ask", question)).toEqual(q);
    expect(await a.call("peer.ask", { ...question, question: "Something else" })).toMatchObject({
      error: "key_conflict",
    });
    expect(await b.call("peer.inbox", sender)).toMatchObject({ ok: false });
    const incoming = await b.call("peer.inbox", recipient);
    expect(incoming.threads).toHaveLength(1);
    expect(incoming.threads[0]).toMatchObject({
      questionId: q.questionId,
      fromRunId: f.runId,
      question: expect.stringContaining("Parser?"),
    });
    expect(JSON.stringify(incoming)).not.toContain(f.token);
    expect(JSON.stringify(incoming)).not.toContain("test-token-registered-opaque");
    expect((await b.call("progress", { ...recipient, key: "check" })).peerUpdates).toEqual([
      q.questionId,
    ]);
    const reply = { ...recipient, questionId: q.questionId, answer: "Use JSON" };
    expect(await a.call("peer.reply", { ...reply, ...sender })).toMatchObject({ ok: false });
    const both = await Promise.all([b.call("peer.reply", reply), b.call("peer.reply", reply)]);
    expect(both[0]).toMatchObject({ ok: true });
    expect(both[1]).toEqual(both[0]);
    expect(await b.call("peer.reply", { ...reply, answer: "YAML" })).toMatchObject({ ok: false });
    const again = await client(f.token, f.wire(origin).handle);
    try {
      expect(await again.call("peer.inbox", sender)).toMatchObject({
        threads: [{ questionId: q.questionId, answer: reply.answer }],
      });
      expect((await again.call("progress", { ...sender, key: "check" })).peerUpdates).toEqual([
        q.questionId,
      ]);
    } finally {
      await again.close();
    }
    expect((await a.call("context.search", { text: "Parser" })).total).toBe(0);
    await f.sessions.revoke(token);
    expect(await a.call("peer.list", sender)).toMatchObject({ peers: [] });
    expect(await a.call("peer.ask", { ...question, key: "new" })).toMatchObject({
      error: "peer_unavailable",
    });
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
});
it("limits peer discovery and delivery to eligible repository leases", async () => {
  const f = await fixture();
  const a = await client(f.token, f.handle);
  const other = await f.t.submit({ dedupeKey: "acme/private#1", repo: "acme/private" });
  await f.t.drain();
  const b = await client(await f.sessions.issue({ ...f.grant, runId: other }), f.handle);
  try {
    const { claim: x } = await a.call("work.claim", { key: "a" });
    const { claim: y } = await b.call("work.claim", { key: "b" });
    expect(y).toBeTruthy();
    const sender = { leaseId: x.leaseId };
    expect(await a.list()).toContain("peer.list");
    expect(await a.call("peer.list", sender)).toMatchObject({ peers: [] });
    for (const toRunId of [other, f.runId, f.other])
      expect(
        await a.call("peer.ask", { ...sender, toRunId, key: "q", question: "Who?" }),
      ).toMatchObject({ error: "peer_unavailable" });
    f.clock.now = x.expiresAt + 1;
    expect(await a.call("peer.inbox", sender)).toMatchObject({ error: "unknown_claim" });
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
});

it("keeps active runs private without both inbox and reply grants", async () => {
  for (const scopes of [
    ["work.claim"],
    ["work.claim", "peer.inbox"],
    ["work.claim", "peer.reply"],
  ] as const) {
    const f = await fixture();
    const a = await client(f.token, f.handle);
    const b = await client(
      await f.sessions.issue({ ...f.grant, runId: f.other, scopes }),
      f.handle,
    );
    try {
      const { claim } = await a.call("work.claim", { key: "a" });
      expect((await b.call("work.claim", { key: "b" })).claim).toBeTruthy();
      const sender = { leaseId: claim.leaseId };
      expect(await a.call("peer.list", sender)).toEqual({ ok: true, peers: [] });
      expect(
        await a.call("peer.ask", { ...sender, key: "q", toRunId: f.other, question: "Who?" }),
      ).toMatchObject({ error: "peer_unavailable" });
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  }
});

it("limits outstanding peer questions without preventing a retry", async () => {
  const f = await fixture();
  const a = await client(f.token, f.handle);
  const b = await client(await f.sessions.issue({ ...f.grant, runId: f.other }), f.handle);
  try {
    const { claim } = await a.call("work.claim", { key: "a" });
    await b.call("work.claim", { key: "b" });
    const question = { leaseId: claim.leaseId, toRunId: f.other, question: "What format?" };
    for (let i = 0; i < 8; i++)
      expect((await a.call("peer.ask", { ...question, key: String(i) })).ok).toBe(true);
    expect(await a.call("peer.ask", { ...question, key: "extra" })).toMatchObject({
      error: "inbox_full",
    });
    expect((await a.call("peer.ask", { ...question, key: "0" })).ok).toBe(true);
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
});

it("keeps simultaneous questions distinct and drops unanswered exchanges after revocation", async () => {
  const f = await fixture();
  const token = await f.sessions.issue({ ...f.grant, runId: f.other });
  const a = await client(f.token, f.handle);
  const b = await client(token, f.handle);
  try {
    const { claim: x } = await a.call("work.claim", { key: "a" });
    const { claim: y } = await b.call("work.claim", { key: "b" });
    const [first, second] = await Promise.all([
      a.call("peer.ask", { leaseId: x.leaseId, key: "q", toRunId: f.other, question: "API?" }),
      b.call("peer.ask", { leaseId: y.leaseId, key: "q", toRunId: f.runId, question: "UI?" }),
    ]);
    expect(first.ok && second.ok).toBe(true);
    expect(first.questionId).not.toBe(second.questionId);
    expect((await a.call("progress", { leaseId: x.leaseId, key: "a" })).peerUpdates).toEqual([
      second.questionId,
    ]);
    expect((await b.call("progress", { leaseId: y.leaseId, key: "b" })).peerUpdates).toEqual([
      first.questionId,
    ]);
    await f.sessions.revoke(token);
    expect((await a.call("peer.inbox", { leaseId: x.leaseId })).threads).toEqual([]);
    expect(
      await a.call("peer.reply", {
        leaseId: x.leaseId,
        questionId: second.questionId,
        answer: "Form",
      }),
    ).toMatchObject({ error: "peer_unavailable" });
  } finally {
    await Promise.all([a.close(), b.close()]);
  }
});
