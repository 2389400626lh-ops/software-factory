/**
 * Leases never shorten (P2-F27): a renewal or a confirmation never moves a live lease's expiry
 * earlier, under the same holder and fence. A replayed claim confirms the lease it holds by
 * reading it in one transaction, and a renewal with less time than the lease has left keeps
 * the later expiry.
 */
import type { StoreTransaction } from "@agentrail/store";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { engine } from "../src/index.ts";
import { backends, withStores } from "./stores.ts";
import { command, toy } from "./toy.ts";

for (const backend of backends) {
  describe(`leases on ${backend}`, () => {
    // Property tests: dozens of engines each, so on Postgres they need more than 5 s (P2-F81).
    it("never moves a live lease's expiry earlier, whatever ttl a renewal asks for", async () => {
      await withStores(backend, async (open) => {
        const db = await open();
        try {
          let now = 0;
          let sequence = 0;
          const app = engine(db, "local", toy, () => now);
          await fc.assert(
            fc.asyncProperty(
              fc.array(fc.tuple(fc.nat(5), fc.integer({ min: 1, max: 60 })), {
                minLength: 1,
                maxLength: 24,
              }),
              async (steps) => {
                const stream = `s-${sequence++}`;
                now = 100;
                const first = await app.leases.claim(stream, "worker", 60);
                if (!first.ok) throw new Error("claim failed");
                let expires = first.lease.expires;
                for (const [wait, ttl] of steps) {
                  now += wait;
                  const r = await app.leases.renew(first.lease, ttl);
                  if (now >= expires) {
                    expect(r.ok).toBe(false);
                    break;
                  }
                  if (!r.ok) throw new Error(`renewal refused: ${r.error}`);
                  expect(r.lease.expires).toBe(Math.max(expires, now + ttl));
                  expires = r.lease.expires;
                  const read = await app.leases.confirm(first.lease);
                  expect(read).toEqual({ ok: true, lease: { ...first.lease, expires } });
                }
              },
            ),
            { numRuns: 32 },
          );
        } finally {
          await db.close();
        }
      });
    }, 60_000);

    it("keeps a heartbeat's later expiry when a replayed claim's earlier one arrives after it", async () => {
      await withStores(backend, async (open) => {
        const db = await open();
        try {
          let now = 0;
          const app = engine(db, "local", toy, () => now);
          const claimed = await app.leases.claim("run:r", "alice", 60_000);
          if (!claimed.ok) throw new Error("claim failed");
          const fence = claimed.lease;
          // A duplicate claim started at 19 s, to keep the 60 s it confirmed then.
          now = 20_000;
          const heartbeat = await app.leases.renew(fence, 60_000);
          expect(heartbeat).toMatchObject({ ok: true, lease: { expires: 80_000 } });
          // At 21 s the duplicate writes back what it had: the lease keeps 80 s.
          now = 21_000;
          expect(await app.leases.renew(fence, 39_000)).toMatchObject({
            ok: true,
            lease: { expires: 80_000 },
          });
          // A confirmation reads it, and moves nothing.
          expect(await app.leases.confirm(fence)).toMatchObject({
            ok: true,
            lease: { expires: 80_000 },
          });
          now = 79_999;
          expect((await app.leases.confirm(fence)).ok).toBe(true);
          now = 80_000;
          expect(await app.leases.confirm(fence)).toEqual({ ok: false, error: "stale-fence" });
        } finally {
          await db.close();
        }
      });
    });

    it("confirms only under the same holder, epoch and generation, and runs the caller's check in the same transaction", async () => {
      await withStores(backend, async (open) => {
        const db = await open();
        try {
          let now = 0;
          const app = engine(db, "local", toy, () => now);
          const claimed = await app.leases.claim("run:r", "alice", 60_000);
          if (!claimed.ok) throw new Error("claim failed");
          const fence = claimed.lease;
          expect((await app.leases.confirm({ ...fence, holder: "bob" })).ok).toBe(false);
          expect((await app.leases.confirm({ ...fence, epoch: fence.epoch + 1 })).ok).toBe(false);
          expect((await app.leases.confirm({ ...fence, generation: 2 })).ok).toBe(false);
          // The check reads what the caller keeps beside the lease, in the same transaction.
          let seen: string | undefined;
          const check = async (tx: StoreTransaction) => {
            seen = await tx.get("lease", fence.stream);
            return undefined;
          };
          expect((await app.leases.confirm(fence, check)).ok).toBe(true);
          expect(JSON.parse(seen ?? "{}")).toMatchObject({ holder: "alice", expires: 60_000 });
          const refused = await app.leases.renew(fence, 60_000, async () => "canceled");
          expect(refused).toEqual({ ok: false, error: "refused", reason: "canceled" });
          // A refused check renews nothing.
          now = 10_000;
          expect(await app.leases.confirm(fence)).toMatchObject({ lease: { expires: 60_000 } });
          // Released, it confirms no more.
          expect((await app.leases.release(fence)).ok).toBe(true);
          expect(await app.leases.confirm(fence)).toEqual({ ok: false, error: "stale-fence" });
        } finally {
          await db.close();
        }
      });
    });

    it("never moves a lease past the absolute deadline its renewals name, and ends it there (P2-F38)", async () => {
      await withStores(backend, async (open) => {
        const db = await open();
        try {
          let now = 0;
          let sequence = 0;
          const app = engine(db, "local", toy, () => now);
          await fc.assert(
            fc.asyncProperty(
              fc.integer({ min: 1, max: 400 }),
              fc.array(fc.tuple(fc.nat(40), fc.integer({ min: 1, max: 120 })), {
                minLength: 1,
                maxLength: 24,
              }),
              async (cap, steps) => {
                const stream = `capped-${sequence++}`;
                now = 100;
                const until = now + cap;
                const first = await app.leases.claim(stream, "worker", 60);
                if (!first.ok) throw new Error("claim failed");
                let expires = first.lease.expires;
                for (const [wait, ttl] of steps) {
                  now += wait;
                  const r = await app.leases.renew(first.lease, ttl, undefined, { until });
                  if (now >= Math.min(expires, until)) {
                    expect(r.ok).toBe(false);
                    break;
                  }
                  if (!r.ok) throw new Error(`renewal refused: ${r.error}`);
                  // Never shorter, except to the deadline; never past it.
                  expect(r.lease.expires).toBe(Math.min(Math.max(expires, now + ttl), until));
                  expires = r.lease.expires;
                  // The deadline is the row's now: a confirmation that names none still keeps it.
                  expect(await app.leases.confirm(first.lease)).toEqual({
                    ok: true,
                    lease: { ...first.lease, expires },
                  });
                }
                now = until;
                expect(await app.leases.confirm(first.lease)).toEqual({
                  ok: false,
                  error: "stale-fence",
                });
              },
            ),
            { numRuns: 32 },
          );
        } finally {
          await db.close();
        }
      });
    }, 60_000);

    it("bounds a lease granted for longer than its deadline as soon as the deadline is named", async () => {
      await withStores(backend, async (open) => {
        const db = await open();
        try {
          let now = 0;
          const app = engine(db, "local", toy, () => now);
          const claimed = await app.leases.claim("counter", "alice", 3_600_000);
          if (!claimed.ok) throw new Error("claim failed");
          const fence = claimed.lease;
          // The attempt's hard cap is known after the claim: ten minutes in, the hour is cut.
          now = 1_000;
          expect(await app.leases.confirm(fence, undefined, { until: 600_000 })).toEqual({
            ok: true,
            lease: { ...fence, expires: 600_000 },
          });
          const row = await db.transaction((tx) => tx.get("lease", "counter"));
          expect(JSON.parse(row ?? "{}")).toMatchObject({ expires: 600_000, until: 600_000 });
          // A renewal that names no deadline, or a later one, keeps the stored one.
          now = 100_000;
          expect(await app.leases.renew(fence, 3_600_000)).toMatchObject({
            ok: true,
            lease: { expires: 600_000 },
          });
          expect(
            await app.leases.renew(fence, 60_000, undefined, { until: 900_000 }),
          ).toMatchObject({ ok: true, lease: { expires: 600_000 } });
          // The fence admits a worker's command until the deadline and not at it.
          now = 599_999;
          expect((await app.handleWorker(command("w-1", 1), fence)).ok).toBe(true);
          now = 600_000;
          expect(await app.handleWorker(command("w-2", 1), fence)).toEqual({
            ok: false,
            error: "stale-fence",
          });
          // At the deadline a confirmation says the lease is over, and a renewal can't revive it.
          expect(await app.leases.confirm(fence)).toEqual({ ok: false, error: "stale-fence" });
          expect(await app.leases.renew(fence, 60_000)).toEqual({
            ok: false,
            error: "stale-fence",
          });
        } finally {
          await db.close();
        }
      });
    });

    it("measures the deadline on the clock read inside the transaction, however late it runs", async () => {
      await withStores(backend, async (open) => {
        const db = await open();
        try {
          // Each reading is 13 ms after the last: the time a caller sampled is stale by the time
          // the store runs its transaction.
          let now = 0;
          const app = engine(db, "local", toy, () => (now += 13));
          const claimed = await app.leases.claim("run:r", "alice", 60_000);
          if (!claimed.ok) throw new Error("claim failed");
          const until = 50_000;
          now = until - 30_000;
          const r = await app.leases.renew(claimed.lease, until - now, undefined, { until });
          expect(r).toMatchObject({ ok: true, lease: { expires: until } });
          const row = await db.transaction((tx) => tx.get("lease", "run:r"));
          expect(JSON.parse(row ?? "{}")).toMatchObject({ expires: until });
          // Sampled 5 ms before the deadline, decided after it: over.
          now = until - 5;
          expect(await app.leases.renew(claimed.lease, 5, undefined, { until })).toEqual({
            ok: false,
            error: "stale-fence",
          });
        } finally {
          await db.close();
        }
      });
    });

    it("keeps a lease within the limit its renewals name, which moves later only (P2-F81)", async () => {
      await withStores(backend, async (open) => {
        const db = await open();
        try {
          let now = 0;
          let sequence = 0;
          const app = engine(db, "local", toy, () => now);
          await fc.assert(
            fc.asyncProperty(
              // Each step: time passes, then a renewal for `ttl` that names what it depends on
              // as confirmed for `ahead` from now, or names nothing (`null`).
              fc.array(
                fc.tuple(
                  fc.nat(40),
                  fc.integer({ min: 1, max: 120 }),
                  fc.option(fc.integer({ min: -20, max: 90 }), { nil: null }),
                ),
                { minLength: 1, maxLength: 24 },
              ),
              async (steps) => {
                const stream = `limited-${sequence++}`;
                now = 100;
                const first = await app.leases.claim(stream, "worker", 60);
                if (!first.ok) throw new Error("claim failed");
                let expires = first.lease.expires;
                let limit = Number.POSITIVE_INFINITY;
                for (const [wait, ttl, ahead] of steps) {
                  now += wait;
                  // The latest limit named stands: an earlier one (a slow caller's) moves nothing.
                  if (ahead !== null)
                    limit = Math.max(Number.isFinite(limit) ? limit : 0, now + ahead);
                  const bound = ahead === null ? undefined : { limit: now + ahead };
                  const r = await app.leases.renew(first.lease, ttl, undefined, bound);
                  if (now >= Math.min(expires, limit)) {
                    expect(r).toEqual({ ok: false, error: "stale-fence" });
                    break;
                  }
                  if (!r.ok) throw new Error(`renewal refused: ${r.error}`);
                  // Never shorter, except to the limit; never past it, named this time or not.
                  expect(r.lease.expires).toBe(Math.min(Math.max(expires, now + ttl), limit));
                  expires = r.lease.expires;
                  expect(await app.leases.confirm(first.lease)).toEqual({
                    ok: true,
                    lease: { ...first.lease, expires },
                  });
                }
              },
            ),
            { numRuns: 48 },
          );
        } finally {
          await db.close();
        }
      });
    }, 60_000);

    it("cuts a lease to the limit as soon as it is named, moves with it, and ends where it stops moving", async () => {
      await withStores(backend, async (open) => {
        const db = await open();
        try {
          const HOUR = 3_600_000;
          let now = 0;
          const app = engine(db, "local", toy, () => now);
          // Two hours of lease over something confirmed for one.
          const claimed = await app.leases.claim("counter", "alice", 2 * HOUR);
          if (!claimed.ok) throw new Error("claim failed");
          const fence = claimed.lease;
          now = 1_000;
          expect(await app.leases.confirm(fence, undefined, { limit: HOUR })).toEqual({
            ok: true,
            lease: { ...fence, expires: HOUR },
          });
          const row = async () =>
            JSON.parse((await db.transaction((tx) => tx.get("lease", "counter"))) ?? "{}");
          expect(await row()).toMatchObject({ expires: HOUR, limit: HOUR });
          // A renewal that names no limit is held to the one the row keeps.
          now = HOUR / 3;
          expect(await app.leases.renew(fence, 2 * HOUR)).toMatchObject({
            ok: true,
            lease: { expires: HOUR },
          });
          // Confirmed further: the lease moves with it, and no further.
          const later = HOUR / 3 + HOUR;
          expect(
            await app.leases.renew(fence, 2 * HOUR, undefined, { limit: later }),
          ).toMatchObject({ ok: true, lease: { expires: later } });
          // A caller still holding the earlier limit moves nothing back.
          expect(await app.leases.renew(fence, 2 * HOUR, undefined, { limit: HOUR })).toMatchObject(
            { ok: true, lease: { expires: later } },
          );
          expect(await row()).toMatchObject({ expires: later, limit: later });
          // With a hard deadline too, the sooner of the two holds.
          expect(
            await app.leases.confirm(fence, undefined, { until: later - 5_000, limit: later }),
          ).toMatchObject({ ok: true, lease: { expires: later - 5_000 } });
          // The fence admits a worker's command until then, and not at it.
          now = later - 5_001;
          expect((await app.handleWorker(command("w-1", 1), fence)).ok).toBe(true);
          now = later - 5_000;
          expect(await app.handleWorker(command("w-2", 1), fence)).toEqual({
            ok: false,
            error: "stale-fence",
          });
        } finally {
          await db.close();
        }
      });
    });

    it("ends a lease at its limit whatever its own expiry had left, and never revives it", async () => {
      await withStores(backend, async (open) => {
        const db = await open();
        try {
          const HOUR = 3_600_000;
          let now = 0;
          const app = engine(db, "local", toy, () => now);
          const claimed = await app.leases.claim("counter", "alice", 2 * HOUR);
          if (!claimed.ok) throw new Error("claim failed");
          const fence = claimed.lease;
          expect((await app.leases.renew(fence, 2 * HOUR, undefined, { limit: HOUR })).ok).toBe(
            true,
          );
          // Past the limit, with an hour of the claim's own term left: over, for a worker's
          // command, a confirmation and a renewal alike.
          now = HOUR + 1;
          expect(await app.handleWorker(command("w-1", 1), fence)).toEqual({
            ok: false,
            error: "stale-fence",
          });
          expect(await app.leases.confirm(fence)).toEqual({ ok: false, error: "stale-fence" });
          // Naming a later limit then can't bring it back: what it depended on may be another's.
          expect(await app.leases.renew(fence, HOUR, undefined, { limit: 3 * HOUR })).toEqual({
            ok: false,
            error: "stale-fence",
          });
          // The stream is free for the next claim, which starts with no limit.
          const next = await app.leases.claim("counter", "bob", 2 * HOUR);
          expect(next).toMatchObject({ ok: true, lease: { expires: now + 2 * HOUR } });
          const row = await db.transaction((tx) => tx.get("lease", "counter"));
          expect(JSON.parse(row ?? "{}").limit).toBeUndefined();
        } finally {
          await db.close();
        }
      });
    });

    it("measures the limit on the clock read inside the transaction, however late it runs", async () => {
      await withStores(backend, async (open) => {
        const db = await open();
        try {
          // Each reading is 13 ms after the last: the time a caller sampled is stale by the time
          // the store runs its transaction.
          let now = 0;
          const app = engine(db, "local", toy, () => (now += 13));
          const claimed = await app.leases.claim("run:r", "alice", 60_000);
          if (!claimed.ok) throw new Error("claim failed");
          // A caller that sampled the clock, and asks for the whole time to the limit from then:
          // the transaction runs later, and the lease still ends at the limit, not after it.
          const limit = 50_000;
          now = limit - 30_000;
          const r = await app.leases.renew(claimed.lease, limit - now, undefined, { limit });
          expect(r).toMatchObject({ ok: true, lease: { expires: limit } });
          const row = await db.transaction((tx) => tx.get("lease", "run:r"));
          expect(JSON.parse(row ?? "{}")).toMatchObject({ expires: limit });
          // Sampled 5 ms before the limit, decided after it: over.
          now = limit - 5;
          expect(await app.leases.renew(claimed.lease, 5, undefined, { limit })).toEqual({
            ok: false,
            error: "stale-fence",
          });
        } finally {
          await db.close();
        }
      });
    });

    it("refuses a limit that is no time", async () => {
      await withStores(backend, async (open) => {
        const db = await open();
        try {
          const app = engine(db, "local", toy, () => 0);
          const claimed = await app.leases.claim("counter", "alice", 60_000);
          if (!claimed.ok) throw new Error("claim failed");
          for (const limit of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])
            await expect(
              app.leases.renew(claimed.lease, 60_000, undefined, { limit }),
            ).rejects.toThrow(RangeError);
          expect(await app.leases.confirm(claimed.lease)).toMatchObject({
            ok: true,
            lease: { expires: 60_000 },
          });
        } finally {
          await db.close();
        }
      });
    });

    it("runs `under` only while this node may grant leases", async () => {
      await withStores(backend, async (open) => {
        const db = await open();
        try {
          const app = engine(db, "local", toy, () => 0);
          const wrote = await app.leases.under(async (tx) => {
            await tx.put("lease", "note", "kept");
            return "done";
          });
          expect(wrote).toEqual({ ok: true, value: "done" });
          const replica = engine(db, "local", toy, () => 0, { role: "replica" });
          expect(await replica.leases.under(async () => "never")).toEqual({
            ok: false,
            error: "not-authority",
          });
        } finally {
          await db.close();
        }
      });
    });
  });
}
