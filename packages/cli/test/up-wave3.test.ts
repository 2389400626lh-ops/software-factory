/**
 * `factory up --agents` with Wave 3 wired (P2-39), in process, one integration at a time, each
 * against fakes (wave3/support.ts): the context service and the factory MCP in solo mode; and on
 * a team's coordinator (`--serve-workers`), the webhook listener, the Slack app with its link page
 * and web push on the tailnet, and MCP's preflight and connection routes. No agent runs: in team
 * mode an attempt waits for a worker, and none comes.
 */
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  API_ROUTES,
  type ConnectionsResponse,
  type FactoryEvent,
  type PushKeyResponse,
  type RunDetailResponse,
  type RunsResponse,
  TEAM_API_ROUTES,
} from "@agentrail/contracts";
import { send } from "@agentrail/net";
import { formatLock, LOCK_FILE, lockCatalogDirectory } from "@agentrail/resources";
import { noCapabilities, SandboxError, type SandboxSpec } from "@agentrail/sandbox";
import { serveNode } from "@agentrail/server/serve-node";
import { openSqlite } from "@agentrail/store";
import { unixTransport, workerClient } from "@agentrail/sync";
import { afterEach, describe, expect, it } from "vitest";
import { type FakeGitProxy, startFakeGitProxy } from "../../agent-stage/test/fake-git-proxy.ts";
import { importSigningKey } from "../../broker/src/index.ts";
import {
  appUserId,
  graphqlSession,
  organizationId,
  page,
  person,
} from "../../linear/test/fixtures/linear.ts";
import { createRelayApp, memoryRelayStore, registerEndpoint } from "../../relay/src/index.ts";
import type { ResolveSandboxSecret } from "../../sandbox/src/gateway.ts";
import { fakeSocketModeServer, until } from "../../slack/test/fake-slack.ts";
import { PRIYA, slashCommand, TEAM } from "../../slack/test/fixtures.ts";
import cli from "../package.json" with { type: "json" };
import { connectCommand } from "../src/connect.ts";
import { OWNER_SOCKET_HEADERS, postOwner } from "../src/team-client.ts";
import { startUp, type UpRuntime, type UpStarted } from "../src/up.ts";
import type { AgentsRuntime } from "../src/up-agents.ts";
import type { UpArgs } from "../src/up-args.ts";
import { dockerGatewaySandboxes } from "../src/up-docker-gateway.ts";
import { memorySecretStore } from "../src/up-secrets.ts";
import { type AgentForge, agentForge } from "./agent-forge.ts";
import {
  fakeMcpAuthorization,
  fakeMcpGateway,
  fakeTailnet,
  MCP_INTEGRATION,
  sentryDelivery,
  TAILNET_PERSON,
} from "./wave3/support.ts";

const sqliteOpen = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;

const SLUG = "acme/widget";
const BOT = "acme-factory[bot]";
const OWNER = "tester";
const SENTRY_SECRET = "test-token-sentry-signing";

const LOCAL_POOL = "{ providers: [{ type: local, isolation: direct }] }";
const factoryYaml = (
  integrations: string,
  sources = "",
  pool = LOCAL_POOL,
) => `apiVersion: factory/v1beta1
kind: Factory
metadata: { name: acme }
spec:
  intake:
    sources:
      - id: issues
        type: github.issue_labeled
        filter: { label: factory, repos: [${SLUG}] }
        workflow: acme.triage
${sources}  pools:
    workers: ${pool}
  routing: [{ default: workers }]
  defaults: { runner: default, harness: claude-code }
${integrations ? `  integrations:\n${integrations}` : ""}`;
const SENTRY_SOURCE = `      - id: alerts
        type: sentry.issue_alert
        filter: { repo: ${SLUG} }
        workflow: acme.triage
`;
const RUNNER_YAML = `apiVersion: factory/v1beta1
kind: Runner
metadata: { name: default }
spec:
  verify_commands: { test: "true" }
`;
/** One agent stage whose profile names the tracker MCP server (or none), and a Linear note. */
const workflowYaml = (profile: boolean, linear = false) => `apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: acme.triage, version: 1 }
spec:
  artifacts: { change: { type: git/change } }
  stages:
    - id: implement
      kind: agent
      agent: implement
${profile ? "      profile: tracker\n" : ""}      permissions: workspace_write
      outputs: [change]
${linear ? "    - { id: note, kind: effect, effector: linear.comment, with: { body: Done } }\n" : ""}`;
const PROFILE_YAML = `apiVersion: factory/v1beta1
kind: TaskProfile
metadata: { name: tracker }
spec:
  mcp: [{ server: tracker, tools: [list_issues] }]
  context: { budget_tokens: 1000 }
`;

type Setup = {
  dir: string;
  stateDir: string;
  forge: AgentForge;
  proxy: FakeGitProxy;
  started: UpStarted;
  warnings: string[];
};
const running: Setup[] = [];
afterEach(async () => {
  for (const s of running.splice(0)) {
    await s.started.close();
    await s.proxy.stop();
    await rm(s.dir, { recursive: true, force: true });
  }
});

async function setup(options: {
  integrations?: string;
  sources?: string;
  profile?: boolean;
  skillCatalog?: boolean;
  team?: boolean;
  pool?: string;
  /** The workflow ends with a Linear comment (its effector exists only with Linear). */
  linear?: boolean;
  args?: Partial<UpArgs>;
  rt?: Partial<AgentsRuntime>;
}): Promise<Setup> {
  // A team's sockets live in the state directory: keep its path short (macOS allows 104 bytes).
  const dir = await mkdtemp(join(options.team ? "/tmp" : tmpdir(), "sf-p2-39-"));
  const forge = await agentForge({
    dir,
    slug: SLUG,
    bot: BOT,
    files: { "README.md": "# widget\n", "src/math.js": "export const add = (a, b) => a + b;\n" },
  });
  forge.grant(OWNER, "write");
  const proxy = await startFakeGitProxy(forge.bare);
  const checkout = join(dir, "checkout");
  for (const [path, text] of Object.entries({
    "factory.yaml": factoryYaml(options.integrations ?? "", options.sources ?? "", options.pool),
    "runners/default.yaml": RUNNER_YAML,
    "workflows/acme.yaml": workflowYaml(
      Boolean(options.profile || options.skillCatalog),
      options.linear === true,
    ),
    ...(options.profile ? { "profiles/tracker.yaml": PROFILE_YAML } : {}),
    ...(options.skillCatalog
      ? {
          "profiles/tracker.yaml": PROFILE_YAML.replace(
            "  mcp: [{ server: tracker, tools: [list_issues] }]",
            "  resources: { extra_skills: { search: true, namespaces: [vetted], max: 1 } }",
          ),
          "resources/skills/vetted/review/1.0.0/SKILL.md":
            "---\nname: review\ndescription: Review code.\n---\nInspect the patch.\n",
        }
      : {}),
  })) {
    await mkdir(dirname(join(checkout, ".factory", path)), { recursive: true });
    await writeFile(join(checkout, ".factory", path), text);
  }
  if (options.skillCatalog) {
    const dir = join(checkout, ".factory", "resources");
    await writeFile(join(dir, LOCK_FILE), formatLock(await lockCatalogDirectory(dir)));
    const git = (...args: string[]) =>
      execFileSync(
        "git",
        [
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=fixture@example.test",
          "-c",
          "commit.gpgSign=false",
          ...args,
        ],
        { cwd: checkout },
      );
    git("init", "-q", "--template=");
    git("add", ".factory");
    git("commit", "-qm", "reviewed catalog");
  }
  const stateDir = join(checkout, ".factory-local");
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const warnings: string[] = [];
  const rt: UpRuntime = {
    serve: serveNode,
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
      // No agent runs in these tests: an attempt finds no harness.
      harnesses: () => ({}),
      cloneUrl: () => forge.bare,
      intervalMs: 3_600_000,
      pollMs: 50,
      transport: async (url) => {
        throw new Error(`unexpected outbound call to ${url.origin}`);
      },
      ...(options.team ? { serveWorkers: { machineKey: () => "machine:test-wave3" } } : {}),
      ...options.rt,
    },
  };
  const result = await startUp(
    {
      port: 0,
      stateDir,
      webDir: undefined,
      demo: false,
      agents: true,
      owner: OWNER,
      ...(options.team ? { serveWorkers: true } : { devUnsafeLocalSandbox: true }),
      ...options.args,
    },
    rt,
  );
  if (!result.ok) {
    await proxy.stop();
    await rm(dir, { recursive: true, force: true });
    throw new Error(result.message);
  }
  const s = { dir, stateDir, forge, proxy, started: result.started, warnings };
  running.push(s);
  return s;
}

/** A request on the coordinator's owner socket (team mode's admin). */
async function owner<T>(s: Setup, method: string, path: string, body?: unknown) {
  const r = await send({
    socketPath: join(s.stateDir, "owner.sock"),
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

/** `factory team init`, and (optionally) a person on the tailnet. */
async function teamInit(s: Setup, person?: { roles: string[] }) {
  const init = await postOwner(join(s.stateDir, "owner.sock"), TEAM_API_ROUTES.users, {
    kind: "initialize",
    id: "tester.owner",
    github: { kind: "github", login: OWNER, id: 4242 },
  });
  expect(init).toMatchObject({ ok: true, value: { status: 202 } });
  if (person) {
    const added = await owner(s, "POST", TEAM_API_ROUTES.users, {
      kind: "add_user",
      user: { id: "alice.chen", roles: person.roles, identities: [TAILNET_PERSON] },
    });
    expect(added.status).toBe(202);
  }
}

async function events(s: Setup): Promise<FactoryEvent[]> {
  await s.started.source.sync();
  const page = await s.started.source.events({ limit: 500 });
  return page.ok ? page.events : [];
}

async function poll<T>(read: () => Promise<T>, ready: (v: T) => boolean, what: string) {
  const deadline = Date.now() + 30_000;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (ready(last)) return last;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`never ${what}: ${JSON.stringify(last)?.slice(-2000)}`);
}

describe("solo factory up with nothing configured", () => {
  it("reads no secret, composes the context service, and serves the factory MCP at /mcp", async () => {
    const secrets = memorySecretStore();
    let reads = 0;
    const s = await setup({
      rt: {
        secrets: {
          ...secrets,
          get: (name) => {
            reads++;
            return secrets.get(name);
          },
        },
      },
    });
    expect(reads).toBe(0);
    const agents = s.started.agents;
    if (!agents) throw new Error("no agents");
    expect(agents.integrations).toEqual({ warnings: [] });
    expect(agents.hooks).toBeUndefined();
    expect(agents.server.connections).toBeUndefined();
    expect(agents.server.push).toBeUndefined();
    expect(agents.server.link).toBeUndefined();
    // The context domain is in the run engine (solo mode too), and the server has its service.
    const service = agents.server.context?.service;
    if (!service) throw new Error("no context service");
    const created = await service.create(
      { key: "note-1", actor: { kind: "user", id: OWNER }, correlationId: "test" },
      {
        kind: "note",
        content: { scope: { level: "team" }, title: "Deploys", body: "Deploy on Tuesdays." },
      },
    );
    expect(created).toMatchObject({ ok: true });
    expect((await events(s)).map((e) => e.type)).toContain("context.record_created");
    // The factory MCP answers only a session's bearer.
    const mcp = await fetch(`${s.started.url}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(mcp.status).toBe(401);
    expect(mcp.headers.get("www-authenticate")).toBe("Bearer");
  }, 60_000);

  it("names every missing secret, and how to store it, before anything starts", async () => {
    await expect(
      setup({
        integrations: `    slack: { team: ${TEAM} }\n`,
        sources: SENTRY_SOURCE,
        rt: { secrets: memorySecretStore({ "slack.app_token": "test-token-xapp-1" }) },
      }),
    ).rejects.toThrow(
      /needs these secrets[\s\S]*slack\.bot_token: set slack\.bot_token[\s\S]*intake\.alerts\.signing_secret/,
    );
  }, 60_000);
});

describe("a team's coordinator with Wave 3 configured", () => {
  it("takes a signed Sentry webhook into a run, and refuses an unsigned one", async () => {
    const s = await setup({
      team: true,
      sources: SENTRY_SOURCE,
      args: { hooksPort: 0 },
      rt: { secrets: memorySecretStore({ "intake.alerts.signing_secret": SENTRY_SECRET }) },
    });
    const port = s.started.agents?.hooks?.port;
    if (!port) throw new Error("no webhook listener");
    const hook = `http://127.0.0.1:${port}/hooks/v1/alerts`;
    const forged = sentryDelivery("test-token-not-the-secret");
    expect((await fetch(hook, { method: "POST", ...forged })).status).toBe(401);
    const delivery = sentryDelivery(SENTRY_SECRET);
    expect((await fetch(hook, { method: "POST", ...delivery })).status).toBe(200);
    // The same delivery again is the same work item.
    expect((await fetch(hook, { method: "POST", ...delivery })).status).toBe(200);
    // Nothing but the hooks route is served there.
    expect((await fetch(`http://127.0.0.1:${port}${API_ROUTES.runs}`)).status).toBe(404);
    await teamInit(s);
    const runs = await poll(
      async () => (await owner<RunsResponse>(s, "GET", API_ROUTES.runs)).json(),
      (list) => list.length > 0,
      "a run from the webhook",
    );
    expect(runs).toHaveLength(1);
    expect(runs[0]?.workItem).toMatchObject({ title: "Checkout failed" });
    const detail = await owner<RunDetailResponse>(
      s,
      "GET",
      API_ROUTES.run.replace(":id", runs[0]?.id as string),
    );
    expect(detail.json().workItem).toMatchObject({
      repo: SLUG,
      requester: { kind: "system", id: "sentry" },
    });
    // The forged delivery got its 401 without touching the log (P2-R3b H2): only the signed one
    // is recorded, once, however often it arrived.
    const received = (await events(s)).filter((e) => e.type === "intake.event_received");
    expect(received.map((e) => (e.payload as { outcome: string }).outcome)).toEqual(["matched"]);
  }, 90_000);

  it("runs the Slack app on one Socket Mode connection, links a person on the tailnet, and serves web push", async () => {
    const socket = await fakeSocketModeServer();
    const tailnet = fakeTailnet();
    const slackCalls: string[] = [];
    try {
      const s = await setup({
        team: true,
        integrations: `    slack: { team: ${TEAM} }\n    push: { subject: "mailto:owner@example.test" }\n`,
        args: { tailnetSocket: "/fake/fn.sock", webPort: 8443 },
        rt: {
          secrets: memorySecretStore({
            "slack.app_token": "test-token-xapp-1",
            "slack.bot_token": "test-token-xoxb-1",
          }),
          serveWorkers: {
            machineKey: () => "machine:test-wave3",
            net: tailnet.net,
            dataPlane: tailnet.dataPlane,
          },
          slackWebSocket: (url) => new WebSocket(url) as never,
          transport: async (url) => {
            slackCalls.push(url.pathname);
            if (url.hostname !== "slack.com") throw new Error(`unexpected call to ${url.origin}`);
            return url.pathname.endsWith("apps.connections.open")
              ? Response.json({ ok: true, url: socket.url() })
              : Response.json({ ok: true, ts: "1.1", channel: "D001" });
          },
        },
      });
      const people = s.started.agents?.integrations;
      expect(people?.slack?.team).toBe(TEAM);
      await teamInit(s, { roles: ["requester"] });
      await until(() => socket.connections.length === 1, "Socket Mode connection", 15_000);
      const connection = socket.connections[0];
      if (!connection) throw new Error("no Socket Mode connection");
      // `/factory link` answers with a one-time code, in the acknowledgement.
      const command = slashCommand(PRIYA, "link");
      connection.send(command);
      await until(
        () => connection.received.some((r) => r.envelope_id === command.envelope_id),
        "the command's acknowledgement",
        15_000,
      );
      const ack = connection.received.find((r) => r.envelope_id === command.envelope_id);
      const code = JSON.stringify(ack).match(/([A-Z0-9]{5}-[A-Z0-9]{5})/)?.[1];
      if (!code) throw new Error(`no link code in ${JSON.stringify(ack)}`);
      // The link page, on the tailnet, as the person WhoIs names.
      const page = await tailnet.request(8443, "GET", "/link");
      expect(page.status).toBe(200);
      expect(page.text).toContain("Link your Slack account");
      const preview = await tailnet.request(8443, "POST", "/link", {
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ code }).toString(),
      });
      expect(preview.status).toBe(200);
      const confirm = preview.text.match(/name="confirm" value="([^"]+)"/)?.[1];
      if (!confirm) throw Error("missing confirmation");
      const linked = await tailnet.request(8443, "POST", "/link", {
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ confirm }).toString(),
      });
      expect(linked).toMatchObject({ status: 200, text: "Slack account linked." });
      const bound = (await events(s)).filter((e) => e.type === "user.identity_bound").at(-1);
      expect(bound?.payload).toMatchObject({
        id: "alice.chen",
        provedBy: "link",
        identity: { kind: "slack", team: TEAM, user: PRIYA },
      });
      // Not on the loopback listener, where WhoIs proves nothing.
      expect((await fetch(`${s.started.url}/link`)).status).not.toBe(200);
      // Web push: the VAPID key, to the person on the tailnet.
      const key = await tailnet.request(8443, "GET", TEAM_API_ROUTES.pushKey);
      expect(key.status).toBe(200);
      expect((JSON.parse(key.text) as PushKeyResponse).publicKey).toMatch(/^[A-Za-z0-9_-]{80,}$/);
      expect(slackCalls).toContain("/api/apps.connections.open");
      await s.started.close();
      await until(() => connection.closed, "the Socket Mode connection closed", 15_000);
    } finally {
      await socket.close();
    }
  }, 90_000);

  it("checks a run's MCP connections first, and lets it go once the team connects the server", async () => {
    const gateway = fakeMcpGateway();
    const secrets = memorySecretStore({ "intake.alerts.signing_secret": SENTRY_SECRET });
    let authorization: Awaited<ReturnType<typeof fakeMcpAuthorization>> | undefined;
    const s = await setup({
      team: true,
      profile: true,
      // MCP runs only in a Docker sandbox behind the egress gateway (P2-R3d M6).
      pool: "{ providers: [{ type: docker, isolation: container }] }",
      sources: SENTRY_SOURCE,
      integrations: MCP_INTEGRATION,
      args: { hooksPort: 0 },
      rt: {
        secrets,
        mcpGateway: gateway.runtime,
        transport: async (url, init) => {
          const answer = await authorization?.transport(url, init);
          if (!answer) throw new Error(`unexpected call to ${url.origin}`);
          return answer;
        },
      },
    });
    // The keys made on first use are kept in the credential store, never in the state directory.
    expect([...secrets.values.keys()].sort()).toEqual([
      "intake.alerts.signing_secret",
      "mcp.client_key",
      "mcp.vault_key",
    ]);
    expect(gateway.launches).toHaveLength(1);
    expect(gateway.launches[0]?.config.contents).toContain("failureMode: failClosed");
    const clientKey = await importSigningKey(
      JSON.parse(
        Buffer.from(secrets.values.get("mcp.client_key") ?? "", "base64url").toString("utf8"),
      ),
    );
    authorization = await fakeMcpAuthorization({ clientKey, actor: "bot:acme" });
    await teamInit(s);
    // The connection routes are served once, behind the owner socket's authentication.
    const listed = await owner<ConnectionsResponse>(s, "GET", TEAM_API_ROUTES.connections);
    expect(listed.status).toBe(200);
    expect(listed.json()).toEqual({
      servers: [{ name: "tracker", resource: "https://tracker.example/mcp", scopes: ["read"] }],
      connections: [],
      flows: ["browser", "device"],
    });
    // A run whose profile names the tracker waits for its connection.
    const port = s.started.agents?.hooks?.port;
    const delivery = sentryDelivery(SENTRY_SECRET);
    expect(
      (await fetch(`http://127.0.0.1:${port}/hooks/v1/alerts`, { method: "POST", ...delivery }))
        .status,
    ).toBe(200);
    const runs = await poll(
      async () => (await owner<RunsResponse>(s, "GET", API_ROUTES.runs)).json(),
      (list) => list.length > 0,
      "a run",
    );
    const runId = runs[0]?.id as string;
    const detail = () =>
      owner<RunDetailResponse>(s, "GET", API_ROUTES.run.replace(":id", runId)).then((r) =>
        r.json(),
      );
    const blocked = await poll(
      detail,
      (d) => d.run.status === "blocked",
      "the run blocked on its connection",
    );
    expect(
      blocked.events.filter((e) => e.type === "run.status_changed").at(-1)?.payload,
    ).toMatchObject({ to: "blocked", reason: "needs_connection" });
    // The team connects the server (a device flow against the fake authorization server).
    const connect = await owner(
      s,
      "POST",
      TEAM_API_ROUTES.connect
        .replace(":server", "tracker")
        .replace(":scope", "team")
        .replace(":flow", "device"),
    );
    expect(connect.status).toBe(200);
    expect(connect.text).toContain('{"connected":true}');
    expect(
      (await owner<ConnectionsResponse>(s, "GET", TEAM_API_ROUTES.connections)).json().connections,
    ).toEqual([
      {
        server: "tracker",
        resource: "https://tracker.example/mcp",
        scope: "team",
        scopes: ["read"],
        connectedAt: expect.any(String),
      },
    ]);
    // The engine was told: the run leaves its block, and its attempt waits for a worker.
    await poll(detail, (d) => d.run.status !== "blocked", "the run unblocked");
    await s.started.close();
    expect(gateway.removed()).toBe(1);
  }, 90_000);
});

/** One JSON-RPC call to the factory MCP, as a session's agent makes it (Streamable HTTP). */
async function mcpCall(s: Setup, token: string, name: string, args: Record<string, unknown>) {
  const response = await fetch(`${s.started.url}/mcp`, {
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

describe("a team's coordinator with the factory MCP", () => {
  it("lets a session claim its own run's attempt, and serves workers the blackboard", async () => {
    const s = await setup({
      team: true,
      skillCatalog: true,
      // A factory MCP session takes attempts on Docker and SSH pools (its hello says so).
      pool: "{ providers: [{ type: docker, isolation: container }] }",
      sources: SENTRY_SOURCE,
      args: { hooksPort: 0 },
      rt: { secrets: memorySecretStore({ "intake.alerts.signing_secret": SENTRY_SECRET }) },
    });
    const port = s.started.agents?.hooks?.port;
    const delivery = sentryDelivery(SENTRY_SECRET);
    expect(
      (await fetch(`http://127.0.0.1:${port}/hooks/v1/alerts`, { method: "POST", ...delivery }))
        .status,
    ).toBe(200);
    await teamInit(s);
    const runs = await poll(
      async () => (await owner<RunsResponse>(s, "GET", API_ROUTES.runs)).json(),
      (list) => list[0]?.reason === "waiting_for_agent_slot",
      "a run waiting for a worker",
    );
    const runId = runs[0]?.id as string;
    // The coordinator issues the run's session (what the gateway's upstream credential carries).
    const mcp = s.started.agents?.factoryMcp();
    if (!mcp) throw new Error("no factory MCP");
    const token = await mcp.sessions.issue({
      runId,
      scopes: [
        "work.get",
        "work.claim",
        "ask",
        "context.record",
        "propose_action",
        "resources.request",
        "context.get",
      ],
      expiresAt: Date.now() + 600_000,
    });
    const initialized = await mcp.handle(
      new Request(`${s.started.url}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "test", version: "1" },
          },
        }),
      }),
    );
    expect(await initialized.json()).toMatchObject({
      result: { serverInfo: { version: cli.version } },
    });
    expect(await mcpCall(s, token, "work.get", {})).toMatchObject({ title: "Checkout failed" });
    // The session claims the run's attempt through the dispatcher (`claimRun`).
    const claimed = (await mcpCall(s, token, "work.claim", { key: "claim-1" })) as {
      ok: boolean;
      claim: { leaseId: string; stage: { id: string } } | null;
    };
    expect(claimed).toMatchObject({ ok: true, claim: { stage: { id: "implement" } } });
    const leaseId = claimed.claim?.leaseId;
    const ask = { leaseId, key: "same", question: "Which branch?", context: SENTRY_SECRET };
    const question = (await mcpCall(s, token, "ask", ask)) as { questionId: string };
    expect(typeof question.questionId).toBe("string");
    expect(await mcpCall(s, token, "ask", ask)).toEqual(question);
    expect(await mcpCall(s, token, "context.get", { id: question.questionId })).toMatchObject({
      content: { body: JSON.stringify({ context: "[redacted]", question: ask.question }) },
    });
    expect(
      await mcpCall(s, token, "propose_action", {
        leaseId,
        key: "same",
        action: "github.comment",
        summary: "Post result",
      }),
    ).toMatchObject({ ok: true, proposalId: expect.any(String) });
    const resources = { kind: "skill", query: "review" };
    expect(await mcpCall(s, token, "resources.request", resources)).toMatchObject({
      ok: true,
      skills: [{ name: "review", text: expect.stringContaining("Inspect the patch.") }],
    });
    expect(await mcpCall(s, token, "resources.request", resources)).toEqual({
      ok: false,
      error: "policy_denied",
    });
    const detail = await owner<RunDetailResponse>(s, "GET", API_ROUTES.run.replace(":id", runId));
    expect(detail.json().events.some((e) => e.type === "lease.granted")).toBe(true);
    // The worker routes carry the dispatcher's blackboard (P2-32b): a lease that isn't this
    // worker's is refused by the dispatcher, not missing from the routes (404).
    const client = workerClient({
      transport: unixTransport({ node: "worker-probe" }),
      coordinator: { transport: "unix", socketPath: join(s.stateDir, "sync.sock") },
    });
    const read = await client.blackboard.read("worker-probe", {
      stream: `run:${runId}`,
      holder: "worker-probe",
      epoch: 1,
      generation: 1,
    });
    expect(read).toMatchObject({ ok: false, error: { code: "stale_fence" } });
  }, 90_000);
});

describe("a team's coordinator polling Linear and the relay", () => {
  it("admits a polled Linear session and a PagerDuty incident the relay kept, and has Linear's effectors", async () => {
    const pd = "pd";
    const origin = "https://relay.example.invalid";
    const accountToken = "test-token-relay-account";
    const relayStore = memoryRelayStore();
    const relay = createRelayApp({ store: relayStore, accountToken, publicOrigin: origin });
    const relayFetch = async (request: Request) => relay.app.fetch(request);
    const { endpoint, url } = await registerEndpoint(
      { origin, fetch: relayFetch },
      pd,
      accountToken,
    );
    // A PagerDuty incident the relay holds while the coordinator is away.
    const incident = JSON.stringify({
      event: {
        id: "ea100000-1234-5678-9000-000000000039",
        event_type: "incident.triggered",
        resource_type: "incident",
        occurred_at: new Date().toISOString(),
        data: {
          id: "PTEST39",
          type: "incident",
          title: "Checkout latency",
          html_url: "https://pagerduty.example/incidents/PTEST39",
          service: { id: "PTEST02", type: "service_reference" },
        },
      },
    });
    const pdSecret = "test-token-pagerduty-signing";
    const signature = createHmac("sha256", pdSecret).update(incident).digest("hex");
    expect(
      (
        await relay.app.fetch(
          new Request(url, {
            method: "POST",
            body: incident,
            headers: {
              "content-type": "application/json",
              "x-pagerduty-signature": `v1=${signature}`,
            },
          }),
        )
      ).status,
    ).toBe(200);
    // Linear: one session the app is assigned once its requester is in the directory (the loops
    // poll once at start, before that).
    let session: typeof graphqlSession | undefined;
    const linearCalls: string[] = [];
    const s = await setup({
      team: true,
      linear: true,
      sources: `      - id: linear_app
        type: linear.agent_session_created
        filter: { repo: ${SLUG} }
        workflow: acme.triage
      - id: ${pd}
        type: pagerduty.incident_triggered
        filter: { repo: ${SLUG} }
        workflow: acme.triage
`,
      integrations: `    linear: { source: linear_app, organization: ${organizationId}, app_user: ${appUserId}, poll: true }
    relay: { origin: ${origin}, endpoints: { ${pd}: ${endpoint.endpointId} } }
`,
      rt: {
        secrets: memorySecretStore({
          "linear.token": "test-token-linear-app",
          [`intake.${pd}.signing_secret`]: pdSecret,
          // The PEM in base64 on one line, as a Keychain prompt takes it.
          [`relay.${pd}.private_key`]: Buffer.from(endpoint.privateKey).toString("base64"),
        }),
        relayFetch,
        linearEndpoint: "http://127.0.0.1:9/graphql",
        transport: async (target, init) => {
          if (target.href !== "http://127.0.0.1:9/graphql")
            throw new Error(`unexpected call to ${target.origin}`);
          const { query } = JSON.parse(String(init.body)) as { query: string };
          linearCalls.push(
            `${new Headers(init.headers).get("authorization")} ${query.split("(")[0]}`,
          );
          return Response.json({
            data: {
              viewer: { id: appUserId, app: true },
              organization: { id: organizationId },
              ...(query.includes("PollSessions")
                ? { agentSessions: page(session ? [session] : []) }
                : { agentActivities: page([]) }),
            },
          });
        },
      },
    });
    await teamInit(s);
    const added = await owner(s, "POST", TEAM_API_ROUTES.users, {
      kind: "add_user",
      user: {
        id: "avery.dev",
        roles: ["requester"],
        identities: [{ kind: "linear", organization: organizationId, user: person.id }],
      },
    });
    expect(added.status).toBe(202);
    session = {
      ...graphqlSession,
      id: "50000000-0000-4000-8000-000000000039",
      createdAt: new Date(Date.now() - 1000).toISOString(),
    };
    await s.started.agents?.pollOnce();
    const runs = await poll(
      async () => (await owner<RunsResponse>(s, "GET", API_ROUTES.runs)).json(),
      (list) => list.length === 2,
      "a run from Linear and one from the relay",
    );
    expect(runs.map((r) => r.workItem.title).sort()).toEqual([
      "Checkout latency",
      "Fix the keyboard shortcut",
    ]);
    // Linear was asked with the token from the credential store.
    expect(linearCalls.some((c) => c.includes("test-token-linear-app"))).toBe(true);
    // The relay was acknowledged once the incident's intake committed.
    expect(relayStore.pull(endpoint.endpointId, 0, Date.now()).deliveries).toEqual([]);
  }, 90_000);
});

describe("solo factory up with MCP", () => {
  it("connects an empty solo vault through the CLI and binds the unblocked attempt to its lease", async () => {
    const gateway = fakeMcpGateway();
    const secrets = memorySecretStore({
      "intake.alerts.signing_secret": SENTRY_SECRET,
    });
    let authorization: Awaited<ReturnType<typeof fakeMcpAuthorization>> | undefined;
    // What the Docker provider was given, and asked to create.
    let resolve: ResolveSandboxSecret | undefined;
    let mcpGateway: unknown;
    const created: SandboxSpec[] = [];
    const tokens: (string | undefined)[] = [];
    const s = await setup({
      profile: true,
      sources: SENTRY_SOURCE,
      integrations: MCP_INTEGRATION,
      pool: "{ providers: [{ type: docker, isolation: container }] }",
      args: { hooksPort: 0, devUnsafeLocalSandbox: false },
      rt: {
        secrets,
        mcpGateway: gateway.runtime,
        transport: async (url, init) => {
          const answer = await authorization?.transport(url, init);
          if (!answer) throw new Error(`unexpected call to ${url.origin}`);
          return answer;
        },
        gateway: dockerGatewaySandboxes({
          hasImage: () => true,
          dockerUp: () => true,
          provider: (resolver, mcp) => {
            resolve = resolver;
            mcpGateway = mcp;
            return {
              id: "sf-p2-39-fake-docker",
              capabilities: () => ({
                ...noCapabilities,
                egressControl: true,
                secretInjection: true,
              }),
              list: async () => [],
              async create(spec) {
                created.push(spec);
                const binding = spec.secretBindings?.find((b) => b.name.startsWith("mcp:"));
                tokens.push(binding && (await resolver(binding)));
                throw new SandboxError("unavailable", "the fake Docker makes no box");
              },
            };
          },
        }),
        harnesses: () => ({
          "claude-code": async () => ({
            ok: false,
            error: { code: "unreachable", message: "no box is made" },
          }),
        }),
      },
    });
    const port = s.started.agents?.hooks?.port;
    const delivery = sentryDelivery(SENTRY_SECRET);
    expect(
      (await fetch(`http://127.0.0.1:${port}/hooks/v1/alerts`, { method: "POST", ...delivery }))
        .status,
    ).toBe(200);
    const blocked = await poll(
      async () =>
        (await (await fetch(`${s.started.url}${API_ROUTES.runs}`)).json()) as RunsResponse,
      (runs) => runs.some((run) => run.blocked?.reason === "needs_connection"),
      "the solo run blocked on its connection",
    );
    expect(blocked).toHaveLength(1);
    expect(created).toHaveLength(0);
    const clientKey = await importSigningKey(
      JSON.parse(
        Buffer.from(secrets.values.get("mcp.client_key") ?? "", "base64url").toString("utf8"),
      ),
    );
    authorization = await fakeMcpAuthorization({ clientKey, actor: "bot:acme" });
    const messages: string[] = [];
    const say = (message: string) => messages.push(message);
    expect(
      await connectCommand(
        { server: "tracker", device: true, team: false, port: s.started.port },
        join(s.stateDir, "owner.sock"),
        say,
        say,
      ),
    ).toBe(0);
    expect(messages).toContain("Connected tracker.");
    await poll(
      async () => created.length,
      (n) => n > 0,
      "an attempt asking the Docker provider for its box",
    );
    // The provider has the MCP gateway's TLS identity, and the box a binding for its lease.
    expect(mcpGateway).toMatchObject({ serverName: "gateway.factory.internal" });
    const binding = created[0]?.secretBindings?.find((b) => b.name.startsWith("mcp:"));
    expect(binding?.host).toMatch(/^gateway\.factory\.internal:\d+$/);
    const network = created[0]?.network;
    expect(network?.mode === "allowlist" && network.allow).toContain(binding?.host);
    // The lease's run token, while the attempt ran; never in the box's spec.
    expect(tokens[0]).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/);
    expect(JSON.stringify(created[0])).not.toContain(tokens[0] as string);
    // The attempt ended (the box was refused), and its binding with it.
    if (!binding || !resolve) throw new Error("no binding");
    const resolver = resolve;
    await poll(
      async () => resolver(binding),
      (t) => t === undefined,
      "the binding closed",
    );
  }, 90_000);
});
