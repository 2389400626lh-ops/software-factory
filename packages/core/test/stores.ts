import { randomUUID } from "node:crypto";
import { type EventStore, openPostgres, openSqlite } from "@agentrail/store";
import pg from "pg";

// The test edge picks the SQLite driver for this runtime. The store takes it as an argument.
// Each import is lazy, so Bun never loads node:sqlite and Node never loads bun:sqlite.
export const sqliteOpen = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;

export const pgUrl = process.env.SF_TEST_POSTGRES_URL;
export const backends = pgUrl ? (["sqlite", "postgres"] as const) : (["sqlite"] as const);
if (!pgUrl) {
  console.warn("[core tests] Postgres tests SKIPPED: set SF_TEST_POSTGRES_URL to run them");
}
export type Backend = "sqlite" | "postgres";

export async function withStores<T>(
  kind: Backend,
  work: (open: () => Promise<EventStore>, schema: string) => Promise<T>,
) {
  if (kind === "sqlite") return work(() => openSqlite(sqliteOpen, ":memory:"), "");
  if (!pgUrl) throw new Error("Set SF_TEST_POSTGRES_URL for Postgres tests");
  const schema = `p002_${randomUUID().replaceAll("-", "")}`;
  const admin = new pg.Pool({ connectionString: pgUrl, max: 1 });
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    return await work(
      () => openPostgres({ connectionString: pgUrl, options: `-c search_path=${schema}` }),
      schema,
    );
  } finally {
    try {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await admin.end();
    }
  }
}
