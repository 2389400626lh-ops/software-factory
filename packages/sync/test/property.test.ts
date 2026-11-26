// ADR-0013 condition 4: under any interleaving of appends, coordinator and replica restarts,
// page sizes, stubs, interrupted copies and cursor loss, the replica's history, projections,
// receipts and dormant queues (delivery attempts included) equal the coordinator's.
// Every run is two engines over a real Unix socket.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type PeerRequest, type SourceLogOptions, SYNC_ROUTES } from "../src/index.ts";
import {
  add,
  allCommits,
  expectEqualLogs,
  inWorld,
  nothing,
  pendingRows,
  tapped,
  until,
  type World,
} from "./support.ts";

/** More runs on demand: `SF_SYNC_PROPERTY_RUNS=500 bun run test packages/sync/test/property.test.ts`. */
const RUNS = Number(process.env.SF_SYNC_PROPERTY_RUNS ?? 60);
const isLog = (request: PeerRequest) => request.path.startsWith(SYNC_ROUTES.log);

/** Page sizes from "nearly every commit is a stub" to the real limit. */
const paging = fc.record({
  pageBytes: fc.constantFrom(1280, 1500, 2500, 4 * 1024 * 1024),
  pageCommits: fc.integer({ min: 1, max: 5 }),
});

const op = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      t: fc.constant("add" as const),
      text: fc.string({ maxLength: 12 }),
      side: fc.boolean(),
    }),
  },
  // Larger than a small page: it can only travel as a stub.
  {
    weight: 1,
    arbitrary: fc.record({
      t: fc.constant("big" as const),
      size: fc.integer({ min: 1500, max: 4000 }),
    }),
  },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("nothing" as const) }) },
  {
    weight: 4,
    arbitrary: fc.record({
      t: fc.constant("deliver" as const),
      how: fc.constantFrom("ok", "null", "throw", "nan"),
    }),
  },
  { weight: 2, arbitrary: fc.record({ t: fc.constant("timer" as const) }) },
  {
    weight: 2,
    arbitrary: fc.record({ t: fc.constant("tick" as const), ms: fc.integer({ min: 0, max: 600 }) }),
  },
  // The replica runs until it has caught up, with the coordinator restarting under it or not.
  {
    weight: 4,
    arbitrary: fc.record({ t: fc.constant("sync" as const), paging, restart: fc.boolean() }),
  },
  // The replica's process dies after a few pages.
  {
    weight: 3,
    arbitrary: fc.record({
      t: fc.constant("interrupted" as const),
      paging,
      pages: fc.integer({ min: 1, max: 3 }),
    }),
  },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("restart-replica" as const) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("restart-coordinator" as const) }) },
  // The next copy starts from a cursor that is gone, or from an older commit.
  {
    weight: 2,
    arbitrary: fc.record({
      t: fc.constant("lose-cursor" as const),
      back: fc.integer({ min: 0, max: 6 }),
    }),
  },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("lose-disk" as const) }) },
);
type Op = typeof op extends fc.Arbitrary<infer T> ? T : never;

async function apply(w: World, ops: Op[]) {
  const keys: string[] = [];
  /** How far back the next copy's cursor is wrong, when it is. */
  let lost: number | undefined;

  /** A log whose cursor is lost for its first reads: absent, or an older commit. */
  async function forgetful(back: number) {
    const commits = await allCommits(w.replica);
    const old = back === 0 ? undefined : commits[commits.length - 1 - back];
    const wrong = old && { writer: old.writer, seq: old.seq, chain: old.chain };
    let reads = 0;
    const log = w.log;
    return { ...log, last: async () => (reads++ < 2 ? wrong : log.last()) };
  }

  async function copy(settings: SourceLogOptions, stopAfterPages?: number, restart = false) {
    w.paging({ pageBytes: settings.pageBytes ?? 4 * 1024 * 1024 });
    const log = lost === undefined ? w.log : await forgetful(lost);
    lost = undefined;
    let pages = 0;
    let killed = false;
    const run = w.replicate(
      { pageCommits: settings.pageCommits ?? 500 },
      {
        log,
        transport: tapped(w.transport, {
          answer: (request) => {
            if (isLog(request) && stopAfterPages !== undefined && ++pages >= stopAfterPages)
              killed = true;
            return undefined;
          },
        }),
      },
    );
    try {
      if (restart) {
        await w.stopCoordinator();
        await w.startCoordinator();
        // The new engine's routes cut pages the same way.
        w.paging({ pageBytes: settings.pageBytes ?? 4 * 1024 * 1024 });
      }
      await until(async () => killed || (await w.caughtUp()), "the copy to finish or be killed");
    } finally {
      await run.stop();
    }
  }

  for (const [i, o] of ops.entries()) {
    const a = w.coordinator;
    if (o.t === "add" || o.t === "big" || o.t === "nothing") {
      const key = `k${i}`;
      keys.push(key);
      const command =
        o.t === "add"
          ? add(key, o.text, o.side ? "side" : "board")
          : o.t === "big"
            ? add(key, "x".repeat(o.size))
            : nothing(key);
      expect((await a.handle(command)).ok).toBe(true);
    } else if (o.t === "deliver") {
      await a.dispatch(async () => {
        if (o.how === "throw") throw new Error("offline");
        return o.how === "ok" ? { ok: i } : o.how === "null" ? null : Number.NaN;
      }, 10);
    } else if (o.t === "timer") await a.fireTimer();
    else if (o.t === "tick") w.time.now += o.ms;
    else if (o.t === "sync") await copy(o.paging, undefined, o.restart);
    else if (o.t === "interrupted") await copy(o.paging, o.pages);
    else if (o.t === "restart-replica") await w.restartReplica();
    else if (o.t === "restart-coordinator") {
      await w.stopCoordinator();
      await w.startCoordinator();
    } else if (o.t === "lose-cursor") lost = o.back;
    else await w.loseReplicaDisk();
  }
  return keys;
}

describe("replication, as a property", () => {
  it("any interleaving of appends, restarts, page sizes, stubs, interrupted copies and cursor loss leaves the replica equal to the coordinator", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(op, { maxLength: 40, size: "max" }), (ops) =>
        inWorld(async (w) => {
          const keys = await apply(w, ops);
          // One last copy with the real limits, and the two logs are one.
          w.paging({});
          await w.sync();
          await expectEqualLogs(w, expect, keys);
          expect(await w.log.baseline()).toBe(true);

          // The replica's queues are dormant: asking it to run them changes nothing.
          const pending = await pendingRows(w.replicaStore);
          w.time.now += 100_000;
          expect(await w.replica.fireTimer()).toBe(false);
          expect(await w.replica.dispatch(async () => null)).toEqual({
            status: "idle",
            refused: "not-authority",
          });
          expect(await pendingRows(w.replicaStore)).toEqual(pending);
          // And nothing more is waiting: the next page is empty, and says it is the end.
          const again = w.replicate();
          await until(() => again.status().syncedAt !== undefined, "an empty page");
          expect(again.status()).toMatchObject({ state: "tailing", lagCommits: 0 });
          await again.stop();
        }),
      ),
      { numRuns: RUNS },
    );
  }, 240_000);
});
