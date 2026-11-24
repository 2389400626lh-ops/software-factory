import { type Generated, type Kysely, sql } from "kysely";
import type { Bucket, Pending } from "./types.ts";

export interface Tables {
  sf_version: { version: number };
  sf_state: { bucket: Bucket; key: string; value: string };
  sf_event: {
    position: Generated<number | string>;
    id: string;
    node: string;
    seq: number;
    body: string;
  };
  sf_queue: Pending & { done: number };
}

// Serialize engine operations across PG connections, including first open.
// The transaction lock also releases automatically on connection loss.
export async function lock(db: Kysely<Tables>, postgres: boolean) {
  if (postgres) await sql`select pg_advisory_xact_lock(170206, 2)`.execute(db);
}

export async function migrate(db: Kysely<Tables>, postgres: boolean) {
  await db.transaction().execute(async (tx) => {
    await lock(tx, postgres);
    const schema = tx.schema;
    await schema
      .createTable("sf_version")
      .ifNotExists()
      .addColumn("version", "integer", (c) => c.primaryKey())
      .execute();
    const version = await tx.selectFrom("sf_version").selectAll().executeTakeFirst();
    if (version?.version === 1) return;
    if (version) throw new Error("Unsupported event store schema version");
    await schema
      .createTable("sf_state")
      .addColumn("bucket", "text", (c) => c.notNull())
      .addColumn("key", "text", (c) => c.notNull())
      .addColumn("value", "text", (c) => c.notNull())
      .addPrimaryKeyConstraint("sf_state_pk", ["bucket", "key"])
      .execute();
    await schema
      .createTable("sf_event")
      .addColumn("position", postgres ? "bigserial" : "integer", (c) => c.primaryKey())
      .addColumn("id", "text", (c) => c.unique().notNull())
      .addColumn("node", "text", (c) => c.notNull())
      .addColumn("seq", "bigint", (c) => c.notNull())
      .addColumn("body", "text", (c) => c.notNull())
      .addUniqueConstraint("sf_origin_seq", ["node", "seq"])
      .execute();
    await schema
      .createTable("sf_queue")
      .addColumn("kind", "text", (c) => c.notNull())
      .addColumn("key", "text", (c) => c.notNull())
      .addColumn("due", "double precision", (c) => c.notNull())
      .addColumn("done", "integer", (c) => c.notNull())
      .addColumn("body", "text", (c) => c.notNull())
      .addPrimaryKeyConstraint("sf_queue_pk", ["kind", "key"])
      .execute();
    await schema
      .createIndex("sf_due")
      .on("sf_queue")
      .columns(["kind", "done", "due", "key"])
      .execute();
    await tx.insertInto("sf_version").values({ version: 1 }).execute();
  });
}
