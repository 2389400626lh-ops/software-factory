import { Kysely, PostgresDialect, SqliteDialect } from "kysely";
import pg from "pg";
import { expect, it } from "vitest";
import { backends, pgUrl, withStores } from "../../core/test/stores.ts";
import { migrate, type Tables } from "../src/migrate.ts";

for (const backend of backends)
  it(`refuses a future schema version on ${backend}`, async () =>
    withStores(backend, async (_open, schema) => {
      const sqlite = process.versions.bun
        ? await import("../src/sqlite-bun.ts")
        : await import("../src/sqlite-node.ts");
      const dialect =
        backend === "postgres"
          ? new PostgresDialect({
              pool: new pg.Pool({ connectionString: pgUrl, options: `-c search_path=${schema}` }),
            })
          : new SqliteDialect({ database: sqlite.open(":memory:") });
      const db = new Kysely<Tables>({ dialect });
      try {
        await migrate(db, backend === "postgres");
        await db.updateTable("sf_version").set({ version: 100 }).execute();
        await expect(migrate(db, backend === "postgres")).rejects.toThrow(
          "Unsupported event store schema version",
        );
        expect(await db.selectFrom("sf_version").select("version").execute()).toEqual([
          { version: 100 },
        ]);
      } finally {
        await db.destroy();
      }
    }));
