// P0-14a review of P0-02 (packages/core, packages/store). Findings: docs/reviews/p0-14a-core.md.
import type { EventStore } from "@agentrail/store";
import { expect, it } from "vitest";
import { type Domain, engine } from "../../src/index.ts";
import { backends, withStores } from "../stores.ts";
import { command, toy } from "../toy.ts";

for (const backend of backends) {
  async function withStore<T>(work: (db: EventStore) => Promise<T>) {
    return withStores(backend, async (open) => {
      const db = await open();
      try {
        return await work(db);
      } finally {
        await db.close();
      }
    });
  }
  const peerEvent = (hlc: string) => ({
    id: "peer:1",
    node: "peer",
    seq: 1,
    hlc,
    type: "toy.add",
    typeVersion: 1,
    stream: "counter",
    actor: { kind: "system", component: "peer" },
    occurredAt: new Date(100).toISOString(),
    payload: 1,
  });

  // REVIEW P0-14a: CORE-01
  // A lease row is never removed and `permits` rejects every unfenced command on a stream that
  // has one. So after a worker has leased `run:x` once, the coordinator can never again commit
  // lease_expired, a requester's cancel or an approver's approve to that stream through
  // `handle`, not even after the lease has lapsed and nobody holds it.
  it("CORE-01: a stream that was leased once still accepts coordinator commands when no lease is held", () =>
    withStore(async (db) => {
      let now = 100;
      const app = engine(db, "a", toy, () => now);
      expect((await app.leases.claim("counter", "worker-1", 10)).ok).toBe(true);
      now = 10_000; // the worker is long gone
      expect(await app.handle(command("coordinator-cancel", 1))).toEqual({
        ok: true,
        ids: ["a:1"],
      });
    }));

  // REVIEW P0-14a: CORE-02
  // `clock/lease-time` keeps the highest wall time ever seen. One too-high reading (wrong RTC at
  // boot, a VM resume, a second coordinator with a fast clock) freezes lease time at that value
  // until the real clock catches up: leases granted meanwhile never expire.
  it("CORE-02: a lease still expires after its TTL when the clock stepped forward and was corrected", () =>
    withStore(async (db) => {
      let now = 100;
      const app = engine(db, "a", toy, () => now);
      const first = await app.leases.claim("counter", "x", 10);
      if (!first.ok) throw Error("claim failed");
      now = 1_000_000_000_000; // a single bad reading, observed by any lease operation
      expect((await app.leases.renew(first.lease, 10)).ok).toBe(false);
      now = 200; // corrected
      expect((await app.leases.claim("counter", "y", 10)).ok).toBe(true);
      now = 60_200; // y died a minute ago, 6000 TTLs
      expect((await app.leases.claim("counter", "z", 10)).ok).toBe(true);
    }));

  // REVIEW P0-14a: CORE-03
  // A timer's fact is validated only when it fires. If it is rejected then (a domain bug, or a
  // validator tightened by a deploy while the timer was pending), `fireTimer` throws, the row
  // stays first in the queue, and no later timer in the store ever fires.
  it("CORE-03: one timer whose fact is rejected does not stop every later timer", () =>
    withStore(async (db) => {
      let now = 100;
      const domain: Domain<number, { total: number; trail: string[] }> = {
        ...toy,
        intents(e) {
          if (e.type !== "toy.add") return {};
          const bad = e.payload === 1;
          return {
            timers: [
              {
                key: `${bad ? "bad" : "good"}-${e.id}`,
                due: bad ? 150 : 200,
                event: { type: bad ? "toy.unknown" : "toy.alarm", typeVersion: 1, payload: null },
              },
            ],
          };
        },
      };
      const app = engine(db, "a", domain, () => now);
      // Either reject the bad timer here, at enqueue, or skip it when it fires.
      await app.handle(command("schedules-bad-timer", 1)).catch(() => undefined);
      await app.handle(command("schedules-good-timer", 2));
      now = 1000;
      for (let i = 0; i < 5; i++) await app.fireTimer().catch(() => false);
      expect((await app.history()).map((e) => e.type)).toContain("toy.alarm");
    }));

  // REVIEW P0-14a: CORE-04
  // `ingest` accepts any structurally valid peer clock and makes it the local watermark. One
  // event at the top of the HLC range leaves no value above it, so every later local write
  // (commands, timers, effect results) throws "HLC exhausted" for good.
  it("CORE-04: a peer clock at the top of the HLC range cannot stop local writes", () =>
    withStore(async (db) => {
      const app = engine(db, "a", toy, () => 100);
      const ingested = await app.ingest(peerEvent("8640000000000000-9999999999-peer"), "peer");
      // Either refuse a clock this far from local time, or keep working after accepting it.
      if (ingested.ok) expect((await app.handle(command("after", 1))).ok).toBe(true);
    }));

  // REVIEW P0-14a: CORE-05
  // `encode` calls -0 lossy, but JSON.parse("-0") is -0, so a receiver that returns a parsed
  // HTTP body containing -0 (or an object with an undefined field) cannot have its success
  // recorded. The result transaction throws after the external call, and the call repeats on
  // every visibility window with no limit.
  it("CORE-05: an effect whose result is valid JSON is delivered once and recorded", () =>
    withStore(async (db) => {
      let now = 100;
      const app = engine(db, "a", toy, () => now);
      await app.handle(command("send", 1));
      let calls = 0;
      for (let i = 0; i < 3; i++) {
        now += 60_000;
        await app
          .dispatch(async () => {
            calls++;
            return JSON.parse('{"delta":-0}');
          })
          .catch(() => undefined);
      }
      expect(calls).toBe(1);
      expect((await app.history()).map((e) => e.type)).toEqual(["toy.add", "effect.succeeded"]);
    }));
  // REVIEW P0-14a: CORE-05
  it("CORE-05: a command body parsed from JSON text is handled, not thrown", () =>
    withStore(async (db) => {
      const app = engine(db, "a", toy);
      expect(await app.handle(command("zero", JSON.parse("-0")))).toEqual({ ok: true, ids: [] });
    }));

  // REVIEW P0-14a: CORE-06
  // New effects are all enqueued with due = 0 and claimed in (due, key) order, so delivery
  // order is the string order of the keys, not the order of the events that caused them.
  it("CORE-06: effects are delivered in the order their events were committed", () =>
    withStore(async (db) => {
      const app = engine(db, "a", toy, () => 100);
      for (let i = 1; i <= 11; i++) await app.handle(command(`k${i}`, 1));
      const order: string[] = [];
      for (let i = 1; i <= 11; i++)
        await app.dispatch(async ({ key }) => {
          order.push(key);
          return null;
        });
      expect(order).toEqual(Array.from({ length: 11 }, (_, i) => `send-a:${i + 1}`));
    }));

  // REVIEW P0-14a: CORE-07
  // A projection is one JSON value. `append` parses and rewrites every projection in full for
  // every event, so the cost of one event grows with everything the store has ever held. The
  // run adapter keeps all runs in one projection. Measured in bytes written, not time.
  it(
    "CORE-07: the bytes written for one event do not grow with the number of other streams",
    () =>
      withStore(async (db) => {
        let written = 0;
        const counting: EventStore = {
          close: () => db.close(),
          transaction: (work) =>
            db.transaction((tx) =>
              work({
                ...tx,
                put(bucket, key, value) {
                  if (bucket === "projection") written += value.length;
                  return tx.put(bucket, key, value);
                },
              }),
            ),
        };
        const perStream: Domain<null, { counts: number }> = {
          accepts: (e) => e.type === "count.added" && e.typeVersion === 1,
          projections: {
            counts: {
              perStream: true,
              initial: 0,
              reduce: (counts) => counts + 1,
            },
          },
          decide: () => [{ type: "count.added", typeVersion: 1, payload: null }],
        };
        const app = engine(counting, "a", perStream, () => 100);
        const add = (key: string, stream: string) =>
          app.handle({ key, stream, actor: { kind: "system", component: "test" }, body: null });
        await add("first", "run:0");
        written = 0;
        await add("small", "run:0");
        const small = written;
        for (let i = 1; i <= 1000; i++) await add(`fill-${i}`, `run:${i}`);
        written = 0;
        await add("large", "run:0");
        expect(written).toBeLessThan(small * 10);
      }),
    60000,
  );
}
