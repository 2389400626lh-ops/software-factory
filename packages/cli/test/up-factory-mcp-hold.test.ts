/** Synthetic solo factory up with Wave 3 intake, a competing local worker and lease-scoped Git. */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  API_ROUTES,
  type FactoryMcpSessionResponse,
  type RunsResponse,
  TEAM_API_ROUTES,
} from "@agentrail/contracts";
import { noCapabilities, SandboxError } from "@agentrail/sandbox";
import { serveNode } from "@agentrail/server/serve-node";
import { openSqlite } from "@agentrail/store";
import { expect, it } from "vitest";
import { startFakeGitProxy } from "../../agent-stage/test/fake-git-proxy.ts";
import { git } from "../../agent-stage/test/support.ts";
import { gate } from "../../slack/test/fake-slack.ts";
import { sqliteOpen, until } from "../../sync/test/support.ts";
import { startUp } from "../src/up.ts";
import { runEvents } from "../src/up-agents.ts";
import { dockerGatewaySandboxes } from "../src/up-docker-gateway.ts";
import { memorySecretStore } from "../src/up-secrets.ts";
import { agentForge } from "./agent-forge.ts";
import { lapsingProxy } from "./serve-workers/git-rpc.ts";
import { sentryDelivery } from "./wave3/support.ts";

const SLUG = "acme/widget";
const BOT = "acme-factory[bot]";
const OWNER = "tester";
const SENTRY_SECRET = "test-token-sentry-signing";

const factory = `apiVersion: factory/v1beta1
kind: Factory
metadata: { name: acme }
spec:
  intake:
    sources:
      - { id: alerts, type: sentry.issue_alert, filter: { repo: acme/widget }, workflow: acme.triage }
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
const GATED = `apiVersion: factory/v1beta1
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
      gates: [tests]
  gates:
    tests: { kind: command, run: "{{ runner.verify_commands.test }}", enforcement: hard_mandatory }
`;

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

it("holds the retry for the session and starts its gates on the pushed commit", async () => {
  const dir = await mkdtemp("/tmp/sf-p2-f69-");
  const forge = await agentForge({ dir, slug: SLUG, bot: BOT, files: { "README.md": "widget" } });
  forge.grant(OWNER, "write");
  const inner = await startFakeGitProxy(forge.bare);
  const proxy = lapsingProxy(inner);
  let creating = false;
  const release = gate();
  const stateDir = join(dir, ".factory-local");
  let close: (() => Promise<void>) | undefined;
  try {
    for (const [path, yaml] of Object.entries({
      "factory.yaml": factory,
      "runners/default.yaml": RUNNER_YAML,
      "workflows/acme.yaml": GATED,
    })) {
      const file = join(dir, ".factory", path);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, yaml);
    }
    await mkdir(stateDir, { mode: 0o700 });
    const result = await startUp(
      {
        port: 0,
        hooksPort: 0,
        agents: true,
        owner: OWNER,
        webDir: undefined,
        demo: false,
        stateDir,
      },
      {
        cwd: dir,
        serve: serveNode,
        openStore: (path) => openSqlite(sqliteOpen, path),
        out: () => {},
        err: () => {},
        stop: new Promise(() => {}),
        agents: {
          connection: forge.connection,
          bot: {
            login: BOT,
            principal: { kind: "bot", id: BOT },
            git: { name: BOT, email: "bot@example.test" },
          },
          env: { PATH: process.env.PATH, ANTHROPIC_API_KEY: "test-token-anthropic" },
          secrets: memorySecretStore({ "intake.alerts.signing_secret": SENTRY_SECRET }),
          gitProxy: proxy,
          cloneUrl: () => forge.bare,
          gitCredential: async () => ({
            ok: true,
            value: { token: "test-token-upstream", expiresAt: Date.now() + 3_600_000 },
          }),
          harnesses: () => ({
            "claude-code": async () => ({
              ok: false,
              error: { code: "unreachable", message: "no box" },
            }),
          }),
          gateway: dockerGatewaySandboxes({
            hasImage: () => true,
            dockerUp: () => true,
            provider: () => ({
              id: "sf-p2-f69-docker",
              capabilities: () => ({
                ...noCapabilities,
                egressControl: true,
                secretInjection: true,
              }),
              list: async () => [],
              async create() {
                creating = true;
                await release.promise;
                throw new SandboxError("unavailable", "fixture requests a retry");
              },
            }),
          }),
          transport: async () => {
            throw Error("unexpected outbound call");
          },
          intervalMs: 3_600_000,
          pollMs: 50,
        },
      },
    );
    if (!result.ok) throw Error(result.message);
    const up = result.started;
    close = () => up.close();
    const origin = up.url;
    const agents = up.agents;
    if (!agents) throw Error("agents failed to start");
    expect(
      (
        await fetch(`http://127.0.0.1:${agents.hooks?.port}/hooks/v1/alerts`, {
          method: "POST",
          ...sentryDelivery(SENTRY_SECRET),
        })
      ).status,
    ).toBe(200);
    await until(() => creating, "the local worker opening its first sandbox", 30_000);
    const runs = (await (await fetch(origin + API_ROUTES.runs)).json()) as RunsResponse;
    const runId = runs[0]?.id;
    if (!runId) throw Error("missing intake run");
    const issue = (scopes: string[]) =>
      fetch(origin + TEAM_API_ROUTES.factoryMcpSessions, {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ runId, scopes }),
      });
    expect((await issue(["work.get"])).status).toBe(201);
    const session = await issue(["work.claim", "submit"]);
    expect(session.status).toBe(201);
    const { token } = (await session.json()) as FactoryMcpSessionResponse;
    const events = () => runEvents(up.source, runId);
    const local = (await events()).find((e) => e.type === "lease.granted")?.payload.worker;
    if (!local) throw Error("local lease missing");
    const worker = await agents.factoryMcp()?.heldFor(runId);
    expect(worker).toMatch(/^mcp-/);
    release.open();
    await until(
      async () => {
        const cur = (await agents.engine.view(runId))?.current;
        return cur?.kind === "agent" && cur.phase === "ready" && cur.stage.attempt === 2;
      },
      "the retry becoming ready",
      30_000,
    );
    // Give the already-welcomed local worker a claim on the ready retry first.
    expect(
      await agents.scheduler.workers.claim(
        local,
        { claimId: "local-retry", free: 1, waitMs: 0 },
        new AbortController().signal,
      ),
    ).toEqual({ ok: true, value: null });
    const { claim } = (await mcpCall(origin, token, "work.claim", { key: "retry" })) as {
      claim?: { stage: { attempt: number }; leaseId: string; remoteUrl: string; pushRef: string };
    };
    if (!claim) throw Error("missing claim");
    expect(claim.stage.attempt).toBe(2);
    const work = join(dir, "claim");
    await git(dir, ["clone", "-q", forge.bare, work]);
    await writeFile(join(work, "README.md"), "updated widget");
    await git(work, [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "-qam",
      "update widget",
    ]);
    const head = await git(work, ["rev-parse", "HEAD"]);
    await git(work, ["push", "-q", claim.remoteUrl, `HEAD:${claim.pushRef}`]).catch(() => {
      throw Error("lease-scoped push failed");
    });
    expect(
      await mcpCall(origin, token, "submit", {
        leaseId: claim.leaseId,
        outputs: [{ name: "change", headSha: head }],
      }),
    ).toMatchObject({ ok: true });
    await until(
      async () => (await events()).some((e) => e.type === "gate.pass_started"),
      "gates on the submitted change",
      30_000,
    );
    const log = await events();
    expect(log.filter((e) => e.type === "lease.granted").map((e) => e.payload.worker)).toEqual([
      local,
      worker,
    ]);
    const artifact = log
      .filter((e) => e.type === "artifact.recorded" && e.typeVersion === 1)
      .find((e) => e.payload.manifest.git?.commit === head);
    expect(artifact?.payload.manifest.name).toBe("change");
    expect(log.find((e) => e.type === "gate.pass_started")?.payload).toMatchObject({
      gates: ["tests"],
      artifactHash: artifact?.payload.manifest.hash,
    });
  } finally {
    release.open();
    await close?.();
    proxy.stop();
    await inner.stop();
    await rm(dir, { recursive: true, force: true });
  }
}, 120_000);
