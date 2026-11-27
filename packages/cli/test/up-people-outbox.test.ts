import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWebhookDelivery } from "@agentrail/notify";
import { coreSource } from "@agentrail/server";
import { afterEach, expect, it } from "vitest";
import { owner, setup } from "../../workflow/test/fixture.ts";
import { type PeopleOptions, wirePeople } from "../src/up-people.ts";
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
