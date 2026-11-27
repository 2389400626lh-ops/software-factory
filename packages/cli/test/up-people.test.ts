// Synthetic Slack and GitHub deliveries following Slack Socket Mode and GitHub REST pull reviews.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TeamCommand } from "@agentrail/directory";
import type { NotificationTransport } from "@agentrail/notify";
import { blobPolicies, coreSource } from "@agentrail/server";
import { encodeCardValue } from "@agentrail/slack";
import { afterEach, expect, it } from "vitest";
import { receiver } from "../../notify/test/push-fixture.ts";
import { fakeSocketModeServer, until } from "../../slack/test/fake-slack.ts";
import {
  appMention,
  approveClick,
  DEV,
  PRIYA,
  slashCommand,
  TEAM,
} from "../../slack/test/fixtures.ts";
import { setup } from "../../workflow/test/fixture.ts";
import { type PeopleOptions, peopleDirectoryDomain, wirePeople } from "../src/up-people.ts";
import { createReviewBridge } from "../src/up-reviews.ts";
import { directoryNow, teamDirectory } from "../src/up-serve-workers.ts";

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { force: true, recursive: true });
});
const author = { kind: "user", id: "priya.user" } as const;
const reviewer = { kind: "user", id: "dev.user" } as const;
const github = { kind: "github", login: "reviewer", id: 98 } as const;
const tailnet = { kind: "tailnet", login: "priya@example.test", id: "123" } as const;
const slackId = { kind: "slack", team: TEAM, user: PRIYA } as const;
const admin = { kind: "user", id: "admin.user" } as const;
const origin = "https://factory.example.test";

async function fixture() {
  const stateDir = mkdtempSync(join(tmpdir(), "sf-p2-31-"));
  directories.push(stateDir);
  const t = await setup({
    engine: { directory: { ...teamDirectory, domain: peopleDirectoryDomain() } },
    docs: [
      {
        file: ".factory/workflows/people.yaml",
        data: {
          apiVersion: "factory/v1beta1",
          kind: "WorkflowTemplate",
          metadata: { name: "people", version: 1 },
          extends: "dev.issue-to-pr@1",
          spec: {
            approvals: {
              review: {
                approvers: { resolver: "codeowners", fallback: "role:approver" },
              },
            },
          },
        },
      },
    ],
  });
  let n = 0;
  async function manage(body: TeamCommand) {
    expect(
      (
        await t.engine.core.handle({
          key: `dir${++n}`,
          stream: "directory",
          actor: admin,
          body: { ...body, authenticatedBy: { kind: "owner_socket" } },
        })
      ).ok,
    ).toBe(true);
  }
  await manage({
    kind: "initialize",
    id: admin.id,
    github: { kind: "github", login: "admin", id: 1 },
  });
  await manage({
    kind: "add_user",
    user: { id: author.id, roles: ["approver", "requester"], identities: [tailnet] },
  });
  await manage({
    kind: "add_user",
    user: { id: reviewer.id, roles: ["approver"], identities: [github, { ...slackId, user: DEV }] },
  });
  const policies = blobPolicies(t.blobs);
  const source = await coreSource(t.store, { owner: admin, policies });
  const directory = directoryNow(t.store, admin);
  const posts: { url: URL; request: RequestInit }[] = [];
  const transport: NotificationTransport = async (url, request) => {
    posts.push({ url, request });
    return Response.json({ ok: true, ts: "1.1", channel: "D001" });
  };
  const opts: PeopleOptions = {
    stateDir,
    webBaseUrl: origin,
    owner: admin,
    source,
    policies,
    directory,
    coordinator: t.coordinator,
    slack: {
      appToken: "test-token-app",
      botToken: "test-token-bot",
      team: TEAM,
      intake: { sources: [] },
      webSocket: () => {
        throw Error("Unexpected socket");
      },
      writeLink: (cmd) => t.engine.core.handle(cmd),
    },
    now: () => t.clock.now,
    transport,
    onWarning: () => {},
  };
  const submit = async () => {
    const id = await t.submit({ workflow: "people", requester: author });
    await t.drain();
    await source.sync();
    return id;
  };
  return { opts, t, manage, source, directory, posts, submit };
}
function redeem(people: Awaited<ReturnType<typeof wirePeople>>, code: string) {
  if (!people.link) throw Error("missing link route");
  return people.link(
    new Request(`${origin}/link`, {
      method: "POST",
      headers: { origin },
      body: new URLSearchParams({ code }),
    }),
    { actor: author, proof: tailnet },
  );
}
async function issue(people: Awaited<ReturnType<typeof wirePeople>>) {
  const answer = await people.slack?.handle(slashCommand(PRIYA, "link"), Date.now());
  const code =
    answer?.ack && String(answer.payload?.text).match(/\*([A-Z0-9]{5}-[A-Z0-9]{5})\*/)?.[1];
  if (!code) throw Error("missing Slack code");
  return code;
}

it("persists single-use Slack codes and failed redemptions, and records a self-binding", async () => {
  const { opts, t, directory } = await fixture();
  const p = await wirePeople(opts);
  const code = await issue(p);
  expect(readFileSync(join(opts.stateDir, "slack-links.json"), "utf8")).not.toContain(code);
  const reopened = await wirePeople(opts);
  for (let i = 0; i < 5; i++) expect((await redeem(reopened, "invalid")).status).toBe(400);
  expect((await redeem(await wirePeople(opts), code)).status).toBe(429);
  t.clock.now += 601000;
  const next = await issue(reopened);
  const recovered = await wirePeople(opts);
  expect((await redeem(recovered, code)).status).toBe(400);
  expect((await redeem(recovered, next)).status).toBe(200);
  expect((await directory()).resolve(slackId)).toEqual(author);
  expect((await redeem(recovered, next)).status).toBe(400);
  expect(
    (await t.events()).filter((e) => e.type === "user.identity_bound").at(-1)?.payload,
  ).toMatchObject({ id: author.id, provedBy: "link", identity: slackId });
});

it("excludes the web requester on all three channels after their Slack identity moves", async () => {
  const { opts, t, manage, submit, source, directory, posts } = await fixture();
  const people = await wirePeople(opts);
  expect((await redeem(people, await issue(people))).status).toBe(200);
  const run = await submit();
  const detail = await source.getRun(run);
  const approval = detail?.approvals?.at(-1);
  if (!approval) throw Error("missing approval");
  const { approvalId, bindsTo } = approval;
  const action = { kind: "decide", decision: "approve", approvalId, bindsTo } as const;
  const own = await t.coordinator.act(run, action, author, "own-web", {
    channel: "web",
    authenticatedBy: tailnet,
  });
  expect(own).toMatchObject({ ok: false, error: { code: "separation_of_duties" } });
  await manage({ kind: "unbind_identity", id: author.id, identity: slackId });
  await manage({ kind: "bind_identity", id: reviewer.id, identity: slackId });
  const head = (await t.view(run)).artifacts.change?.git?.commit;
  const warnings: string[] = [];
  const review = {
    id: 42,
    state: "APPROVED",
    commit_id: head,
    user: { login: github.login, id: github.id, type: "User" },
  };
  const poller = createReviewBridge({
    runs: t.engine,
    get: async (path) => Response.json(path.includes("/comments?") ? [] : [review]),
    coordinator: t.coordinator,
    directory,
    onWarning: (msg) => warnings.push(msg),
  });
  expect(await poller.poll()).toBe(0);
  expect(warnings.join(" ")).toMatch(/separation of duties|excluded/i);
  const value = encodeCardValue({ v: 1, run, approval: approvalId, bindsTo });
  await people.slack?.handle(approveClick(PRIYA, value), t.clock.now);
  await people.slack?.idle();
  expect(posts.at(-1)?.request.body).toMatch(/separation of duties|excluded/i);
  expect((await t.view(run)).approvals[approvalId]?.decisions).toHaveLength(0);
  // An independent approver's tap can close the same approval.
  await manage({ kind: "bind_identity", id: admin.id, identity: { ...slackId, user: "UADMIN" } });
  await people.slack?.handle(approveClick("UADMIN", value), t.clock.now);
  await people.slack?.idle();
  expect(posts.at(-1)?.url.pathname).toBe("/api/chat.update");
  expect(posts.at(-1)?.request.body).toContain("Approved by");
});

it("restarts pending Slack, encrypted push and signed webhook deliveries with the same webhook ids", async () => {
  const { opts, t, submit } = await fixture();
  const run = await submit();
  const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const calls: { host: string; id: string | null; body: RequestInit["body"] }[] = [];
  let healthy = false;
  const options: PeopleOptions = {
    ...opts,
    push: {
      subject: "mailto:test@example.test",
      privateKey: await crypto.subtle.exportKey("jwk", keys.privateKey),
    },
    routes: [{ kinds: ["approval"], channels: ["web_push", "slack"] }],
    webhooks: [
      { id: "test", endpoint: "https://hook.example.test/run", secret: new Uint8Array(32).fill(1) },
    ],
    transport: async (url, init) => {
      calls.push({
        host: url.host,
        id: new Headers(init.headers).get("webhook-id"),
        body: init.body,
      });
      return healthy
        ? Response.json({ ok: true, channel: "D001", ts: "1.1" })
        : new Response(null, { status: 503 });
    },
  };
  const first = await wirePeople(options);
  await first.push?.subscriptions.put(reviewer.id, {
    endpoint: "https://push.example.test/sub",
    keys: receiver,
  });
  await Promise.all([first.poll(), first.poll()]);
  const before = calls.splice(0);
  expect(new Set(before.map((c) => c.host))).toEqual(
    new Set(["slack.com", "push.example.test", "hook.example.test"]),
  );
  const webhooks = before.filter((c) => c.id);
  const events = await t.events(run);
  expect(webhooks).toHaveLength(
    events.filter((e) => e.type === "run.created" || e.type === "run.status_changed").length,
  );
  const reopened = await wirePeople(options);
  expect(reopened.push?.vapid.publicKey).toBe(first.push?.vapid.publicKey);
  await reopened.poll();
  expect(calls).toHaveLength(0);
  t.clock.now += 1001;
  healthy = true;
  await reopened.poll();
  expect(calls.filter((c) => c.id)).toEqual(webhooks);
  expect(calls.find((c) => c.host === "slack.com")?.body).toContain("factory.approve");
  expect(calls.find((c) => c.host === "push.example.test")?.body).toBeInstanceOf(Uint8Array);
  calls.length = 0;
  await (await wirePeople(options)).poll();
  expect(calls).toHaveLength(0);
});

it("uses one Socket Mode connection for mentions, slash commands and card taps", async () => {
  const { opts, manage, t, posts } = await fixture();
  await manage({ kind: "bind_identity", id: author.id, identity: slackId });
  const socket = await fakeSocketModeServer();
  if (!opts.slack) throw Error("missing Slack configuration");
  const people = await wirePeople({
    ...opts,
    slack: {
      ...opts.slack,
      webSocket: (url) => new WebSocket(url),
      intake: {
        sources: [
          {
            id: "cmd",
            type: "slack.command",
            workflow: "people",
            filter: { repo: "acme/app", command: "/factory" },
          },
          {
            id: "mention",
            type: "slack.app_mention",
            workflow: "people",
            filter: { repo: "acme/app" },
          },
        ],
      },
    },
    transport: (url, request) =>
      url.pathname.endsWith("apps.connections.open")
        ? Promise.resolve(Response.json({ ok: true, url: socket.url() }))
        : opts.transport(url, request),
  });
  try {
    await people.start();
    await until(() => socket.connections.length === 1, "Socket Mode connection", 15_000);
    const connection = socket.connections[0];
    if (!connection) throw Error("missing socket");
    const tap = approveClick(
      PRIYA,
      encodeCardValue({
        v: 1,
        run: "closed",
        approval: "approval",
        bindsTo: [{ name: "change", hash: `sha256:${"0".repeat(64)}` }],
      }),
    );
    for (const envelope of [
      appMention(PRIYA, "fix the parser"),
      slashCommand(PRIYA, "fix the wrapper"),
      tap,
    ]) {
      connection.send(envelope);
      await until(
        () => connection.received.some((r) => r.envelope_id === envelope.envelope_id),
        "acknowledgement",
        15_000,
      );
    }
    expect(socket.connections).toHaveLength(1);
    expect(posts.at(-1)?.request.body).toContain("no longer waiting");
    const records = (await t.events())
      .filter((e) => e.type === "intake.event_received")
      .map((e) => [e.payload.sourceId, e.payload.outcome]);
    expect(records).toEqual([
      ["cmd", "ignored"],
      ["mention", "matched"],
      ["cmd", "matched"],
      ["mention", "ignored"],
    ]);
  } finally {
    await people.stop();
    await socket.close();
  }
}, 60_000);
