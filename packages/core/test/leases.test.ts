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
    });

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
    });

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
