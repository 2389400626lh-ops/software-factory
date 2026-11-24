import type { EventStore } from "@agentrail/store";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { engine, tick } from "../src/index.ts";
import { type Backend, backends, pgUrl, withStores } from "./stores.ts";
import { command, toy } from "./toy.ts";

async function scenario(store: EventStore, stream: number[]) {
  let now = 100;
  const app = engine(store, "local", toy, () => now);
  let emitted = 0;
  for (const [i, n] of stream.entries()) {
    const cmd = command(String(i), n);
    expect(await app.handle(cmd)).toEqual(await app.handle(cmd));
    if (n !== 0) emitted++;
  }
  const delivered = new Map<string, number>();
  let calls = 0;
  const deliver = async ({ key }: { key: string }) => {
    calls++;
    const receipt = delivered.get(key);
    if (receipt !== undefined) return receipt;
    delivered.set(key, delivered.size + 1);
    throw new Error("lost reply after commit at receiver");
  };
  expect(await app.fireTimer()).toBe(false);
  for (let i = 0; i < emitted; i++) expect((await app.dispatch(deliver, 10)).status).toBe("retry");
  now = 200;
  for (let i = 0; i < emitted; i++) {
    expect((await app.dispatch(deliver)).status).toBe("recorded");
    expect(await app.fireTimer()).toBe(true);
  }
  expect((await app.dispatch(deliver)).status).toBe("idle");
  expect(await app.fireTimer()).toBe(false);
  expect(calls).toBe(2 * emitted);
  expect(delivered.size).toBe(emitted);
  const before = await app.history();
  expect(before.length).toBe(3 * emitted);
  for (const e of before) expect(await app.ingest(e)).toEqual({ ok: true, inserted: false });
  expect(await app.history()).toEqual(before);
  const live = await app.projections();
  expect(await app.replay()).toEqual({ matches: true, rebuilt: live });
  return live;
}
async function run(kind: Backend, stream: number[]) {
  return withStores(kind, async (open) => {
    const store = await open();
    try {
      return await scenario(store, stream);
    } finally {
      await store.close();
    }
  });
}

it(`random command streams replay, deduplicate and survive lost effect replies on ${backends.join(" and ")}`, async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.integer({ min: -20, max: 20 }), { maxLength: 14 }),
      async (values) => {
        const sqlite = await run("sqlite", values);
        if (pgUrl) expect(await run("postgres", values)).toEqual(sqlite);
      },
    ),
    { numRuns: 24, examples: [[[1, 0, -2, 4, 6]]], seed: 20261124 },
  );
}, 60000);

for (const backend of backends)
  describe(backend, () => {
    it("ingests peer ranges once without scheduling replica work; local HLC advances on receipt", async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.integer({ min: 1, max: 99 }), { minLength: 2, maxLength: 10 }),
          async (values) => {
            await withStores(backend, async (open) => {
              const db = await open();
              try {
                const app = engine(db, "receiver", toy, () => 1);
                let hlc: string | undefined;
                for (const [i, value] of values.entries()) {
                  hlc = tick("sender", 100, hlc);
                  const event = {
                    stream: "counter",
                    seq: i + 1,
                    id: `sender:${i + 1}`,
                    node: "sender",
                    actor: { kind: "system", component: "test" },
                    hlc,
                    type: "toy.add",
                    typeVersion: 1,
                    payload: value,
                    occurredAt: new Date(100).toISOString(),
                  };
                  expect(await app.ingest(event)).toEqual({ ok: true, inserted: true });
                  expect(await app.ingest(event)).toEqual({ ok: true, inserted: false });
                  expect(await app.ingest({ ...event, payload: 0 })).toEqual({
                    ok: false,
                    error: "id-conflict",
                  });
                }
                expect(
                  await app.ingest({ ...(await app.history())[0], seq: 99, id: "sender:99" }),
                ).toEqual({ ok: false, error: "sequence-gap" });
                expect((await app.dispatch(async () => null)).status).toBe("idle");
                expect((await app.projections()).total).toBe(values.reduce((a, b) => a + b, 0));
                await app.handle(command("local", 1));
                expect(((await app.history()).at(-1)?.hlc ?? "") > (hlc ?? "")).toBe(true);
                expect((await app.replay()).matches).toBe(true);
              } finally {
                await db.close();
              }
            });
          },
        ),
        { numRuns: 8 },
      );
    }, 30000);
    it("serializes racing claims, expiry, renewal, promotion and command retries", async () => {
      await withStores(backend, async (open) => {
        const db = await open();
        const other = backend === "postgres" ? await open() : db;
        try {
          let now = 100;
          const a = engine(db, "a", toy, () => now);
          const b = engine(other, "a", toy, () => now);
          const [one, two] = await Promise.all([
            a.leases.claim("counter", "x", 10),
            b.leases.claim("counter", "y", 10),
          ]);
          const win = one.ok ? one : two;
          if (!win.ok) throw Error("no claim won");
          expect(Number(one.ok) + Number(two.ok)).toBe(1);
          expect((await a.leases.renew(win.lease, 20)).ok).toBe(true);
          expect((await b.handle(command("bad", 1))).ok).toBe(false);
          now = 120;
          expect((await a.handle(command("late", 1), win.lease)).ok).toBe(false);
          now = 110;
          expect((await a.handle(command("rewound", 1), win.lease)).ok).toBe(false);
          const next = await b.leases.claim("counter", win.lease.holder, 20);
          if (!next.ok) throw Error("reclaim failed");
          expect(next.lease.epoch).toBeGreaterThan(win.lease.epoch);
          expect((await a.leases.renew(win.lease, 20)).ok).toBe(false);
          expect((await a.handle(command("late", 1), win.lease)).ok).toBe(false);
          const cmd = command("ok", 2);
          expect(await Promise.all([a.handle(cmd, next.lease), b.handle(cmd, next.lease)])).toEqual(
            [
              { ok: true, ids: ["a:1"] },
              { ok: true, ids: ["a:1"] },
            ],
          );
          expect(await a.handle({ ...cmd, body: 1 }, next.lease)).toEqual({
            ok: false,
            error: "key-conflict",
          });
          await b.leases.promote();
          expect((await a.handle(command("oldgen", 1), next.lease)).ok).toBe(false);
          expect((await a.history()).length).toBe(1);
          now = 200;
          expect((await Promise.all([a.fireTimer(), b.fireTimer()])).sort()).toEqual([false, true]);
        } finally {
          if (other !== db) await other.close();
          await db.close();
        }
      });
    });
    it("records one result if visibility expires while delivery is still running", async () => {
      await withStores(backend, async (open) => {
        const db = await open();
        let unblock: () => void = () => {};
        try {
          let now = 100;
          const app = engine(db, "a", toy, () => now);
          await app.handle(command("send", 1));
          let started: () => void = () => {};
          const invoked = new Promise<void>((resolve) => {
            started = resolve;
          });
          const pause = new Promise<void>((resolve) => {
            unblock = resolve;
          });
          const slow = app.dispatch(async ({ key }) => {
            started();
            await pause;
            return key;
          }, 10);
          await invoked;
          expect((await app.dispatch(async () => null)).status).toBe("idle");
          now = 110;
          expect((await app.dispatch(async ({ key }) => key)).status).toBe("recorded");
          unblock();
          expect((await slow).status).toBe("already-recorded");
          expect((await app.history()).map((e) => e.type)).toEqual(["toy.add", "effect.succeeded"]);
          await db.transaction((tx) => tx.put("projection", "total", "42"));
          const { rebuilt, matches } = await app.replay();
          expect(matches).toBe(false);
          expect(rebuilt.total).toBe(1);
        } finally {
          unblock();
          await db.close();
        }
      });
    });
    it("rolls back the whole command on an intent key collision", async () => {
      await withStores(backend, async (open) => {
        const db = await open();
        try {
          const app = engine(db, "a", {
            ...toy,
            decide: () => [1, 2].map((payload) => ({ type: "toy.add", typeVersion: 1, payload })),
            intents: () => ({
              effects: [{ key: "duplicate", request: null }],
              timers: [
                {
                  key: "once",
                  due: 0,
                  event: { type: "toy.alarm", typeVersion: 1, payload: null },
                },
              ],
            }),
          });
          const cmd = command("retry", 1);
          await expect(app.handle(cmd)).rejects.toThrow();
          expect(await app.history()).toEqual([]);
          expect(await app.projections()).toEqual({ total: 0, trail: [] });
          expect(await app.fireTimer()).toBe(false);
          expect((await app.dispatch(async () => null)).status).toBe("idle");
          expect(await engine(db, "a", toy).handle(cmd)).toEqual({ ok: true, ids: ["a:1"] });
        } finally {
          await db.close();
        }
      });
    });
  });
