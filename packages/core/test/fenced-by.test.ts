/**
 * A worker's command admitted under a lease whose key isn't the command's stream (`fencedBy`,
 * P2-R3d H3): a fanout branch's lease, `run:<id>/b<n>`, whose work is recorded on the run's
 * stream. Core checks that lease's row in the transaction that decides the command, receipt
 * first, exactly as it checks a lease on the command's own stream: its exact fence, its current
 * expiry (a renewal made meanwhile counts), and nothing once it has ended or been taken over.
 */
import { describe, expect, it } from "vitest";
import { type Command, type Domain, engine } from "../src/index.ts";
import { backends, withStores } from "./stores.ts";
import { toy } from "./toy.ts";

const STREAM = "counter";
const LEASE = "counter/b1";

/** The toy domain, with one lease key of its own that may fence its commands. */
const branched: Domain<number, { total: number; trail: string[] }> = {
  ...toy,
  fencedBy: (command, lease) => command.stream === STREAM && lease === LEASE,
};

const add = (key: string, body: number): Command<number> => ({
  key,
  stream: STREAM,
  actor: { kind: "user", id: "test-user" },
  body,
});

for (const backend of backends) {
  describe(`fencedBy on ${backend}`, () => {
    it("admits a command under the domain's other lease key, only while that lease holds", async () => {
      await withStores(backend, async (open) => {
        const db = await open();
        try {
          let now = 1_000;
          const app = engine(db, "local", branched, () => now);
          const claimed = await app.leases.claim(LEASE, "worker-a", 100);
          if (!claimed.ok) throw new Error("claim failed");
          const fence = claimed.lease;
          const first = await app.handleWorker(add("r1", 5), fence);
          expect(first.ok).toBe(true);
          const receipt = await app.receipt("r1");
          expect(receipt?.worker).toBe("worker-a");
          expect((await app.projections(STREAM)).total).toBe(5);
          // A renewal made meanwhile counts: the lease's row is read, not a copy of it.
          now += 90;
          expect((await app.leases.renew(fence, 100)).ok).toBe(true);
          now += 50;
          expect((await app.handleWorker(add("r2", 1), fence)).ok).toBe(true);
          // Past its current expiry nothing new is admitted, and nothing is recorded.
          now += 200;
          expect(await app.handleWorker(add("r3", 1), fence)).toEqual({
            ok: false,
            error: "stale-fence",
          });
          expect(await app.receipt("r3")).toBeUndefined();
          // An identical retry of what was admitted gets its first answer, receipt first.
          expect(await app.handleWorker(add("r1", 5), fence)).toEqual(first);
          // Another lease of the same key (a later epoch) takes over: the old fence is refused.
          const next = await app.leases.claim(LEASE, "worker-b", 100);
          if (!next.ok) throw new Error("claim failed");
          expect(await app.handleWorker(add("r4", 1), fence)).toEqual({
            ok: false,
            error: "stale-fence",
          });
          expect((await app.handleWorker(add("r4", 1), next.lease)).ok).toBe(true);
          // Released: refused at once.
          expect((await app.leases.release(next.lease)).ok).toBe(true);
          expect(await app.handleWorker(add("r5", 1), next.lease)).toEqual({
            ok: false,
            error: "stale-fence",
          });
          expect((await app.projections(STREAM)).total).toBe(7);
        } finally {
          await db.close();
        }
      });
    });

    it("refuses a lease key the domain doesn't name, and every key when it has no fencedBy", async () => {
      await withStores(backend, async (open) => {
        const db = await open();
        try {
          const now = 1_000;
          const app = engine(db, "local", branched, () => now);
          const other = await app.leases.claim("counter/b2", "worker-a", 100);
          if (!other.ok) throw new Error("claim failed");
          expect(await app.handleWorker(add("r1", 1), other.lease)).toEqual({
            ok: false,
            error: "stale-fence",
          });
          const plain = engine(db, "local", toy, () => now);
          const lease = await plain.leases.claim(LEASE, "worker-a", 100);
          if (!lease.ok) throw new Error("claim failed");
          expect(await plain.handleWorker(add("r2", 1), lease.lease)).toEqual({
            ok: false,
            error: "stale-fence",
          });
          // The command's own stream's lease still fences it, as before.
          const own = await plain.leases.claim(STREAM, "worker-a", 100);
          if (!own.ok) throw new Error("claim failed");
          expect((await plain.handleWorker(add("r3", 1), own.lease)).ok).toBe(true);
        } finally {
          await db.close();
        }
      });
    });
  });
}
