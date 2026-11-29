// Synthetic Sentry delivery, Slack socket and worker run following ADR-0014 and ADR-0015.
import { execFile } from "node:child_process";
import { once } from "node:events";
import { readdir, readFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { type LoginCodeResponse, TEAM_API_ROUTES } from "@agentrail/contracts";
import { expect, it } from "vitest";
import { appUserId, organizationId } from "../../linear/test/fixtures/linear.ts";
import { canary, matches } from "../../redteam/test/exit-credentials-canary.ts";
import {
  APP_TOKEN,
  BOT_TOKEN,
  fakeSocketModeServer,
  fakeWebApi,
} from "../../slack/test/fake-slack.ts";
import { TEAM } from "../../slack/test/fixtures.ts";
import { type ReplicaStarted, startReplica } from "../src/replica.ts";
import { postOwner } from "../src/team-client.ts";
import { crossProcessHarness, SLUG } from "./serve-workers/support.ts";
import { sentryDelivery } from "./wave3/support.ts";

const factory = `apiVersion: factory/v1beta1
kind: Factory
metadata: { name: acme }
spec:
  intake:
    sources:
      - { id: alerts, type: sentry.issue_alert, filter: { repo: ${SLUG} }, workflow: acme.remote }
      - { id: pager, type: pagerduty.incident_triggered, filter: { repo: ${SLUG} }, workflow: acme.remote }
      - { id: linear_app, type: linear.agent_session_created, filter: { repo: ${SLUG} }, workflow: acme.remote }
  pools: { workers: { providers: [{ type: local, isolation: direct }] } }
  routing: [{ default: workers }]
  defaults: { runner: default, harness: claude-code }
  integrations:
    slack: { team: ${TEAM} }
    linear: { source: linear_app, organization: ${organizationId}, app_user: ${appUserId} }
`;

// The receiver is owned by the coordinator child; it needs a port before that child starts.
async function availablePort() {
  const reservation = createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const address = reservation.address();
  await new Promise<void>((done) => reservation.close(() => done()));
  if (!address || typeof address === "string") throw Error("no local TCP port");
  return address.port;
}

it("keeps provisioned credentials out of the running worker, its state, the replica and run detail", async () => {
  const modelKey = "test-token-anthropic";
  const forgeKey = "test-token-forge";
  const forgeAuth: boolean[] = [];
  const h = await crossProcessHarness({
    interceptForge: (next) => async (url, init) => {
      forgeAuth.push(new Headers(init.headers).get("authorization") === `Bearer ${forgeKey}`);
      return next(url, init);
    },
    shortPaths: true,
    files: {
      "factory.yaml": factory,
      "workflows/acme.yaml": `apiVersion: factory/v1beta1
kind: WorkflowTemplate
metadata: { name: acme.remote, version: 1 }
spec:
  artifacts: { change: { type: git/change } }
  stages:
    - { id: implement, kind: agent, agent: implement, permissions: workspace_write, outputs: [change] }
`,
    },
  });
  const socket = await fakeSocketModeServer();
  const slack = await fakeWebApi(socket.url);
  let replica: ReplicaStarted | undefined;
  const stored = {
    "intake.alerts.signing_secret": canary("sentry"),
    "intake.pager.signing_secret": canary("pager"),
    "intake.linear_app.signing_secret": canary("linear-sign"),
    "linear.token": canary("linear"),
    "slack.app_token": APP_TOKEN,
    "slack.bot_token": BOT_TOKEN,
  };
  const secrets = new Map(Object.entries(stored));
  secrets.set("model provider", modelKey);
  secrets.set("forge API", forgeKey);
  // The fake Git RPC strips the credential. The Docker case uses a Git server that verifies it.
  const modelAuth: boolean[] = [];
  const model = createHttpServer((req, res) => {
    modelAuth.push(req.headers["x-api-key"] === modelKey);
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "msg_exit",
          content: [],
          usage: { input_tokens: 3, output_tokens: 2 },
        }),
      );
    });
  });
  try {
    model.listen(0, "127.0.0.1");
    await once(model, "listening");
    const address = model.address();
    if (!address || typeof address === "string") throw Error("no model receiver port");
    const hooksPort = await availablePort();
    const coord = await h.coordinator({
      modelUpstream: `http://127.0.0.1:${address.port}`,
      ttlMs: 30_000,
      heartbeatMs: 2000,
      extra: { hooksPort },
      wave3: { secrets: stored, slackApi: new URL(slack.baseUrl).origin },
    });
    const ownerSocket = join(h.stateDir, "owner.sock");
    const init = await postOwner(ownerSocket, TEAM_API_ROUTES.users, {
      kind: "initialize",
      id: "tester.owner",
      github: { kind: "github", login: "tester", id: 4242 },
    });
    expect(init.ok && init.value.status).toBe(202);
    h.readAsOwner();
    const login = await postOwner(ownerSocket, TEAM_API_ROUTES.loginCode, {});
    if (!login.ok || login.value.status !== 200) throw Error("could not issue a fixture login");
    const { code, url } = login.value.body as LoginCodeResponse;
    const exchange = await fetch(url, { redirect: "manual" });
    expect(exchange.status).toBe(303);
    const cookie = exchange.headers.get("set-cookie")?.match(/^factory_owner=([^;]+)/)?.[1];
    if (!cookie) throw Error("no owner cookie");
    secrets.set("login code", code);
    secrets.set("owner cookie", cookie);

    const hook = `http://127.0.0.1:${hooksPort}/hooks/v1/alerts`;
    const title = "Correct the addition";
    const delivery = sentryDelivery(stored["intake.alerts.signing_secret"], title);
    expect((await fetch(hook, { method: "POST", ...delivery })).status).toBe(200);
    const runs = await h.until(
      h.runs,
      (rows) => rows.some((r) => r.workItem.title === title),
      "a signed Sentry work item",
    );
    const run = runs.find((r) => r.workItem.title === title)?.id;
    if (!run) throw Error("no run");
    const worker = await h.worker("exit52", "wait");
    await worker.waitFor(
      (l) => l.event === "session" && l.runId === run,
      "the worker holding its own git session",
    );
    expect(
      worker.lines.some((l) => l.event === "model" && l.runId === run && l.status === 200),
    ).toBe(true);

    // Inspect only our fixture children and report match labels rather than their arguments.
    if (process.platform === "darwin" || process.platform === "linux") {
      for (const [child, script] of [
        [worker.child, "worker-proc.ts"],
        [coord.child, "coordinator-proc.ts"],
      ] as const) {
        const pid = child.pid;
        if (!pid) throw Error(`no running ${script} PID`);
        const [argv, env] =
          process.platform === "linux"
            ? await Promise.all([
                readFile(`/proc/${pid}/cmdline`),
                readFile(`/proc/${pid}/environ`),
              ])
            : await Promise.all(
                [["-ww"], ["-Eww"]].map(async (flags) =>
                  Buffer.from(
                    (
                      await promisify(execFile)("ps", [
                        ...flags,
                        "-p",
                        String(pid),
                        "-o",
                        "command=",
                      ])
                    ).stdout,
                  ),
                ),
              );
        expect(argv?.includes(script)).toBe(true);
        expect(matches(argv ?? "", secrets), script).toEqual([]);
        if (script === "worker-proc.ts") {
          expect(env?.includes("PATH=")).toBe(true);
          expect(matches(env ?? "", secrets)).toEqual([]);
        }
      }
    }
    await h.release(run);
    const done = await h.until(
      () => h.detail(run),
      (d) => ["succeeded", "failed", "blocked"].includes(d.run.status),
      "the completed run",
    );
    expect(done.run.status).toBe("succeeded");
    expect(modelAuth, "fake model saw the coordinator's key").toContain(true);
    expect(forgeAuth, "fake forge API saw the coordinator's bearer").toContain(true);
    const replicaDir = join(h.dir, "replica");
    const sqlite = (
      process.versions.bun
        ? await import("@agentrail/store/sqlite-bun")
        : await import("@agentrail/store/sqlite-node")
    ).open;
    const opened = await startReplica(
      {
        coordinator: { transport: "unix", socketPath: h.socket },
        stateDir: replicaDir,
        node: "local-replica",
        rebuild: false,
        port: 0,
      },
      {
        cwd: h.dir,
        out: () => {},
        err: () => {},
        stop: new Promise(() => {}),
        sqlite,
        waitMs: 200,
      },
    );
    if (!opened.ok) throw Error(opened.message);
    replica = opened.started;
    await h.until(
      async () =>
        (await opened.started.log.core().projections(`run:${run}`)).run as
          | { status?: string }
          | undefined,
      (r) => r?.status === "succeeded",
      "the completed run in the replica",
    );
    await replica.close();
    replica = undefined;
    for (const root of [join(h.dir, "worker-exit52"), replicaDir]) {
      const files = (await readdir(root, { recursive: true, withFileTypes: true })).filter((e) =>
        e.isFile(),
      );
      expect(files.length).toBeGreaterThan(0);
      for (const f of files)
        expect(matches(await readFile(join(f.parentPath, f.name)), secrets), f.name).toEqual([]);
    }
    expect(
      slack.callsTo("apps.connections.open").some((c) => c.authorization === `Bearer ${APP_TOKEN}`),
    ).toBe(true);
    for (const sink of [
      JSON.stringify(done),
      coord.output(),
      worker.output(),
      JSON.stringify(slack.calls.map((c) => c.body)),
    ])
      expect(matches(sink, secrets)).toEqual([]);
  } finally {
    await replica?.close();
    await h.close();
    model.closeAllConnections();
    await new Promise<void>((done) => model.close(() => done()));
    await slack.close();
    await socket.close();
  }
}, 180_000);
