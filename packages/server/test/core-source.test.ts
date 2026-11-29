import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_ROUTES, validate } from "@agentrail/contracts";
import { engine } from "@agentrail/core";
import { openSqlite } from "@agentrail/store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CatalogFact, coreSource, createApp, demoData, memorySource } from "../src/index.ts";
import { NOW, OWNER, PORT, readFrames } from "./helpers.ts";

// The test picks the SQLite driver for its runtime (ADR-0007); each import is lazy.
const sqliteOpen = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sf-p1-05-core-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const demo = () => demoData(NOW, OWNER);
const keyed = <T>(facts: T[], prefix: string) =>
  facts.map((f, i) => ({ ...f, key: `${prefix}:${i}` }));
/** Read models without the parts that depend on event ids. */
const strip = (value: unknown) =>
  JSON.parse(JSON.stringify(value), (k, v) =>
    k === "id" && /:\d+$/.test(v) ? "<id>" : k === "hlc" || k === "node" ? undefined : v,
  );

describe("coreSource over a SQLite event log", () => {
  it("appends catalog facts through the engine and projects them like the in-memory source", async () => {
    const store = await openSqlite(sqliteOpen, ":memory:");
    try {
      const source = await coreSource(store, { owner: OWNER, node: "demo" });
      const { seed } = demo();
      const ids = await source.append(keyed(seed, "demo"));
      expect(ids).toHaveLength(seed.length);
      expect(ids[0]).toBe("demo:1");
      const history = await store.transaction((tx) => tx.history());
      for (const e of history) expect(validate("Event", e).ok).toBe(true);
      // The same events in a memory source give the same read models.
      const memory = memorySource(history as never, { owner: OWNER });
      expect(await source.listRuns()).toEqual(await memory.listRuns());
      expect(await source.inbox()).toEqual(await memory.inbox());
      expect(await source.getRun("r_demo913")).toEqual(await memory.getRun("r_demo913"));
      // Recorded times are the facts' own times, not the time of the append.
      expect(history[0]?.occurredAt).toBe(new Date(seed[0]?.at ?? 0).toISOString());
      await source.close();
    } finally {
      await store.close();
    }
  });

  it("is idempotent per command key", async () => {
    const store = await openSqlite(sqliteOpen, ":memory:");
    try {
      const source = await coreSource(store, { owner: OWNER });
      const facts = keyed(demo().seed.slice(0, 10), "k");
      const first = await source.append(facts);
      const again = await source.append(facts);
      expect(again).toEqual(first);
      expect((await store.transaction((tx) => tx.history())).length).toBe(10);
      await source.close();
    } finally {
      await store.close();
    }
  });

  it("reports the code and key when different facts reuse a key", async () => {
    const store = await openSqlite(sqliteOpen, ":memory:");
    try {
      const source = await coreSource(store, { owner: OWNER });
      const [fact, other] = demo().seed as [CatalogFact, CatalogFact, ...CatalogFact[]];
      const key = "same-key";
      await source.append([{ ...fact, key }]);
      await expect(source.append([{ ...other, key }])).rejects.toMatchObject({
        code: "key-conflict",
        key,
        message: `append ${key}: key-conflict`,
      });
      expect((await store.transaction((tx) => tx.history())).length).toBe(1);
      await source.close();
    } finally {
      await store.close();
    }
  });

  it("refuses a fact that is not a valid catalog event", async () => {
    const store = await openSqlite(sqliteOpen, ":memory:");
    try {
      const source = await coreSource(store, { owner: OWNER });
      const fact = demo().seed[0] as CatalogFact;
      await expect(
        source.append([{ ...fact, payload: { nope: true }, key: "bad" }]),
      ).rejects.toThrow();
      expect((await store.transaction((tx) => tx.history())).length).toBe(0);
      await source.close();
    } finally {
      await store.close();
    }
  });

  // Reopening replays the whole file: allow seconds, not the default 5 s, on a loaded runner.
  it("rebuilds the read models from the file at reopen", async () => {
    const path = join(dir, "factory.sqlite");
    const { seed } = demo();
    let before: unknown;
    {
      const store = await openSqlite(sqliteOpen, path);
      const source = await coreSource(store, { owner: OWNER });
      await source.append(keyed(seed, "demo"));
      before = await source.getRun("r_demo913");
      await source.close();
      await store.close();
    }
    const store = await openSqlite(sqliteOpen, path);
    try {
      const source = await coreSource(store, { owner: OWNER });
      expect(await source.getRun("r_demo913")).toEqual(before);
      await source.close();
    } finally {
      await store.close();
    }
  }, 30_000);

  it("picks up events another writer appended to the same store, on sync and on poll", async () => {
    const store = await openSqlite(sqliteOpen, ":memory:");
    try {
      const source = await coreSource(store, { owner: OWNER, pollMs: 20 });
      const other = engine(
        store,
        "worker",
        {
          projections: {},
          decide: (c: { body: { type: string; typeVersion: number; payload: never } }) => [c.body],
          accepts: (e: unknown) => validate("Event", e).ok,
        } as never,
        () => NOW,
      );
      const [workItem, run] = demo().seed;
      for (const [i, fact] of [workItem, run].entries()) {
        const f = fact as NonNullable<typeof fact>;
        const result = await other.handle({
          key: `w:${i}`,
          stream: f.stream,
          actor: f.actor,
          body: { type: f.type, typeVersion: 1, payload: f.payload },
        } as never);
        expect(result.ok).toBe(true);
      }
      const deadline = Date.now() + 1000;
      while ((await source.listRuns()).length === 0 && Date.now() < deadline)
        await new Promise((r) => setTimeout(r, 10));
      const created = (run as NonNullable<typeof run>).payload as { runId: string };
      expect((await source.listRuns()).map((r) => r.id)).toEqual([created.runId]);
      await source.close();
    } finally {
      await store.close();
    }
  });

  it("streams appends over SSE", async () => {
    const store = await openSqlite(sqliteOpen, ":memory:");
    try {
      const source = await coreSource(store, { owner: OWNER });
      const { seed, live } = demo();
      await source.append(keyed(seed, "demo"));
      const api = createApp({ source, version: "t", me: OWNER, port: () => PORT });
      const head = await source.head();
      const res = await api.fetch(
        new Request(`http://127.0.0.1:${PORT}${API_ROUTES.events}`, {
          headers: { host: `127.0.0.1:${PORT}`, "last-event-id": head as string },
        }),
      );
      const reading = readFrames(res.body as ReadableStream<Uint8Array>, live.length);
      await source.append(keyed(live, "live"));
      const got = await reading;
      expect(got.events.map((e) => e.data.type)).toEqual(live.map((f) => f.type));
      expect(strip(got.events.map((e) => e.data.payload))).toEqual(
        strip(live.map((f) => f.payload)),
      );
      api.closeStreams();
      await source.close();
    } finally {
      await store.close();
    }
  });
});

it("the server writer shares the workflow coordinator's bound core identity", async () => {
  const store = await openSqlite(sqliteOpen, ":memory:");
  try {
    const identity = { coordinator: "factory", key: "test-key-factory" };
    const options = { node: "local", identity };
    const writer = await coreSource(store, options);
    await writer.append(keyed(demo().seed.slice(0, 1), "first"));
    const same = await coreSource(store, options);
    await same.append(keyed(demo().seed.slice(1, 2), "second"));
    const other = await coreSource(store, {
      ...options,
      identity: { ...identity, key: "test-key-other" },
    });
    await expect(other.append(keyed(demo().seed.slice(2, 3), "other"))).rejects.toThrow(
      "not-authority",
    );
    const app = createApp({ source: same, me: OWNER, port: () => PORT, version: "test" });
    const req = new Request(`http://localhost:${PORT}/api/v0/owner/snapshot`, {
      headers: { host: `localhost:${PORT}` },
    });
    expect((await app.fetch(req)).status).toBe(404);
    expect(await (await app.fetchOn("owner_socket")(req)).json()).toEqual(await same.snapshot());
    expect((await same.snapshot()).events).toHaveLength(2);
  } finally {
    await store.close();
  }
});
