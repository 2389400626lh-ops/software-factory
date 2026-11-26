// The commit journal (ADR-0013) on both stores, the row listings the Phase 1 import reads, and
// the schema version that marks a Phase 1 store for that import.
import { Kysely, PostgresDialect, SqliteDialect } from "kysely";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { backends, pgUrl, sqliteOpen, withStores } from "../../core/test/stores.ts";
import { journal } from "../src/index.ts";
import { migrate, type Tables } from "../src/migrate.ts";

const chain = (n: number) => `sha256:${String(n).padStart(64, "0")}`;

for (const backend of backends)
  describe(`the commit journal on ${backend}`, () => {
    it("keeps commits in order, by position and by reference, per writer", () =>
      withStores(backend, async (open) => {
        const store = await open();
        try {
          await store.transaction(async (tx) => {
            const log = journal(tx);
            expect(await log.head()).toBeUndefined();
            expect(await log.append({ writer: "a", seq: 1, chain: chain(1), body: "one" })).toBe(1);
            expect(await log.append({ writer: "b", seq: 1, chain: chain(2), body: "two" })).toBe(2);
            expect(await log.append({ writer: "a", seq: 2, chain: chain(3), body: "three" })).toBe(
              3,
            );
          });
          await store.transaction(async (tx) => {
            const log = journal(tx);
            expect(await log.head()).toEqual({ position: 3, writer: "a", seq: 2, chain: chain(3) });
            expect(await log.last("b")).toEqual({
              position: 2,
              writer: "b",
              seq: 1,
              chain: chain(2),
            });
            expect(await log.last("c")).toBeUndefined();
            expect(await log.find("a", 1)).toEqual({
              position: 1,
              writer: "a",
              seq: 1,
              chain: chain(1),
            });
            expect(await log.find("a", 3)).toBeUndefined();
            expect([await log.body(1), await log.body(2), await log.body(3)]).toEqual([
              "one",
              "two",
              "three",
            ]);
            expect(await log.body(4)).toBeUndefined();
          });
        } finally {
          await store.close();
        }
      }));

    it("refuses a gap, a repeat and a bad writer id, and rolls back with its transaction", () =>
      withStores(backend, async (open) => {
        const store = await open();
        try {
          const append = (writer: string, seq: number) =>
            store.transaction((tx) =>
              journal(tx).append({ writer, seq, chain: chain(seq), body: "" }),
            );
          await append("a", 1);
          await expect(append("a", 3)).rejects.toThrow("not the writer's next (2)");
          await expect(append("a", 1)).rejects.toThrow("not the writer's next (2)");
          await expect(append("b", 2)).rejects.toThrow("not the writer's next (1)");
          await expect(append("a:b", 1)).rejects.toThrow("invalid commit writer");
          await expect(
            store.transaction(async (tx) => {
              await journal(tx).append({ writer: "a", seq: 2, chain: chain(2), body: "lost" });
              throw new Error("crash before commit");
            }),
          ).rejects.toThrow("crash before commit");
          expect(await store.transaction((tx) => journal(tx).head())).toEqual({
            position: 1,
            writer: "a",
            seq: 1,
            chain: chain(1),
          });
        } finally {
          await store.close();
        }
      }));

    it("lists pending queue rows in queue order, and a bucket's rows by key", () =>
      withStores(backend, async (open) => {
        const store = await open();
        try {
          await store.transaction(async (tx) => {
            await tx.enqueue({ kind: "effect", key: "b", due: 0, body: "1" });
            await tx.enqueue({ kind: "timer", key: "t", due: 500, body: "2" });
            await tx.enqueue({ kind: "effect", key: "a", due: 0, body: "3" });
            await tx.enqueue({ kind: "timer", key: "gone", due: 1, body: "4" });
            await tx.enqueue({ kind: "timer", key: "bad", due: 1, body: "5" });
            await tx.finish("timer", "gone");
            await tx.failTimer("bad");
            // A deferred effect goes behind the rows already queued.
            await tx.deferEffect("b", 250);
            await tx.put("receipt", "k2", "two");
            await tx.put("receipt", "k1", "one");
            await tx.put("lease", "k0", "other bucket");
          });
          await store.transaction(async (tx) => {
            expect(await tx.pending?.()).toEqual([
              { kind: "timer", key: "t", due: 500, body: "2" },
              { kind: "effect", key: "a", due: 0, body: "3" },
              { kind: "effect", key: "b", due: 250, body: "1" },
            ]);
            expect(await tx.entries?.("receipt")).toEqual([
              { key: "k1", value: "one" },
              { key: "k2", value: "two" },
            ]);
          });
        } finally {
          await store.close();
        }
      }));

    it("marks a version 2 store for the legacy commit import, once, and a new store not at all", () =>
      withStores(backend, async (_open, schema) => {
        const dialect =
          backend === "postgres"
            ? new PostgresDialect({
                pool: new pg.Pool({ connectionString: pgUrl, options: `-c search_path=${schema}` }),
              })
            : new SqliteDialect({ database: sqliteOpen(":memory:") });
        const db = new Kysely<Tables>({ dialect });
        const flag = () =>
          db
            .selectFrom("sf_state")
            .select("value")
            .where("bucket", "=", "clock")
            .where("key", "=", "legacy-commits")
            .execute();
        try {
          await migrate(db, backend === "postgres");
          expect(await db.selectFrom("sf_version").select("version").execute()).toEqual([
            { version: 3 },
          ]);
          expect(await flag()).toEqual([]);
          // What Phase 1 left: the same tables at version 2.
          await db.updateTable("sf_version").set({ version: 2 }).execute();
          await migrate(db, backend === "postgres");
          await migrate(db, backend === "postgres");
          expect(await db.selectFrom("sf_version").select("version").execute()).toEqual([
            { version: 3 },
          ]);
          expect(await flag()).toEqual([{ value: "pending" }]);
        } finally {
          await db.destroy();
        }
      }));
  });
