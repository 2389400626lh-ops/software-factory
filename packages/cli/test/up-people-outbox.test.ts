import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { soloDirectory } from "@agentrail/directory";
import { type Notification, runWebhookDelivery } from "@agentrail/notify";
import { coreSource, memorySource, toEvents } from "@agentrail/server";
import { afterEach, expect, it } from "vitest";
import { owner, setup } from "../../workflow/test/fixture.ts";
import { type PeopleOptions, wirePeople } from "../src/up-people.ts";
import { peopleOutbox } from "../src/up-people-outbox.ts";
import { directoryNow } from "../src/up-serve-workers.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function fixture() {
  const stateDir = mkdtempSync(join(tmpdir(), "sf-p2-f61-"));
  dirs.push(stateDir);
  const t = await setup();
  const source = await coreSource(t.store, { owner });
  const calls = new Map<string, string[]>();
  const options: PeopleOptions = {
    stateDir,
    owner,
    webBaseUrl: "https://factory.example.test",
    source,
    directory: directoryNow(t.store, owner),
    coordinator: t.coordinator,
    onWarning: () => {},
    transport: async (url, init) => {
      const rows = calls.get(url.pathname) ?? [];
      rows.push(new Headers(init.headers).get("webhook-id") ?? "");
      calls.set(url.pathname, rows);
      return new Response(null, { status: 204 });
    },
  };
  let seq = 0;
  async function run(sync = true) {
    const id = await t.submit({ dedupeKey: String(++seq) });
    await t.drain();
    if (sync) await source.sync();
    return t.events(id);
  }
  function open(ids: string[], backfill = false) {
    return wirePeople({
      ...options,
      backfill,
      webhooks: ids.map((id) => ({
        id,
        url: `https://hook.example.test/${id}`,
        secret: new TextEncoder().encode("test-token-webhook"),
      })),
    });
  }
  return { run, calls, open, path: join(stateDir, "people-outbox.json") };
}

it("starts each destination at registration and backfills only a newly opted-in destination", async () => {
  const { run, calls, open } = await fixture();
  const history: Awaited<ReturnType<typeof run>> = [];
  for (let i = 0; i < 25; i++) history.push(...(await run(false)));
  const first = await open(["one"]);
  await first.start();
  await first.poll();
  expect(calls.size).toBe(0);
  const ids = (dest: string, events: typeof history) =>
    events.flatMap((e) => runWebhookDelivery(dest, e)?.id ?? []);
  const live = await run();
  await first.poll();
  expect(calls.get("/one")).toEqual(ids("one", live));
  await first.stop();
  calls.clear();
  const offline = await run();
  const second = await open(["one", "two"]);
  await second.poll();
  expect(calls.get("/one")).toEqual(ids("one", offline));
  expect(calls.has("/two")).toBe(false);
  calls.clear();
  const next = await run();
  await second.poll();
  for (const id of ["one", "two"]) expect(calls.get(`/${id}`)).toEqual(ids(id, next));
  await second.stop();
  calls.clear();
  const third = await open(["one", "two", "three"], true);
  await third.poll();
  expect([...calls.keys()]).toEqual(["/three"]);
  expect(calls.get("/three")).toEqual(ids("three", [...history, ...live, ...offline, ...next]));
  await third.stop();
}, 60_000);

it("bounds legacy dead letters and keeps checkpoint state in memory between polls", async () => {
  const { path, open } = await fixture();
  const deadLetters = Array.from({ length: 300 }, (_, i) => ({
    destination: "one",
    delivery: { id: String(i), body: "{}" },
    attempts: 1,
    firstAttemptAt: i,
    failedAt: i,
    error: { code: "test" },
  }));
  const pending = [
    {
      job: { kind: "webhook", destination: "removed", delivery: { id: "msg_last", body: "{}" } },
      attempt: 0,
      due: 0,
    },
  ];
  writeFileSync(path, JSON.stringify({ active: {}, pending, deadLetters }));
  const p = await open(["one"]);
  await p.poll();
  const state = JSON.parse(readFileSync(path, "utf8"));
  expect(state.deadLetters).toHaveLength(256);
  expect(state.discardedDeadLetters).toBe(45);
  expect(state.deadLetters.slice(0, -1)).toEqual(deadLetters.slice(state.discardedDeadLetters));
  expect(state.deadLetters.at(-1).delivery.id).toBe("msg_last");
  writeFileSync(path, "unreadable sentinel");
  await p.poll();
  await p.stop();
});

it("routes SRE and restricted-child approvals with keyed opaque refs, durable dedup and role-checked resolution (H3)", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "sf-p4-h3-outbox-"));
  dirs.push(stateDir);
  const outboxPath = join(stateDir, "people-outbox.json");
  const now = 1_700_000_000_000;
  const h = (c: string) => `sha256:${c.repeat(64)}`;
  const actor = { kind: "system" as const, component: "coordinator" };
  const events = toEvents(
    [
      {
        stream: "work_item:w_sre1",
        type: "work_item.created",
        at: now,
        payload: {
          workItem: {
            id: "w_sre1",
            title: "SECRET checkout outage",
            domain: "sre",
            source: { type: "pagerduty.incident_triggered", externalId: "pd-1" },
            requester: owner,
            createdAt: new Date(now).toISOString(),
          },
        },
      },
      {
        stream: "run:r_sre1",
        type: "run.created",
        at: now + 1,
        payload: {
          runId: "r_sre1",
          workItemId: "w_sre1",
          template: { name: "sre.investigate", version: 3, digest: h("a") },
          configDigest: h("1"),
          initiator: owner,
        },
      },
      {
        stream: "run:r_sre1",
        type: "approval.requested",
        at: now + 2,
        payload: {
          runId: "r_sre1",
          stage: { id: "approve", attempt: 1 },
          approvalId: "appr_sre_1",
          policy: "oncall_fast",
          bindsTo: [{ name: "mitigation_plan", hash: h("2") }],
          quorum: [{ group: "oncall", required: 1, eligible: [owner] }],
          excluded: [],
        },
      },
      {
        stream: "run:r_sre1",
        type: "run.status_changed",
        at: now + 2,
        payload: {
          runId: "r_sre1",
          from: "running",
          to: "awaiting_approval",
          reason: "approval",
          waiting: { owner, deadline: new Date(now + 3600_000).toISOString() },
        },
      },
      {
        stream: "run:r_child1",
        type: "run.created",
        at: now + 3,
        payload: {
          runId: "r_child1",
          workItemId: "w_sre1",
          template: { name: "web.issue-to-pr", version: 1, digest: h("b") },
          configDigest: h("3"),
          initiator: owner,
          inputs: [
            {
              name: "reproduction",
              type: "sre/reproduction_v1",
              schemaDigest: h("7"),
              hash: h("4"),
              sourceHash: h("5"),
              sizeBytes: 32,
              classification: "restricted",
              secretScan: {
                result: "pass",
                evidenceHash: h("8"),
              },
              sanitizationApprovalId: "appr_rel",
            },
          ],
        },
      },
      {
        stream: "run:r_child1",
        type: "approval.requested",
        at: now + 4,
        payload: {
          runId: "r_child1",
          stage: { id: "review", attempt: 1 },
          approvalId: "appr_child_1",
          policy: "review",
          bindsTo: [{ name: "change", hash: h("6") }],
          quorum: [{ group: "reviewers", required: 1, eligible: [owner] }],
          excluded: [],
        },
      },
      {
        stream: "run:r_child1",
        type: "run.status_changed",
        at: now + 4,
        payload: {
          runId: "r_child1",
          from: "running",
          to: "awaiting_approval",
          reason: "approval",
          waiting: { owner, deadline: new Date(now + 3600_000).toISOString() },
        },
      },
    ].map((f) => ({ ...f, typeVersion: 1, actor })) as Parameters<typeof toEvents>[0],
  );

  const source = memorySource(events, { owner });
  const delivered: Notification[] = [];
  const startOutbox = () =>
    peopleOutbox({
      path: outboxPath,
      backfill: true,
      source,
      owner,
      directory: () => soloDirectory(owner),
      routes: [{ channels: ["web_push"] }],
      webhooks: new Map(),
      now: () => now,
      warn: () => {},
      async notify({ notification }) {
        delivered.push(notification);
        return { ok: true };
      },
    });

  const first = await startOutbox();
  await first.poll();
  await first.stop();

  // Both SRE parent AND restricted web.issue-to-pr child were routed with opaque refs and no real runId.
  expect(delivered).toHaveLength(2);
  for (const n of delivered) {
    expect(n.runId).toBe("opaque");
    expect(n.ref).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(n.itemId).toBe(n.ref);
    expect(JSON.stringify(n)).not.toContain("r_sre1");
    expect(JSON.stringify(n)).not.toContain("r_child1");
    expect(JSON.stringify(n)).not.toContain("SECRET");
  }

  // Reopening from persisted state deduplicates durably (zero duplicate deliveries) and resolves refs under role check.
  const second = await startOutbox();
  await second.poll();
  expect(delivered).toHaveLength(2);

  const refs = delivered.map((n) => n.ref!);
  const resolved = await Promise.all(
    refs.map((ref) => second.resolveOpaqueRef(ref, async () => ({ read: true, restricted: true }))),
  );
  expect(resolved.map((r) => r?.runId).sort()).toEqual(["r_child1", "r_sre1"]);
  // Non-restricted caller cannot resolve either opaque reference.
  for (const ref of refs) {
    expect(
      await second.resolveOpaqueRef(ref, async () => ({ read: true, restricted: false })),
    ).toBeUndefined();
  }
  await second.stop();
});
