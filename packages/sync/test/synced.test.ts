// How old a replica's copy is, across a restart (ADR-0013's "replicas keep serving their owners,
// stale, and say so"; P2-R2d N13). The replicator keeps the time of its last page where its caller
// says, and a replica started while the coordinator can't be reached reports that time, not none.
import { describe, expect, it } from "vitest";
import { type ReplicatorSettings, replicaReads } from "../src/index.ts";
import { add, inWorld, until, type World } from "./support.ts";

const TIMEOUT = 30_000;

/** Where a test keeps the time, as the replica's store does: what was kept, call by call. */
function keeper() {
  const calls: (number | undefined)[] = [];
  return {
    calls,
    /** What a process starting now would read. */
    get at() {
      return calls.at(-1);
    },
    /** The setting for a process that starts now. */
    setting(): NonNullable<ReplicatorSettings["synced"]> {
      const at = calls.at(-1);
      return {
        ...(at === undefined ? {} : { at }),
        async keep(next) {
          calls.push(next);
        },
      };
    },
  };
}

const banner = (w: World, status: () => ReturnType<ReturnType<World["replicate"]>["status"]>) =>
  replicaReads({ node: "laptop", log: w.log, status, disclosure: [] }).node();

describe("the age of a replica's copy", () => {
  it(
    "is kept with each page, and a replica restarted without its coordinator still reports it",
    () =>
      inWorld(async (w) => {
        const kept = keeper();
        w.time.now = 5_000;
        await w.coordinator.handle(add("k1", "hello"));
        const first = w.replicate({ synced: kept.setting() });
        await until(w.caughtUp, "the first copy");
        await until(() => first.status().state === "tailing", "tailing");
        await first.stop();
        // Every page's time was kept, the last one being what the status said.
        const synced = first.status().syncedAt;
        expect(synced).toBe(5_000);
        expect(kept.calls.length).toBeGreaterThan(0);
        expect(kept.at).toBe(synced);

        // The replica's process restarts an hour later, and the coordinator is away.
        await w.stopCoordinator();
        await w.restartReplica();
        w.time.now += 3_600_000;
        const before = kept.calls.length;
        const cold = w.replicate({ synced: kept.setting() });
        // From the start, before any call has failed: the copy's real age, not "never".
        expect(cold.status()).toEqual({ state: "connecting", syncedAt: synced });
        await until(() => cold.status().error !== undefined, "the replicator retrying");
        expect(cold.status()).toMatchObject({ state: "connecting", syncedAt: synced });
        // Health says so: the banner's "synced 1 h ago" comes from this time.
        const node = await banner(w, cold.status);
        expect(node).toMatchObject({
          role: "replica",
          coordinator: "mini",
          baseline: "complete",
          syncedAt: new Date(synced as number).toISOString(),
        });
        expect(w.time.now - Date.parse(node.syncedAt as string)).toBe(3_600_000);
        // Failed calls keep nothing: the kept time is still the last page's.
        expect(kept.calls.length).toBe(before);

        // The coordinator is back: the next page moves the time, here and where it is kept.
        await w.startCoordinator();
        // (It is `tailing` from the hello on; the time moves when the page has arrived.)
        await until(() => cold.status().syncedAt === w.time.now, "a page after the restart");
        expect(cold.status().state).toBe("tailing");
        expect(kept.at).toBe(w.time.now);
        await cold.stop();
      }),
    TIMEOUT,
  );

  it(
    "a copy that has never had a page has no time: none is kept, and none is reported",
    () =>
      inWorld(async (w) => {
        const kept = keeper();
        await w.stopCoordinator();
        const run = w.replicate({ synced: kept.setting() });
        await until(() => run.status().error !== undefined, "the replicator retrying");
        expect(run.status().syncedAt).toBeUndefined();
        expect(kept.calls).toEqual([]);
        const node = await banner(w, run.status);
        expect(node.baseline).toBe("copying");
        expect(node.syncedAt).toBeUndefined();
        await run.stop();
      }),
    TIMEOUT,
  );

  it(
    "a rebuild clears it: the emptied copy has no last sync, here or where it was kept",
    () =>
      inWorld(async (w) => {
        const kept = keeper();
        await w.coordinator.handle(add("k1", "hello"));
        await w.sync({ synced: kept.setting() });
        expect(kept.at).toBe(w.time.now);

        await w.stopCoordinator();
        const run = w.replicate({ synced: kept.setting() });
        expect(run.status().syncedAt).toBe(w.time.now);
        expect(await run.rebuild()).toMatchObject({ ok: true });
        expect(kept.calls.at(-1)).toBeUndefined();
        expect(kept.calls.length).toBeGreaterThan(1);
        expect(run.status().syncedAt).toBeUndefined();
        const node = await banner(w, run.status);
        expect(node.baseline).toBe("copying");
        expect(node.syncedAt).toBeUndefined();
        await run.stop();
        // And a process that starts now reads none.
        expect(kept.setting().at).toBeUndefined();
      }),
    TIMEOUT,
  );

  it(
    "a time that can't be kept doesn't stop the log",
    () =>
      inWorld(async (w) => {
        let asked = 0;
        await w.coordinator.handle(add("k1", "hello"));
        const run = w.replicate({
          synced: {
            async keep() {
              asked++;
              throw new Error("the disk is full");
            },
          },
        });
        await until(w.caughtUp, "the copy");
        await until(() => run.status().state === "tailing", "tailing");
        expect(asked).toBeGreaterThan(0);
        expect(run.status()).toMatchObject({ state: "tailing", syncedAt: w.time.now });
        await run.stop();
      }),
    TIMEOUT,
  );
});
