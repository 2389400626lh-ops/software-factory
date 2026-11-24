import { randomUUID } from "node:crypto";
import { type EventStore, openPostgres, openSqlite } from "@agentrail/store";
import pg from "pg";

export const pgUrl = process.env.SF_P0_02_PG_URL;
export const backends = pgUrl ? (["sqlite", "postgres"] as const) : (["sqlite"] as const);
export type Backend = "sqlite" | "postgres";

export async function withStores<T>(
  kind: Backend,
  work: (open: () => Promise<EventStore>, schema: string) => Promise<T>,
) {
  if (kind === "sqlite") return work(() => openSqlite(":memory:"), "");
  if (!pgUrl) throw new Error("Set SF_P0_02_PG_URL for Postgres tests");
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
