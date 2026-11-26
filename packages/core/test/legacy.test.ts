// The legacy migration: a store Phase 1 wrote becomes commits in one transaction, with its
// receipts and its pending rows, and a replica reproduces it. The fixture is a real Phase 1
// store's rows (packages/store/test/fixtures/phase1-store.json says how it was made).
import { type EventStore, journal, openSqlite } from "@agentrail/store";
import { describe, expect, it } from "vitest";
import { fixture, phase1 } from "../../store/test/phase1.ts";
import { chained, engine, genesis, type LogCommit } from "../src/index.ts";
import { log, pendingKeys } from "./notes.ts";
import { backends, sqliteOpen, withStores } from "./stores.ts";
import { command, toy } from "./toy.ts";

const stillPending = fixture.queue
  .filter((row) => row.done === 0)
  .sort((a, b) => a.ordinal - b.ordinal)
  .map(({ kind, key, due, body }) => ({ op: "enqueue", row: { kind, key, due, body } }));

for (const backend of backends)
  describe(`the legacy migration on ${backend}`, () => {
    it("gives one commit per event, the stored receipts and one queue commit, and a replica reproduces the pending rows", () =>
      phase1(backend, async (open) => {
        const store = await open();
        try {
          let now = 300;
          const app = engine(store, "test", toy, () => now);
          expect(await app.baseline()).toBe("complete");
          const commits = await log(app);
          expect(commits.every((c) => c.legacy === true)).toBe(true);
          expect(
            commits.map((c) => [
              `${c.writer}:${c.seq}`,
              c.events.map((e) => e.id),
              c.receipts?.map((r) => [r.key, r.events]),
            ]),
          ).toEqual([
            ["test:1", ["test:1"], undefined],
            ["test:2", ["test:2"], undefined],
            ["test:3", ["test:3"], undefined],
            ["test:4", ["test:4"], undefined],
            ["peer:1", ["peer:1"], undefined],
            ["test:5", ["test:5"], undefined],
            [
              "test:6",
              [],
              [
                ["one", ["test:1"]],
                ["three", ["test:3"]],
                ["two", ["test:2"]],
                ["zero", []],
              ],
            ],
            ["test:7", [], undefined],
          ]);
          // Only the last legacy commit has `queue`: it is the baseline's checkpoint.
          expect(commits.map((c) => c.queue !== undefined)).toEqual([
            ...Array(7).fill(false),
            true,
          ]);
          expect(commits.at(-1)?.queue).toEqual(stillPending);
          expect(stillPending.map((q) => q.row.key)).toEqual([
            "alarm-test:2",
            "send-test:3",
            "alarm-test:3",
            "send-test:2",
          ]);
          const chains = new Map<string, string>();
          for (const { chain, ...body } of commits) {
            const previous = chains.get(body.writer) ?? genesis(body.writer);
            expect(chained(previous, body).commit.chain).toBe(chain);
            chains.set(body.writer, chain);
          }
          expect(commits.flatMap((c) => c.events)).toEqual(await app.history());
          expect((await app.replay()).matches).toBe(true);

          // Phase 1's receipts carried over: a command decided before the migration answers a
          // retry with its first result, and another command under its key is refused.
          expect(await app.handle(command("one", 1))).toEqual({ ok: true, ids: ["test:1"] });
          expect(await app.handle(command("zero", 0))).toEqual({ ok: true, ids: [] });
          expect(await app.handle(command("one", 7))).toEqual({ ok: false, error: "key-conflict" });
          expect((await app.history()).length).toBe(6);

          // A replica holds a partial baseline until the checkpoint commit, then the same store.
          await withStores(backend, async (openReplica) => {
            const copy = await openReplica();
            try {
              const replica = engine(copy, "copy", toy, () => now, { role: "replica" });
              const followed = {
                epoch: 1,
                coordinator: "test",
                writer: "test",
                key: "",
                how: "initial",
              };
              expect(await replica.authority()).toEqual({ state: "replica" });
              expect(await replica.follow(followed)).toEqual({ ok: true, epoch: 1 });
              expect(await replica.baseline()).toBe("none");
              for (const [i, commit] of commits.entries()) {
                expect(await replica.ingestCommit(commit, "test")).toEqual({
                  ok: true,
                  inserted: true,
                });
                expect(await replica.baseline()).toBe(
                  i < commits.length - 1 ? "partial" : "complete",
                );
              }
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

              // The migrated coordinator runs what Phase 1 left pending, and the replica follows.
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
              for (const commit of (await log(app)).slice(commits.length))
                expect(await replica.ingestCommit(commit, "test")).toEqual({
                  ok: true,
                  inserted: true,
                });
              expect(await pendingKeys(copy)).toEqual([]);
              expect(await replica.projections("counter")).toEqual(
                await app.projections("counter"),
              );
            } finally {
              await copy.close();
            }
          });
          now = 400;
        } finally {
          await store.close();
        }
        // The import ran once: a restart finds the log as it was left.
        const again = await open();
        try {
          const app = engine(again, "test", toy, () => 500);
          expect(await app.baseline()).toBe("complete");
          expect((await log(app)).filter((c) => c.legacy).length).toBe(8);
          expect((await app.handle(command("after", 1))).ok).toBe(true);
        } finally {
          await again.close();
        }
      }));

    it("is all or nothing: a failure at any write leaves the store unmigrated, and the next start migrates it", () =>
      phase1(backend, async (open) => {
        const store = await open();
        try {
          const fresh = () => engine(store, "test", toy, () => 300);
          // Enough writes for the whole import, so every one of them is tried as the last.
          let step = 0;
          for (step = 1; ; step++) {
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
            const attempt = engine(failing, "test", toy, () => 300);
            const outcome = await attempt.head().then(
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
            expect(state).toEqual({
              flag: "pending",
              head: undefined,
              role: undefined,
              receipt: fixture.state.find((row) => row.key === "one")?.value,
              hlc: "0000000000000200-0000000000-test",
            });
          }
          expect(step).toBeGreaterThan(30);
          expect(await fresh().baseline()).toBe("complete");
          expect((await log(fresh())).length).toBe(8);
        } finally {
          await store.close();
        }
      }));

    it("refuses a Phase 1 event too large for a commit, by name, and migrates nothing", () =>
      phase1(backend, async (open) => {
        const store = await open();
        try {
          const small = engine(store, "test", toy, () => 300, { maxLegacyCommitBytes: 100 });
          await expect(small.head()).rejects.toThrow(
            /^Phase 1 event test:1 is \d+ bytes as a commit, over the 100-byte limit for imported history\. The store was not migrated\.$/,
          );
          expect(await store.transaction((tx) => tx.get("clock", "legacy-commits"))).toBe(
            "pending",
          );
          expect((await log(engine(store, "test", toy, () => 300))).length).toBe(8);
        } finally {
          await store.close();
        }
      }));
  });

it("a store made by this version has no baseline to import", async () => {
  const store = await openSqlite(sqliteOpen, ":memory:");
  try {
    const app = engine(store, "test", toy, () => 100);
    expect(await app.baseline()).toBe("none");
    await app.handle(command("one", 1));
    expect(await app.baseline()).toBe("none");
    expect(((await log(app)) as LogCommit[]).some((c) => c.legacy)).toBe(false);
  } finally {
    await store.close();
  }
});
