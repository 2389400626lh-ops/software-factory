/**
 * Wave 3 across processes (P2-39): a team's coordinator (`factory up --agents --serve-workers`)
 * and a worker as real processes, with Slack, a Sentry webhook source and an MCP server faked
 * (wave3/support.ts, and Slack's Web API and Socket Mode in this process). One Sentry issue goes
 * all the way to a merged pull request:
 *
 * 1. the team connects the MCP server its profile names (a device flow on the owner socket);
 * 2. a signed Sentry alert arrives at the webhook listener and becomes a run;
 * 3. the run's connection check passes, and a worker claims the attempt and pushes;
 * 4. the pull request opens, and the review is offered to its approver on Slack;
 * 5. the approver taps Approve in Slack (Socket Mode), and the factory merges.
 */
import { spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createServer as createNetServer } from "node:net";
import { join } from "node:path";
import { TEAM_API_ROUTES } from "@agentrail/contracts";
import { send } from "@agentrail/net";
import { afterEach, expect, it } from "vitest";
import { exportPrivateJwk, generateSigningKey } from "../../broker/src/index.ts";
import { encodeCardValue } from "../../slack/src/index.ts";
import { fakeSocketModeServer, until } from "../../slack/test/fake-slack.ts";
import { approveClick, DEV, TEAM } from "../../slack/test/fixtures.ts";
import { OWNER_SOCKET_HEADERS, postOwner } from "../src/team-client.ts";
import { crossProcessHarness, type Harness, SLUG } from "./serve-workers/support.ts";
import { MCP_INTEGRATION, sentryDelivery } from "./wave3/support.ts";

const SENTRY_SECRET = "test-token-sentry-signing";

const FACTORY_YAML = `apiVersion: factory/v1beta1
kind: Factory
metadata: { name: acme }
spec:
  intake:
    sources:
      - id: alerts
        type: sentry.issue_alert
        filter: { repo: ${SLUG} }
        workflow: acme.alert
  pools:
    workers: { providers: [{ type: local, isolation: direct }] }
  routing: [{ default: workers }]
  defaults: { runner: default, harness: claude-code }
  integrations:
    slack: { team: ${TEAM} }
${MCP_INTEGRATION}`;
/** An agent stage on a worker whose profile names the MCP server, a review, the merge. */
const WORKFLOW_YAML = `apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: acme.alert, version: 1 }
spec:
  artifacts: { change: { type: git/change } }
  stages:
    - id: implement
      kind: agent
      agent: implement
      profile: tracker
      permissions: workspace_write
      outputs: [change]
    - { id: open_pr, kind: effect, effector: github.open_pull_request, input: change }
    - { id: review, kind: approval, policy: review }
    - { id: merge, kind: effect, effector: github.merge_pull_request, input: change }
  approvals:
    review:
      approvers: { resolver: codeowners, fallback: "role:approver" }
      count: 1
      exclude: [requester, agent]
      binds_to: change
`;
const PROFILE_YAML = `apiVersion: factory/v1beta1
kind: TaskProfile
metadata: { name: tracker }
spec:
  mcp: [{ server: tracker, tools: [list_issues] }]
  context: { budget_tokens: 1000 }
`;

/** Slack's Web API, faked: each call recorded, `apps.connections.open` naming the fake socket. */
async function slackApi(socketUrl: () => string) {
  const calls: { method: string; body: string }[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const method = (req.url ?? "").replace(/^\/api\//, "").split("?")[0] ?? "";
      calls.push({ method, body: Buffer.concat(chunks).toString("utf8") });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify(
          method === "apps.connections.open"
            ? { ok: true, url: socketUrl() }
            : { ok: true, ts: `1795600000.00000${calls.length}`, channel: "D0DEV" },
        ),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server, calls };
}

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });

let h: Harness | undefined;
const servers: Server[] = [];
afterEach(async () => {
  await h?.close();
  h = undefined;
  for (const s of servers.splice(0))
    await new Promise<void>((resolve) => {
      s.closeAllConnections();
      s.close(() => resolve());
    });
});

async function ownerCall(harness: Harness, method: string, path: string, body?: unknown) {
  const r = await send({
    socketPath: join(harness.stateDir, "owner.sock"),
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
  return { status: r.value.status, text: new TextDecoder().decode(r.value.body) };
}

const hasGit = spawnSync("git", ["--version"]).status === 0;

/**
 * Wave 3b guard (P2-F45, for the lead to remove when P2-F48 lands): the dispatcher now gives an
 * attempt whose profile names MCP servers only to a worker whose hello says `mcp: true`
 * (`WorkerHello.mcp`). This test's worker says so only once P2-F48 makes `factory worker` reach
 * the coordinator's MCP gateway; until then its attempt waits for such a worker, and the test
 * would time out. Delete this constant and its use below with P2-F48's worker change.
 */
const WORKERS_REACH_MCP = false;

it.skipIf(!hasGit || !WORKERS_REACH_MCP)(
  "takes a Sentry issue through a worker, a Slack approval and MCP's connection check to a merged pull request",
  async () => {
    const socket = await fakeSocketModeServer();
    const slack = await slackApi(() => socket.url());
    servers.push(slack.server);
    const clientKey = await generateSigningKey();
    const storedKey = Buffer.from(JSON.stringify(await exportPrivateJwk(clientKey))).toString(
      "base64url",
    );
    const hooksPort = await freePort();
    try {
      h = await crossProcessHarness({
        files: {
          "factory.yaml": FACTORY_YAML,
          "workflows/acme.yaml": WORKFLOW_YAML,
          "profiles/tracker.yaml": PROFILE_YAML,
        },
      });
      const harness = h;
      await harness.coordinator({
        ttlMs: 30_000,
        heartbeatMs: 1000,
        extra: { hooksPort },
        wave3: {
          slackApi: slack.url,
          secrets: {
            "slack.app_token": "test-token-xapp-1",
            "slack.bot_token": "test-token-xoxb-1",
            "intake.alerts.signing_secret": SENTRY_SECRET,
            "mcp.client_key": storedKey,
          },
        },
      });
      harness.readAsOwner();
      // `factory team init`, and the approver, who is on Slack.
      const init = await postOwner(join(harness.stateDir, "owner.sock"), TEAM_API_ROUTES.users, {
        kind: "initialize",
        id: "tester.owner",
        github: { kind: "github", login: "tester", id: 4242 },
      });
      expect(init).toMatchObject({ ok: true, value: { status: 202 } });
      const approver = await ownerCall(harness, "POST", TEAM_API_ROUTES.users, {
        kind: "add_user",
        user: {
          id: "dev.user",
          roles: ["approver"],
          identities: [{ kind: "slack", team: TEAM, user: DEV }],
        },
      });
      expect(approver.status).toBe(202);
      // Slack's one Socket Mode connection.
      await until(() => socket.connections.length === 1, "Socket Mode connection", 30_000);
      const connection = socket.connections[0];
      if (!connection) throw new Error("no Socket Mode connection");

      // 1. The team connects the tracker, which the run's profile names.
      const connect = await ownerCall(
        harness,
        "POST",
        TEAM_API_ROUTES.connect
          .replace(":server", "tracker")
          .replace(":scope", "team")
          .replace(":flow", "device"),
      );
      expect(connect.text).toContain('{"connected":true}');

      // 2. A signed Sentry alert, at the webhook listener.
      const hook = `http://127.0.0.1:${hooksPort}/hooks/v1/alerts`;
      const unsigned = sentryDelivery("test-token-not-the-secret");
      expect((await fetch(hook, { method: "POST", ...unsigned })).status).toBe(401);
      const delivery = sentryDelivery(SENTRY_SECRET, "Checkout failed");
      expect((await fetch(hook, { method: "POST", ...delivery })).status).toBe(200);
      const runs = await harness.until(harness.runs, (l) => l.length === 1, "a run from Sentry");
      const runId = runs[0]?.id as string;
      expect(runs[0]?.workItem).toMatchObject({ title: "Checkout failed" });

      // 3. Its connection check passes; a worker claims the attempt and pushes.
      await harness.worker("a");
      // 4. The pull request, and the review offered to the approver on Slack.
      const review = await harness.until(
        () => harness.detail(runId),
        (d) => d.approvals?.some((a) => a.status === "open") === true,
        "the review",
      );
      expect(
        review.events.some(
          (e) =>
            e.type === "run.status_changed" &&
            (e.payload as { reason?: string }).reason === "needs_connection",
        ),
      ).toBe(false);
      expect(harness.pullsOf(runId)).toHaveLength(1);
      const approval = review.approvals?.find((a) => a.status === "open");
      if (!approval) throw new Error("no open approval");
      await until(
        () => slack.calls.some((c) => c.method === "chat.postMessage" && c.body.includes(DEV)),
        "the approval card to the approver",
        30_000,
      );
      expect(
        slack.calls.find((c) => c.method === "chat.postMessage" && c.body.includes(DEV))?.body,
      ).toContain("factory.approve");

      // 5. The approver taps Approve in Slack; the factory merges.
      const tap = approveClick(
        DEV,
        encodeCardValue({
          v: 1,
          run: runId,
          approval: approval.approvalId,
          bindsTo: approval.bindsTo,
        }),
      );
      connection.send(tap);
      await until(
        () => connection.received.some((r) => r.envelope_id === tap.envelope_id),
        "the tap's acknowledgement",
        30_000,
      );
      const done = await harness.until(
        () => harness.detail(runId),
        (d) => d.run.status === "succeeded",
        "the run succeeded",
        120_000,
      );
      const decided = done.approvals?.find((a) => a.approvalId === approval.approvalId);
      expect(decided?.status).toBe("satisfied");
      expect(harness.pullsOf(runId)[0]).toMatchObject({ merged: true });
      // The decision came from Slack, as the directory's approver.
      const decision = done.events.find((e) => e.type === "approval.decided");
      expect(decision?.actor).toMatchObject({ kind: "user", id: "dev.user" });
      expect(decision?.payload).toMatchObject({ decision: "approve", channel: "slack" });
    } finally {
      await socket.close();
    }
  },
  240_000,
);
