// The queue's read side: the rows due, in queue order, a page at a time, and `next` past keys
// the caller holds back, however many there are (P2-R1c: a `not in` list stopped SQLite at
// 32,766 keys).
import { describe, expect, it } from "vitest";
import { backends, withStores } from "../../core/test/stores.ts";
import type { Pending } from "../src/index.ts";

const row = (kind: Pending["kind"], key: string, due = 0): Pending => ({
  kind,
  key,
  due,
  body: JSON.stringify({ key }),
});
/** More keys than SQLite binds to one statement (32,766). */
const MANY = 32_800;

for (const backend of backends)
  describe(`the queue on ${backend}`, () => {
    it("pages the rows due in queue order: effects as enqueued or last deferred, timers by when they are due", () =>
      withStores(backend, async (open) => {
        const store = await open();
        try {
          await store.transaction(async (tx) => {
            for (const key of ["a", "b", "c", "d", "e"]) await tx.enqueue(row("effect", key));
            await tx.enqueue(row("timer", "late", 30));
            await tx.enqueue(row("timer", "early", 10));
            await tx.enqueue(row("timer", "same", 10));
            await tx.enqueue(row("effect", "later", 500));
            // Deferred and due again: at the back. Finished: gone.
            await tx.deferEffect("b", 50);
            await tx.finish("effect", "d");
          });
          await store.transaction(async (tx) => {
            const due = tx.due?.bind(tx);
            if (!due) throw new Error("a SQL store pages its queue");
            const keys = async (...args: Parameters<typeof due>) =>
              (await due(...args)).map((r) => r.key);
            expect(await keys("effect", 100, 10, 0)).toEqual(["a", "c", "e", "b"]);
            expect(await keys("effect", 49, 10, 0)).toEqual(["a", "c", "e"]);
            expect(await keys("effect", 500, 10, 0)).toEqual(["a", "c", "e", "later", "b"]);
            // Pages line up, and the first row of the first page is `next`'s.
            expect(await keys("effect", 100, 2, 0)).toEqual(["a", "c"]);
            expect(await keys("effect", 100, 2, 2)).toEqual(["e", "b"]);
            expect(await keys("effect", 100, 2, 4)).toEqual([]);
            expect(await due("effect", 100, 1, 0)).toEqual([await tx.next("effect", 100)]);
            expect(await due("effect", 100, 1, 3)).toEqual([row("effect", "b", 50)]);
            expect(await keys("timer", 100, 10, 0)).toEqual(["early", "same", "late"]);
            expect(await keys("timer", 20, 1, 1)).toEqual(["same"]);
            expect((await tx.next("timer", 100))?.key).toBe("early");

            // `next` passes excluded keys over, wherever they are in the order.
            expect((await tx.next("effect", 100, ["a"]))?.key).toBe("c");
            expect((await tx.next("effect", 100, ["a", "c", "e"]))?.key).toBe("b");
            expect((await tx.next("effect", 100, ["c", "nothing"]))?.key).toBe("a");
            expect(await tx.next("effect", 100, ["a", "b", "c", "e"])).toBeUndefined();
            expect((await tx.next("timer", 100, ["early"]))?.key).toBe("same");
          });
        } finally {
          await store.close();
        }
      }));

    it(
      "next passes over more excluded keys than a statement takes parameters and gives the row behind them",
      () =>
        withStores(backend, async (open) => {
          const store = await open();
          // Postgres takes 65,535 parameters and a round trip per row: enough rows there to
          // cross several of `next`'s pages.
          const count = backend === "sqlite" ? MANY : 2_500;
          const excluded = Array.from({ length: count }, (_, i) => `held-${i}`);
          try {
            await store.transaction(async (tx) => {
              for (const key of excluded) await tx.enqueue(row("effect", key));
              await tx.enqueue(row("effect", "behind"));
            });
            await store.transaction(async (tx) => {
              expect(await tx.next("effect", 0, excluded)).toEqual(row("effect", "behind"));
              expect(await tx.next("effect", 0, [...excluded, "behind"])).toBeUndefined();
              expect((await tx.next("effect", 0, excluded.slice(1)))?.key).toBe("held-0");
              expect((await tx.next("effect", 0))?.key).toBe("held-0");
            });
          } finally {
            await store.close();
          }
        }),
      120_000,
    );
  });
