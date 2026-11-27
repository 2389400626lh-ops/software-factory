// Synthetic MCP client and coordinator, following MCP Streamable HTTP and ADR-0006/0014.
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, it } from "vitest";
import { wireFactoryMcp } from "../../cli/src/up-factory-mcp.ts";
import { harness as contextHarness } from "../../context/test/helpers.ts";
import { fakeGitProxy } from "../../workflow/test/dispatch-fakes.ts";
import { START, setup } from "../../workflow/test/fixture.ts";
import { factorySessions, TOOLS } from "../src/index.ts";

const origin = "http://127.0.0.1:7358";
const url = new URL("/mcp", origin);
async function client(token: string, handle: (r: Request) => Promise<Response>) {
  const c = new Client({ name: "factory-test", version: "1" });
  await c.connect(
    new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
      fetch: async (input, init) => handle(new Request(String(input), init)),
    }),
  );
  return {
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

async function fixture(workflow?: string) {
  const clock = { now: START };
  const git = fakeGitProxy(clock);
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
      access: {
        git: {
          proxy: git.proxy,
          credential: async () => ({
            ok: true,
            value: { token: "test-token-forge", expiresAt: clock.now + 3600000 },
          }),
          reach: () => "docker",
        },
      },
    },
  });
  // A second ready run first in the dispatcher's candidates: only the session's run is claimed.
  const other = await t.submit({ dedupeKey: "acme/app#99", workflow: "dev.issue-to-pr" });
  const runId = await t.submit(workflow ? { workflow } : {});
  await t.drain();
  const dispatcher = t.scheduler.workers;
  const ctx = contextHarness();
  const wiring = wireFactoryMcp({
    origin,
    context: ctx.service,
    engine: t.engine,
    dispatcher,
    claimRun: dispatcher.claimRun,
  });
  const grant = { runId, scopes: TOOLS, expiresAt: clock.now + 86400000 };
  const token = await wiring.sessions.issue(grant);
  return { t, ctx, clock, runId, other, grant, token, git, ...wiring };
}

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
    const key = `factory-mcp:session:${createHash("sha256").update(bearer).digest("hex")}`;
    const row = await f.t.store.transaction((tx) => tx.get("authority", key));
    expect(JSON.parse(row ?? "null")).toMatchObject({ runId: f.runId });
    expect(row).not.toContain(bearer);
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
  const f = await fixture();
  const c = await client(f.token, f.handle);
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
  const headSha = "b".repeat(40);
  const rec = await f.t.scheduler.workers.lease(claim.leaseId);
  if (!rec?.git) throw new Error("missing fake git session");
  expect(f.git.push(rec.git.sessionId, claim.pushRef, headSha).ok).toBe(true);
  const change = (headSha: string) => ({
    leaseId: claim.leaseId,
    outputs: [{ name: "change", headSha }],
  });
  expect((await c.call("submit", change("c".repeat(40)))).ok).toBe(false);
  expect((await c.call("submit", change(headSha))).ok).toBe(true);
  await f.t.drain();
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
});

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
