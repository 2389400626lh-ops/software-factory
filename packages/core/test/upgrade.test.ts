// What the upgrade of a Phase 1 store must not lose (P2-R1c): an effect Phase 1 may have
// delivered and a pending retry asks for again; a store a replica's engine was pointed at; and a
// store solo mode promoted, which no team's coordinator takes. The fixtures are real Phase 1
// stores' rows (packages/store/test/fixtures; each file says how it was made).
import { type EventStore, openSqlite } from "@agentrail/store";
import { describe, expect, it } from "vitest";
import { EMPTY, fixture, phase1, retryFixture } from "../../store/test/phase1.ts";
import { type Delivered, engine, type Json, PromotedStore } from "../src/index.ts";
import { log } from "./notes.ts";
import { AMBIGUITY_MS, forge, post, posts, RETRY_MS } from "./posts.ts";
import { backends, sqliteOpen } from "./stores.ts";
import { command, toy } from "./toy.ts";

const TIMEOUT = 60_000;
const BASELINE = { events: 6, receipts: 4, rows: 4 };
const MINI = { coordinator: "mini", key: "test-key-mini" };
const AUTHORITY = { epoch: 1, ...MINI, writer: "writer", how: "initial" } as const;

/** Everything a store holds that an upgrade, a binding or a migration would change. */
const snapshot = (store: EventStore) =>
  store.transaction(async (tx) => ({
    version: await tx.schema?.(),
    clock: await tx.entries?.("clock"),
    receipts: await tx.entries?.("receipt"),
    projections: await tx.entries?.("projection"),
    commits: await tx.entries?.("commit"),
    authority: await tx.entries?.("authority"),
    pending: await tx.pending?.(),
    events: (await tx.history()).length,
  }));

for (const backend of backends)
  describe(`upgrading a Phase 1 store on ${backend}`, () => {
    it(
      "holds the row a pending retry timer asks for after the upgrade: a write that landed before it and shows 45 s later is posted once",
      () =>
        phase1(
          backend,
          async (open) => {
            // Phase 1 made the call at `posted`: the forge took the write, the reply was lost,
            // and the failure set a retry 30 s on. Its outbox row is finished; Phase 1 recorded
            // no attempt. The write shows to a search from 45 s.
            const posted = retryFixture.forge.written[0]?.at ?? 0;
            const store = await open();
            try {
              let now = posted + 1_000;
              let mono = 0;
              const remote = forge(() => now, structuredClone(retryFixture.forge.written));
              const delivered: Delivered[] = [];
              const deliver = (effect: Delivered): Promise<Json> => {
                delivered.push(effect);
                return remote.lookup(effect);
              };
              const start = () =>
                engine(store, "test", posts, () => now, { monotonic: () => mono });
              const app = start();
              expect(await app.baseline()).toEqual({ events: 3, receipts: 1, rows: 1 });
              // The migration kept the effect Phase 1 asked for: it may be at the forge.
              expect(await store.transaction((tx) => tx.get("clock", "legacy-effect-keys"))).toBe(
                JSON.stringify(["p1"]),
              );
              expect(await app.dispatch(deliver)).toEqual({ status: "idle" });
              expect(await app.fireTimer()).toBe(false);

              // 30 s: the retry fires and asks for the post again, in a new row.
              now = posted + RETRY_MS;
              mono = RETRY_MS - 1_000;
              expect(await app.fireTimer()).toBe(true);
              expect((await app.history()).map((e) => e.type)).toEqual([
                "post.requested",
                "post.failed",
                "retry.set",
                "retry.fired",
                "post.requested",
              ]);
              // Delivered now, its search would find nothing and it would post a second time.
              expect(await app.dispatch(deliver)).toEqual({ status: "idle" });
              expect(delivered).toEqual([]);
              // A post Phase 1 never asked for is a first delivery, taken past the held row.
              expect((await app.handle(post("second", "p2", "new"))).ok).toBe(true);
              expect(await app.dispatch(deliver)).toEqual({ status: "recorded", key: "p2@test:6" });

              // 45 s: the first write shows. The row still waits out the two minutes, on this
              // process's clock, and on a restarted process's from its own start.
              now = posted + 45_000;
              mono = 44_000;
              expect(await app.dispatch(deliver)).toEqual({ status: "idle" });
              mono = AMBIGUITY_MS - 1;
              expect(await app.dispatch(deliver)).toEqual({ status: "idle" });
              const base = mono;
              const again = start();
              mono = base + AMBIGUITY_MS - 1;
              expect(await again.dispatch(deliver)).toEqual({ status: "idle" });
              mono = base + AMBIGUITY_MS;
              now = posted + 240_000;
              expect(await again.dispatch(deliver)).toEqual({
                status: "recorded",
                key: "p1@test:5",
              });
              expect(delivered.at(-1)).toMatchObject({
                key: "p1@test:5",
                redeliverAfterMs: AMBIGUITY_MS,
                effectKey: "p1",
                attempt: { n: 1, incarnation: again.incarnation },
              });
              // Its search found the first write, so there is exactly one post.
              expect(remote.written.filter((w) => w.id === "p1")).toEqual([
                { id: "p1", at: posted },
              ]);
              expect((await again.projections("wall")).posts.p1).toEqual({
                text: "hello",
                status: "done",
                tries: 2,
              });
              expect(await again.dispatch(deliver)).toEqual({ status: "idle" });
            } finally {
              await store.close();
            }
          },
          retryFixture,
        ),
      TIMEOUT,
    );

    it(
      "a replica's engine on a Phase 1 store reads it and changes nothing: it is not bound, not activated and follows nobody, and its coordinator then migrates all of it",
      () =>
        phase1(backend, async (open) => {
          const first = await open();
          let asLeft: Awaited<ReturnType<typeof snapshot>>;
          try {
            asLeft = await snapshot(first);
            expect(asLeft).toMatchObject({ version: 2, commits: [], authority: [], events: 6 });
            // The start of some coordinator's log, for the replica to be offered.
            const replica = engine(first, "laptop", toy, () => 300, { role: "replica" });
            const source = await openSqlite(sqliteOpen, ":memory:");
            const [start] = await log(
              engine(source, "writer", toy, () => 300, { identity: MINI }),
            ).finally(() => source.close());
            expect(start?.authority).toMatchObject({ kind: "start", authority: AUTHORITY });

            // Inspection, in every form a replica's process has.
            expect(await replica.stored()).toEqual({ empty: false });
            expect(await replica.authority()).toEqual({ state: "replica" });
            expect(await replica.baseline()).toBeUndefined();
            expect(await replica.head()).toBeUndefined();
            expect(await replica.commits(undefined, 10, 1 << 20)).toEqual({ commits: [] });
            expect(await snapshot(first)).toEqual(asLeft);

            // Initialisation: refused before anything is activated or bound.
            expect(await replica.follow(AUTHORITY)).toEqual({ ok: false, error: "populated" });
            expect(await replica.ingestCommit(start, "mini")).toEqual({
              ok: false,
              error: "not-followed",
            });
            expect(await replica.authority()).toEqual({ state: "replica" });
            expect(await replica.stored()).toEqual({ empty: false });
            expect(await snapshot(first)).toEqual(asLeft);
            // A coordinator's engine may ask what the store is without starting it, too.
            expect(await engine(first, "test", toy, () => 300).stored()).toEqual({ empty: false });
            expect(await snapshot(first)).toEqual(asLeft);
          } finally {
            await first.close();
          }

          // Reopened as the coordinator: the whole baseline, as if no replica had seen it.
          const store = await open();
          try {
            expect(await snapshot(store)).toEqual(asLeft);
            const app = engine(store, "test", toy, () => 300);
            expect(await app.baseline()).toEqual(BASELINE);
            const commits = await log(app);
            expect(commits.length).toBe(9);
            expect(commits.filter((c) => c.legacy).flatMap((c) => c.events)).toEqual(
              fixture.events.map((e) => JSON.parse(e.body)),
            );
            expect(commits.at(-1)?.authority).toMatchObject({ kind: "start", baseline: BASELINE });
            expect(await app.stored()).toEqual({ role: "coordinator", empty: false });
            expect((await app.replay()).matches).toBe(true);
            expect((await snapshot(store)).version).toBe(3);
          } finally {
            await store.close();
          }
        }),
      TIMEOUT,
    );

    it(
      "a store Phase 1 created and left empty becomes a replica's when it first follows, activated in that transaction and not before",
      () =>
        phase1(
          backend,
          async (open) => {
            const store = await open();
            try {
              const replica = engine(store, "laptop", toy, () => 300, { role: "replica" });
              expect(await replica.stored()).toEqual({ empty: true });
              expect(await replica.authority()).toEqual({ state: "replica" });
              expect(await replica.head()).toBeUndefined();
              // Read, and still Phase 1's: no version 3 store without an owner.
              expect(await snapshot(store)).toMatchObject({ version: 2, authority: [] });
              expect(await replica.follow({ ...AUTHORITY, epoch: 0 })).toEqual({
                ok: false,
                error: "invalid-authority",
              });
              expect(await snapshot(store)).toMatchObject({ version: 2, authority: [] });
              expect(await replica.follow(AUTHORITY)).toEqual({ ok: true, epoch: 1 });
              const bound = await snapshot(store);
              expect(bound.version).toBe(3);
              expect(bound.authority?.length).toBe(1);
              expect(await replica.stored()).toEqual({ role: "replica", empty: true });
              expect(await replica.authority()).toEqual({ state: "replica", following: AUTHORITY });
            } finally {
              await store.close();
            }
          },
          EMPTY,
        ).then(() =>
          // The same when the log's `start` is what binds it: a refused commit activates nothing.
          phase1(
            backend,
            async (open) => {
              const source = await openSqlite(sqliteOpen, ":memory:");
              const writer = engine(source, "writer", toy, () => 300, { identity: MINI });
              await writer.handle(command("one", 1));
              const [start, next] = await log(writer).finally(() => source.close());
              const store = await open();
              try {
                const replica = engine(store, "laptop", toy, () => 300, { role: "replica" });
                expect(await replica.ingestCommit(next, "mini")).toEqual({
                  ok: false,
                  error: "not-followed",
                });
                expect(await replica.ingestCommit(start, "laptop")).toEqual({
                  ok: false,
                  error: "not-followed",
                });
                expect(await snapshot(store)).toMatchObject({ version: 2, authority: [] });
                expect(await replica.ingestCommit(start, "mini")).toEqual({
                  ok: true,
                  inserted: true,
                });
                expect((await snapshot(store)).version).toBe(3);
                expect(await replica.stored()).toEqual({ role: "replica", empty: false });
                expect(await replica.ingestCommit(next, "mini")).toEqual({
                  ok: true,
                  inserted: true,
                });
              } finally {
                await store.close();
              }
            },
            EMPTY,
          ),
        ),
      TIMEOUT,
    );

    it(
      "a team's coordinator refuses a Phase 1 store that was promoted, before it migrates it; solo mode then migrates all of it",
      () =>
        phase1(backend, async (open) => {
          const store = await open();
          try {
            // Phase 1's `promote`: the lease generation, and nothing else.
            await store.transaction((tx) => tx.put("clock", "generation", "2"));
            const asLeft = await snapshot(store);
            const team = engine(store, "test", toy, () => 300, { identity: MINI });
            await expect(team.baseline()).rejects.toBeInstanceOf(PromotedStore);
            await expect(team.head()).rejects.toThrow(/lease generation is 2/);
            expect(await team.leases.claim("counter", "w1", 60_000)).toEqual({
              ok: false,
              error: "not-authority",
            });
            expect(await snapshot(store)).toEqual(asLeft);
            expect(asLeft.version).toBe(2);

            const solo = engine(store, "test", toy, () => 300);
            expect(await solo.baseline()).toEqual(BASELINE);
            expect((await log(solo)).length).toBe(9);
            expect(await solo.authority()).toMatchObject({
              state: "coordinator",
              authority: { epoch: 2, key: "" },
            });
            // Migrated, it is still a promoted solo store.
            await expect(team.head()).rejects.toBeInstanceOf(PromotedStore);
          } finally {
            await store.close();
          }
        }),
      TIMEOUT,
    );
  });
