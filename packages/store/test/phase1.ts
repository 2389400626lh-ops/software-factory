// A store as Phase 1 left it: the rows of fixtures/phase1-store.json (written by the Phase 1
// engine; the file says how) at schema version 2, opened the way `factory up` opens a store.
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Kysely, PostgresDialect, SqliteDialect } from "kysely";
import pg from "pg";
import { type Backend, pgUrl, sqliteOpen, withStores } from "../../core/test/stores.ts";
import { type EventStore, openPostgres, openSqlite } from "../src/index.ts";
import { migrate, type Tables } from "../src/migrate.ts";

export type Phase1Rows = {
  events: { id: string; node: string; seq: number; body: string }[];
  queue: Tables["sf_queue"][];
  state: Tables["sf_state"][];
};
const read = (name: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));

export const fixture: Phase1Rows = read("phase1-store.json");
/**
 * A Phase 1 store whose one post got a transport error after the forge took the write
 * (`forge.written`): the row is finished, and only the retry's timer is pending.
 */
export const retryFixture: Phase1Rows & { forge: { written: { id: string; at: number }[] } } =
  read("phase1-retry-store.json");
/** A store Phase 1 created and wrote nothing to. */
export const EMPTY: Phase1Rows = { events: [], queue: [], state: [] };

/**
 * `work` is given how to open the store and, on SQLite, the file it is in (closed until `open`
 * is called, and between calls).
 */
export async function phase1<T>(
  backend: Backend,
  work: (open: () => Promise<EventStore>, file: string) => Promise<T>,
  rows: Phase1Rows = fixture,
) {
  const dir = await mkdtemp(join(tmpdir(), "sf-p2-01a-legacy-"));
  try {
    return await withStores(backend, async (_open, schema) => {
      const file = join(dir, "factory.db");
      const dialect =
        backend === "postgres"
          ? new PostgresDialect({
              pool: new pg.Pool({ connectionString: pgUrl, options: `-c search_path=${schema}` }),
            })
          : new SqliteDialect({ database: sqliteOpen(file) });
      const db = new Kysely<Tables>({ dialect });
      try {
        await migrate(db, backend === "postgres");
        for (const { id, node, seq, body } of rows.events)
          await db.insertInto("sf_event").values({ id, node, seq, body }).execute();
        if (rows.queue.length > 0) await db.insertInto("sf_queue").values(rows.queue).execute();
        if (rows.state.length > 0) await db.insertInto("sf_state").values(rows.state).execute();
        await db.updateTable("sf_version").set({ version: 2 }).execute();
      } finally {
        await db.destroy();
      }
      return work(
        () =>
          backend === "postgres"
            ? openPostgres({ connectionString: pgUrl, options: `-c search_path=${schema}` })
            : openSqlite(sqliteOpen, file),
        file,
      );
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
