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

export const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/phase1-store.json", import.meta.url), "utf8"),
) as {
  events: { id: string; node: string; seq: number; body: string }[];
  queue: Tables["sf_queue"][];
  state: Tables["sf_state"][];
};

export async function phase1<T>(
  backend: Backend,
  work: (open: () => Promise<EventStore>) => Promise<T>,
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
        for (const { id, node, seq, body } of fixture.events)
          await db.insertInto("sf_event").values({ id, node, seq, body }).execute();
        await db.insertInto("sf_queue").values(fixture.queue).execute();
        await db.insertInto("sf_state").values(fixture.state).execute();
        await db.updateTable("sf_version").set({ version: 2 }).execute();
      } finally {
        await db.destroy();
      }
      return work(() =>
        backend === "postgres"
          ? openPostgres({ connectionString: pgUrl, options: `-c search_path=${schema}` })
          : openSqlite(sqliteOpen, file),
      );
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
