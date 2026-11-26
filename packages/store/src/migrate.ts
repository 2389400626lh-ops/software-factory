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
  sf_queue: Pending & { done: number; ordinal: number };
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
    if (version?.version === SCHEMA_VERSION) return;
    if (version?.version === 2) {
      await legacyCommits(tx);
      return;
    }
    if (version?.version === 1) {
      await schema
        .alterTable("sf_queue")
        .addColumn("ordinal", "bigint", (c) => c.notNull().defaultTo(0))
        .execute();
      const cause = postgres
        ? sql`(sf_queue.body::json ->> 'cause')`
        : sql`json_extract(sf_queue.body, '$.cause')`;
      await sql`update sf_queue set ordinal = coalesce((select position from sf_event where id = ${cause}), 0)`.execute(
        tx,
      );
      await schema.dropIndex("sf_due").execute();
      await schema
        .createIndex("sf_due")
        .on("sf_queue")
        .columns(["kind", "done", "due", "ordinal", "key"])
        .execute();
      await schema.createIndex("sf_ordinal").on("sf_queue").column("ordinal").execute();
      await tx
        .insertInto("sf_state")
        .values({ bucket: "clock", key: "legacy-projections", value: "pending" })
        .execute();
      await legacyCommits(tx);
      return;
    }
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
      .addColumn("ordinal", "bigint", (c) => c.notNull())
      .addColumn("done", "integer", (c) => c.notNull())
      .addColumn("body", "text", (c) => c.notNull())
      .addPrimaryKeyConstraint("sf_queue_pk", ["kind", "key"])
      .execute();
    await schema
      .createIndex("sf_due")
      .on("sf_queue")
      .columns(["kind", "done", "due", "ordinal", "key"])
      .execute();
    await schema.createIndex("sf_ordinal").on("sf_queue").column("ordinal").execute();
    await tx.insertInto("sf_version").values({ version: SCHEMA_VERSION }).execute();
  });
}

/**
 * Version 3 adds the commit journal (ADR-0013). It needs no new table: the journal's rows are
 * `sf_state` rows in the `commit` bucket. What changes is that every transaction now records a
 * commit, so a store written by Phase 1 (versions 1 and 2) holds history with none. This marks
 * it; the engine imports that history as legacy commits in its first transaction, in one piece.
 * A Phase 1 binary refuses a version 3 store, so it can never append events without commits.
 */
const SCHEMA_VERSION = 3;
async function legacyCommits(tx: Kysely<Tables>) {
  await tx
    .insertInto("sf_state")
    .values({ bucket: "clock", key: "legacy-commits", value: "pending" })
    .execute();
  await tx.updateTable("sf_version").set({ version: SCHEMA_VERSION }).execute();
}
