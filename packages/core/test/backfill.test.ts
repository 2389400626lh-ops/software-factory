/**
 * A versioned global projection (P2-F76, P2-R1 H6): a projection added to a domain whose stores
 * already hold events, or whose fold changed, is folded from the whole log once, in the writer's
 * first transaction, before anything that transaction decides reads it. A replica's engine never
 * writes it outside ingesting its coordinator's commits: a read folds it in memory, and the
 * transaction that ingests the next commit installs it.
 */
import type { EventStore } from "@agentrail/store";
import { describe, expect, it } from "vitest";
import { type Domain, engine } from "../src/index.ts";
import { add, coordinator, MINI, notes, replica, sync } from "./notes.ts";
import { backends, withStores } from "./stores.ts";

const TIMEOUT = 30_000;
const MARKER = "projection-version:count";
const ROW = JSON.stringify(["count"]);

/** The notes domain with a global `count` of the notes added, at `version`. */
function counting(version: number, weight = 1) {
  const folds = { n: 0 };
  const domain = {
    ...notes,
    projections: {
      ...notes.projections,
      count: {
        version,
        initial: 0,
        reduce: (n: number, e: { type: string }) => {
          folds.n++;
          return e.type === "note.added" ? n + weight : n;
        },
      },
    },
  } as unknown as Domain<Parameters<typeof notes.decide>[0]["body"], { count: number }>;
  return { domain, folds };
}

async function stored(store: EventStore) {
  return store.transaction(async (tx) => ({
    marker: await tx.get("clock", MARKER),
    row: await tx.get("projection", ROW),
  }));
}

for (const backend of backends) {
  describe(`a versioned projection on ${backend}`, () => {
    it(
      "is folded from the whole log in the writer's first transaction, once, and kept up from there",
      () =>
        withStores(backend, async (open) => {
          const store = await open();
          try {
            const clock = () => 1000;
            // An engine whose domain has no `count` writes three notes.
            const old = coordinator(store, clock);
            for (const text of ["a", "b", "c"]) await old.handle(add(`k-${text}`, text));
            expect(await stored(store)).toEqual({ marker: undefined, row: undefined });

            // The next version's engine: its first transaction folds the log.
            const v1 = counting(1);
            const now = engine(store, "writer", v1.domain, clock, { identity: MINI });
            expect((await now.projections("board")).count).toBe(3);
            expect(await stored(store)).toEqual({ marker: "1", row: "3" });
            expect((await now.handle(add("k-d", "d"))).ok).toBe(true);
            expect((await now.projections("board")).count).toBe(4);
            expect((await now.replay()).matches).toBe(true);

            // Installed once: a restart reads the row, folding nothing again.
            const again = counting(1);
            const restarted = engine(store, "writer", again.domain, clock, { identity: MINI });
            expect((await restarted.projections("board")).count).toBe(4);
            expect(again.folds.n).toBe(0);

            // A new version of its fold is folded from the whole log again, once.
            const v2 = counting(2, 10);
            const changed = engine(store, "writer", v2.domain, clock, { identity: MINI });
            expect((await changed.projections("board")).count).toBe(40);
            expect(await stored(store)).toEqual({ marker: "2", row: "40" });
          } finally {
            await store.close();
          }
        }),
      TIMEOUT,
    );

    it(
      "is complete from the first event on a new store",
      () =>
        withStores(backend, async (open) => {
          const store = await open();
          try {
            const v1 = counting(1);
            const app = engine(store, "writer", v1.domain, () => 1000, { identity: MINI });
            expect((await app.handle(add("k-a", "a"))).ok).toBe(true);
            expect(await stored(store)).toEqual({ marker: "1", row: "1" });
            expect((await app.replay()).matches).toBe(true);
          } finally {
            await store.close();
          }
        }),
      TIMEOUT,
    );

    it(
      "is folded in memory on a replica, which writes nothing until it ingests a commit",
      () =>
        withStores(backend, async (openSource) =>
          withStores(backend, async (openCopy) => {
            const source = await openSource();
            const copy = await openCopy();
            try {
              const clock = () => 1000;
              const writer = coordinator(source, clock);
              for (const text of ["a", "b"]) await writer.handle(add(`k-${text}`, text));
              // The replica follows and copies the log with the older domain.
              await sync(writer, await replica(copy, clock));
              expect(await stored(copy)).toEqual({ marker: undefined, row: undefined });

              // Its next version reads the fold, and a read writes nothing.
              const v1 = counting(1);
              const upgraded = engine(copy, "copy", v1.domain, clock, { role: "replica" });
              const rows = () => copy.transaction((tx) => tx.projectionRows());
              const before = await rows();
              expect((await upgraded.projections("board")).count).toBe(2);
              expect(await rows()).toEqual(before);
              expect(await stored(copy)).toEqual({ marker: undefined, row: undefined });

              // Ingesting the next commit, which writes the replica's rows anyway, installs it.
              await writer.handle(add("k-c", "c"));
              expect(await sync(writer, upgraded)).toBe(1);
              expect(await stored(copy)).toEqual({ marker: "1", row: "3" });
              expect((await upgraded.projections("board")).count).toBe(3);
            } finally {
              await copy.close();
              await source.close();
            }
          }),
        ),
      TIMEOUT,
    );
  });
}
