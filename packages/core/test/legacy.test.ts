// The legacy migration (ADR-0018, "Upgrading a Phase 1 store"): a store Phase 1 wrote becomes
// commits in one transaction, with its receipts, its pending rows and a `start` that counts
// them, and a replica reproduces it. The fixture is a real Phase 1 store's rows
// (packages/store/test/fixtures/phase1-store.json says how it was made).
import { type EventStore, journal, openSqlite } from "@agentrail/store";
import { describe, expect, it } from "vitest";
import { fixture, phase1 } from "../../store/test/phase1.ts";
import { chained, engine, genesis, type LogCommit } from "../src/index.ts";
import { log, pendingKeys, sync } from "./notes.ts";
import { backends, sqliteOpen, withStores } from "./stores.ts";
import { command, toy } from "./toy.ts";

const TIMEOUT = 60_000;
const stillPending = fixture.queue
  .filter((row) => row.done === 0)
  .sort((a, b) => a.ordinal - b.ordinal)
  .map(({ kind, key, due, body }) => ({ op: "enqueue", row: { kind, key, due, body } }));
const BASELINE = { events: 6, receipts: 4, rows: 4 };
const followed = { epoch: 1, coordinator: "test", writer: "test", key: "", how: "initial" };
const size = ({ chain: _chain, ...body }: LogCommit) => chained(genesis("test"), body).bytes;

for (const backend of backends)
  describe(`the legacy migration on ${backend}`, () => {
    it(
      "gives one commit per event, the receipts, the pending rows and a start with their counts; a replica reproduces it",
      () =>
        phase1(backend, async (open) => {
          const store = await open();
          try {
            const now = 300;
            const app = engine(store, "test", toy, () => now);
            expect(await app.baseline()).toEqual(BASELINE);
            const commits = await log(app);
            expect(
              commits.map((c) => [
                `${c.writer}:${c.seq}`,
                c.legacy ?? false,
                c.events.map((e) => e.id),
                c.receipts?.map((r) => [r.key, r.events, r.legacy]),
              ]),
            ).toEqual([
              ["test:1", true, ["test:1"], undefined],
              ["test:2", true, ["test:2"], undefined],
              ["test:3", true, ["test:3"], undefined],
              ["test:4", true, ["test:4"], undefined],
              // Phase 1 ingested this one from another node. It is part of the store's history.
              ["test:5", true, ["peer:1"], undefined],
              ["test:6", true, ["test:5"], undefined],
              [
                "test:7",
                true,
                [],
                [
                  ["one", ["test:1"], true],
                  ["three", ["test:3"], true],
                  ["two", ["test:2"], true],
                  ["zero", [], true],
                ],
              ],
              ["test:8", true, [], undefined],
              ["test:9", false, [], undefined],
            ]);
            expect(commits[7]?.queue).toEqual(stillPending);
            expect(stillPending.map((q) => q.row.key)).toEqual([
              "alarm-test:2",
              "send-test:3",
              "alarm-test:3",
              "send-test:2",
            ]);
            expect(commits[8]?.authority).toEqual({
              kind: "start",
              authority: followed,
              baseline: BASELINE,
            });
            let previous = genesis("test");
            for (const { chain, ...body } of commits) {
              expect(chained(previous, body).commit.chain).toBe(chain);
              previous = chain;
            }
            expect(commits.flatMap((c) => c.events)).toEqual(await app.history());
            expect((await app.replay()).matches).toBe(true);

            // Phase 1's receipts carried over: a command decided before the migration answers
            // a retry with its first result, and another command under its key is refused.
            expect(await app.handle(command("one", 1))).toEqual({ ok: true, ids: ["test:1"] });
            expect(await app.handle(command("zero", 0))).toEqual({ ok: true, ids: [] });
            expect(await app.handle(command("one", 7))).toEqual({
              ok: false,
              error: "key-conflict",
            });
            expect((await app.history()).length).toBe(6);

            // A replica has no baseline until it holds `start`, then the same store.
            await withStores(backend, async (openReplica) => {
              const copy = await openReplica();
              try {
                const replica = engine(copy, "copy", toy, () => now, { role: "replica" });
                expect(await replica.authority()).toEqual({ state: "replica" });
                // The legacy commits come before `start`, so the page's authority binds first.
                expect(await replica.ingestCommit(commits[0], "test")).toEqual({
                  ok: false,
                  error: "not-followed",
                });
                expect(await replica.follow(followed)).toEqual({ ok: true, epoch: 1 });
                for (const [i, commit] of commits.entries()) {
                  expect(await replica.baseline()).toBeUndefined();
                  expect(await replica.ingestCommit(commit, "test"), `commit ${i + 1}`).toEqual({
                    ok: true,
                    inserted: true,
                  });
                }
                expect(await replica.baseline()).toEqual(BASELINE);
                expect(await replica.history()).toEqual(await app.history());
                expect(await replica.projections("counter")).toEqual(
                  await app.projections("counter"),
                );
                expect(await pendingKeys(copy)).toEqual(await pendingKeys(store));
                for (const key of ["one", "two", "three", "zero"])
                  expect(await replica.receipt(key)).toEqual(await app.receipt(key));
                expect(await replica.handle(command("two", 2))).toEqual({
                  ok: true,
                  ids: ["test:2"],
                });

                // The migrated coordinator runs what Phase 1 left pending; the replica follows.
                const delivered: string[] = [];
                for (;;) {
                  const r = await app.dispatch(async ({ key }) => {
                    delivered.push(key);
                    return key;
                  });
                  if (r.status === "idle") break;
                }
                while (await app.fireTimer());
                expect(delivered).toEqual(["send-test:3", "send-test:2"]);
                expect((await app.history()).map((e) => e.type).slice(6)).toEqual([
                  "effect.succeeded",
                  "effect.succeeded",
                  "toy.alarm",
                  "toy.alarm",
                ]);
                expect(await pendingKeys(store)).toEqual([]);
                await sync(app, replica, { sender: "test" });
                expect(await pendingKeys(copy)).toEqual([]);
                expect(await replica.projections("counter")).toEqual(
                  await app.projections("counter"),
                );
              } finally {
                await copy.close();
              }
            });
          } finally {
            await store.close();
          }
          // The migration ran once: a restart finds the log as it was left.
          const again = await open();
          try {
            const app = engine(again, "test", toy, () => 500);
            expect(await app.baseline()).toEqual(BASELINE);
            const commits = await log(app);
            expect(commits.filter((c) => c.legacy).length).toBe(8);
            expect(commits.filter((c) => c.authority).length).toBe(1);
            expect((await app.handle(command("after", 1))).ok).toBe(true);
          } finally {
            await again.close();
          }
        }),
      TIMEOUT,
    );

    it(
      "is one transaction: a failure at any write leaves the Phase 1 store untouched, and the next start migrates it",
      () =>
        phase1(backend, async (open) => {
          const store = await open();
          try {
            const fresh = () => engine(store, "test", toy, () => 300);
            const untouched = {
              flag: "pending",
              head: undefined,
              role: undefined,
              receipt: fixture.state.find((row) => row.key === "one")?.value,
              hlc: "0000000000000200-0000000000-test",
            };
            // Every write of the migration is tried as the one that fails.
            let step = 1;
            for (; ; step++) {
              let puts = 0;
              const failing: EventStore = {
                close: () => store.close(),
                transaction: (work) =>
                  store.transaction((tx) =>
                    work({
                      ...tx,
                      async put(bucket, key, value) {
                        if (++puts === step) throw new Error("crash");
                        await tx.put(bucket, key, value);
                      },
                    }),
                  ),
              };
              const outcome = await engine(failing, "test", toy, () => 300)
                .head()
                .then(
                  () => "migrated",
                  (error: Error) => error.message,
                );
              if (outcome === "migrated") break;
              expect(outcome).toBe("crash");
              const state = await store.transaction(async (tx) => ({
                flag: await tx.get("clock", "legacy-commits"),
                head: await journal(tx).head(),
                role: await tx.get("authority", "role"),
                receipt: await tx.get("receipt", "one"),
                hlc: await tx.get("clock", "hlc"),
              }));
              expect(state, `after a failure at write ${step}`).toEqual(untouched);
            }
            expect(step).toBeGreaterThan(40);
            expect(await fresh().baseline()).toEqual(BASELINE);
            expect((await log(fresh())).length).toBe(9);
          } finally {
            await store.close();
          }
        }),
      TIMEOUT,
    );

    it(
      "migrates an event larger than a commit may be, serves it as a stub, and splits receipts and rows to fit",
      () =>
        phase1(backend, async (open) => {
          const store = await open();
          try {
            // Every Phase 1 event here is larger than this limit, as one over 4 MiB would be.
            const limit = 300;
            const app = engine(store, "test", toy, () => 300, { maxCommitBytes: limit });
            expect(await app.baseline()).toEqual(BASELINE);
            const commits = await log(app);
            const legacy = commits.filter((c) => c.legacy);
            expect(legacy.filter((c) => c.events.length).map((c) => c.events[0]?.id)).toEqual(
              fixture.events.map((e) => e.id),
            );
            expect(legacy.slice(0, 6).every((c) => size(c) > limit)).toBe(true);
            // Receipts and rows go in as many commits as the limit needs, in order.
            const parts = legacy.slice(6);
            expect(parts.length).toBeGreaterThan(2);
            expect(parts.flatMap((c) => c.receipts ?? []).map((r) => r.key)).toEqual([
              "one",
              "three",
              "two",
              "zero",
            ]);
            expect(parts.flatMap((c) => c.queue ?? [])).toEqual(stillPending);
            for (const part of parts) {
              const items = (part.receipts?.length ?? 0) + (part.queue?.length ?? 0);
              // Only an item that doesn't fit alone is over the limit.
              if (items > 1) expect(size(part)).toBeLessThanOrEqual(limit);
            }

            // A page of that size holds none of the oversized commits: each travels as a stub.
            const page = await app.commits(undefined, 100, limit);
            if ("error" in page) throw new Error(page.error);
            expect(page.commits.slice(0, 6).every((c) => "stub" in c)).toBe(true);
            await withStores(backend, async (openReplica) => {
              const copy = await openReplica();
              try {
                const replica = engine(copy, "copy", toy, () => 300, { role: "replica" });
                await replica.follow(followed);
                await sync(app, replica, { sender: "test", maxBytes: limit });
                expect(await replica.baseline()).toEqual(BASELINE);
                expect(await replica.head()).toEqual(await app.head());
                expect(await replica.history()).toEqual(await app.history());
                expect(await pendingKeys(copy)).toEqual(await pendingKeys(store));
              } finally {
                await copy.close();
              }
            });
          } finally {
            await store.close();
          }
        }),
      TIMEOUT,
    );
  });

it("a store made by this version starts with a zero baseline and no legacy commit", async () => {
  const store = await openSqlite(sqliteOpen, ":memory:");
  try {
    const app = engine(store, "test", toy, () => 100);
    expect(await app.baseline()).toEqual({ events: 0, receipts: 0, rows: 0 });
    await app.handle(command("one", 1));
    const commits = await log(app);
    expect(commits.some((c) => c.legacy)).toBe(false);
    expect(commits.map((c) => c.authority?.kind)).toEqual(["start", undefined]);
    // A replica of it has no baseline until it holds that `start`.
    const copy = await openSqlite(sqliteOpen, ":memory:");
    try {
      const replica = engine(copy, "copy", toy, () => 100, { role: "replica" });
      expect(await replica.baseline()).toBeUndefined();
      // With nothing followed yet, `start` binds the authority.
      expect(await replica.ingestCommit(commits[0], "test")).toEqual({ ok: true, inserted: true });
      expect(await replica.baseline()).toEqual({ events: 0, receipts: 0, rows: 0 });
      expect(await replica.authority()).toEqual({
        state: "replica",
        following: { epoch: 1, coordinator: "test", writer: "test", key: "", how: "initial" },
      });
    } finally {
      await copy.close();
    }
  } finally {
    await store.close();
  }
});
