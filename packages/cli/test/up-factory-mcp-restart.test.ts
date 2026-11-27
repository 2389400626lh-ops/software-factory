/**
 * P2-R3h M2: a Factory MCP hold counts from a restarted team coordinator's first claim, not from
 * `start`. `factory up --serve-workers` runs in process twice on one state directory. The first
 * run makes a run whose attempt waits for a worker, and a held session for it. The second opens
 * the team's worker listener (`sync.sock`), and its web listener is held (`serve`), so `start`
 * hasn't run. A team worker that matches the run's pool polls in that window and gets nothing.
 * Startup then completes, and the session's claim gets the attempt's only lease.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  API_ROUTES,
  type FactoryEvent,
  type FactoryMcpSessionResponse,
  type RunsResponse,
  TEAM_API_ROUTES,
} from "@agentrail/contracts";
import { send } from "@agentrail/net";
import type { Serve } from "@agentrail/server";
import { serveNode } from "@agentrail/server/serve-node";
import { openSqlite } from "@agentrail/store";
import { unixTransport, workerClient } from "@agentrail/sync";
import type { WorkerHello } from "@agentrail/workflow";
import { expect, it } from "vitest";
import { startFakeGitProxy } from "../../agent-stage/test/fake-git-proxy.ts";
import { gate } from "../../slack/test/fake-slack.ts";
import { sqliteOpen, until } from "../../sync/test/support.ts";
import { OWNER_SOCKET_HEADERS, postOwner } from "../src/team-client.ts";
import { startUp, type UpRuntime, type UpStarted } from "../src/up.ts";
import { agentForge } from "./agent-forge.ts";

const SLUG = "acme/widget";
const BOT = "acme-factory[bot]";
const OWNER = "tester";

// A Factory MCP session takes attempts on Docker and SSH pools (its hello says so).
const FACTORY_YAML = `apiVersion: factory/v1beta1
kind: Factory
metadata: { name: acme }
spec:
  intake:
    sources:
      - id: issues
        type: github.issue_labeled
        filter: { label: factory, repos: [${SLUG}] }
        workflow: acme.triage
  pools:
    workers: { providers: [{ type: docker, isolation: container }] }
  routing: [{ default: workers }]
  defaults: { runner: default, harness: claude-code }
`;
const RUNNER_YAML = `apiVersion: factory/v1beta1
kind: Runner
metadata: { name: default }
spec:
  verify_commands: { test: "true" }
`;
const WORKFLOW_YAML = `apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: acme.triage, version: 1 }
spec:
  artifacts: { change: { type: git/change } }
  stages:
    - id: implement
      kind: agent
      agent: implement
      permissions: workspace_write
      outputs: [change]
`;

/** A team worker on this machine whose hello matches the run's pool. */
const WORKER = "worker-docker";
const HELLO: WorkerHello = {
  protocol: 1,
  version: "test",
  pools: ["workers"],
  providers: ["docker"],
  harnesses: ["claude-code"],
  capacity: { agents: 1 },
};

/** A request on the coordinator's owner socket (team mode's admin). */
async function owner<T>(stateDir: string, method: string, path: string, body?: unknown) {
  const r = await send({
    socketPath: join(stateDir, "owner.sock"),
    method,
    path,
    headers: {
      ...OWNER_SOCKET_HEADERS,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    timeoutMs: 30_000,
  });
  if (!r.ok) throw new Error(r.error.message);
  const text = new TextDecoder().decode(r.value.body);
  return { status: r.value.status, text, json: () => JSON.parse(text) as T };
}

async function mcpCall(origin: string, token: string, name: string, args: Record<string, unknown>) {
  const response = await fetch(`${origin}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  const body = (await response.json()) as {
    result?: { isError?: boolean; content: { text: string }[] };
    error?: unknown;
  };
  if (!body.result) throw new Error(`${name}: ${response.status} ${JSON.stringify(body)}`);
  return (JSON.parse(body.result.content[0]?.text ?? "{}") as { data: unknown }).data;
}

async function runEventsOf(started: UpStarted, runId: string): Promise<FactoryEvent[]> {
  await started.source.sync();
  const page = await started.source.events({ limit: 500 });
  return (page.ok ? page.events : []).filter(
    (e) => (e.payload as { runId?: string }).runId === runId,
  );
}

it("gives a restarted team's held attempt to its session only, though a matching worker polls before start (R3h M2)", async () => {
  // A team's sockets live in the state directory: keep its path short (macOS allows 104 bytes).
  const dir = await mkdtemp("/tmp/sf-p2-f72-");
  const forge = await agentForge({ dir, slug: SLUG, bot: BOT, files: { "README.md": "widget" } });
  forge.grant(OWNER, "write");
  const proxy = await startFakeGitProxy(forge.bare);
  const checkout = join(dir, "checkout");
  const stateDir = join(checkout, ".factory-local");
  const warnings: string[] = [];
  const runtime = (serve: Serve): UpRuntime => ({
    serve,
    openStore: (path) => openSqlite(sqliteOpen, path),
    cwd: checkout,
    out: () => {},
    err: (text) => warnings.push(text.trim()),
    stop: new Promise(() => {}),
    agents: {
      connection: forge.connection,
      bot: {
        login: BOT,
        principal: { kind: "bot", id: BOT, displayName: BOT },
        git: { name: BOT, email: "4242+acme-factory[bot]@users.noreply.github.com" },
      },
      env: { PATH: process.env.PATH, ANTHROPIC_API_KEY: "test-token-anthropic" },
      gitProxy: proxy,
      gitCredential: async () => ({
        ok: true,
        value: { token: "test-token-upstream", expiresAt: Date.now() + 3_600_000 },
      }),
      // A team's coordinator runs no agent: its attempts wait for workers.
      harnesses: () => ({}),
      cloneUrl: () => forge.bare,
      intervalMs: 200,
      pollMs: 50,
      transport: async (url) => {
        throw new Error(`unexpected outbound call to ${url.origin}`);
      },
      serveWorkers: { machineKey: () => "machine:test-p2-f72" },
    },
  });
  const args = {
    port: 0,
    stateDir,
    webDir: undefined,
    demo: false,
    agents: true,
    owner: OWNER,
    serveWorkers: true,
  } as const;
  const closing: (() => Promise<void>)[] = [];
  const held = gate();
  try {
    for (const [path, text] of Object.entries({
      "factory.yaml": FACTORY_YAML,
      "runners/default.yaml": RUNNER_YAML,
      "workflows/acme.yaml": WORKFLOW_YAML,
    })) {
      await mkdir(dirname(join(checkout, ".factory", path)), { recursive: true });
      await writeFile(join(checkout, ".factory", path), text);
    }
    await mkdir(stateDir, { recursive: true, mode: 0o700 });

    // The first coordinator: a run whose attempt waits for a worker, and a session holding it.
    const first = await startUp(args, runtime(serveNode));
    if (!first.ok) throw new Error(first.message);
    closing.push(() => first.started.close());
    // `factory team init`: the owner's admin routes, Factory MCP sessions among them, are on the
    // owner socket from now on.
    expect(
      await postOwner(join(stateDir, "owner.sock"), TEAM_API_ROUTES.users, {
        kind: "initialize",
        id: "tester.owner",
        github: { kind: "github", login: OWNER, id: 4242 },
      }),
    ).toMatchObject({ ok: true, value: { status: 202 } });
    forge.issue({ title: "Fix add", body: "Fix add.", label: "factory", actor: OWNER });
    let runId = "";
    await until(
      async () => {
        const runs = (await owner<RunsResponse>(stateDir, "GET", API_ROUTES.runs)).json();
        runId = runs[0]?.reason === "waiting_for_agent_slot" ? runs[0].id : "";
        return runId !== "";
      },
      "a run waiting for a worker",
      30_000,
    );
    const issued = await owner<FactoryMcpSessionResponse>(
      stateDir,
      "POST",
      TEAM_API_ROUTES.factoryMcpSessions,
      { runId, scopes: ["work.claim", "submit"] },
    );
    expect(issued.status).toBe(201);
    const { token } = issued.json();
    const session = await first.started.agents?.factoryMcp()?.heldFor(runId);
    expect(session).toMatch(/^mcp-/);
    expect(
      (await runEventsOf(first.started, runId)).filter((e) => e.type === "lease.granted"),
    ).toEqual([]);
    await first.started.close();
    closing.pop();

    // The restart: its web listener (the only `serve` here) waits, so `start` hasn't run.
    let served = 0;
    const holding: Serve = async (options) => {
      served += 1;
      await held.promise;
      return serveNode(options);
    };
    let ready = false;
    const second = startUp(args, runtime(holding)).then((r) => {
      ready = true;
      return r;
    });
    closing.push(async () => {
      held.open();
      const r = await second;
      if (r.ok) await r.started.close();
    });
    // The team's worker listener is open; a matching worker is welcomed and polls.
    const client = workerClient({
      transport: unixTransport({ node: WORKER }),
      coordinator: { transport: "unix", socketPath: join(stateDir, "sync.sock") },
    });
    await until(
      async () => (await client.hello(WORKER, HELLO)).ok,
      "the restarted team's worker listener",
      30_000,
    );
    expect(served).toBe(1);
    const polled = await client.claim(
      WORKER,
      { claimId: "before-start", free: 1, waitMs: 0 },
      new AbortController().signal,
    );
    expect(ready).toBe(false);
    expect(polled).toEqual({ ok: true, value: null });

    // Startup completes: `start` builds the Factory MCP, and the session claims its attempt.
    held.open();
    const restarted = await second;
    if (!restarted.ok) throw new Error(restarted.message);
    const up = restarted.started;
    expect(
      await client.claim(
        WORKER,
        { claimId: "after-start", free: 1, waitMs: 0 },
        new AbortController().signal,
      ),
    ).toEqual({ ok: true, value: null });
    const { claim } = (await mcpCall(up.url, token, "work.claim", { key: "after-restart" })) as {
      claim?: { stage: { id: string; attempt: number }; leaseId: string };
    };
    expect(claim?.stage).toMatchObject({ id: "implement", attempt: 1 });
    const granted = (await runEventsOf(up, runId)).filter((e) => e.type === "lease.granted");
    expect(granted.map((e) => (e.payload as { worker: string }).worker)).toEqual([session]);
    expect(warnings.filter((w) => /scheduler:/.test(w))).toEqual([]);
  } finally {
    held.open();
    for (const close of closing.reverse()) await close().catch(() => undefined);
    await proxy.stop();
    await rm(dir, { recursive: true, force: true });
  }
}, 120_000);
