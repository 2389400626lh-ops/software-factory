// Writes packages/store/test/fixtures/phase1-retry-store.json: a store as the Phase 1 engine
// left it after a post whose reply was lost, with only the retry's timer pending. The rows are
// Phase 1's own, so this runs Phase 1's code, from a checkout of it:
//
//   git archive da81607 | tar -x -C <dir> && (cd <dir> && bun install)
//   bun packages/core/test/phase1-retry.gen.ts <dir>
import { writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Kysely, SqliteDialect } from "kysely";
import type { engine as Engine } from "../src/index.ts";
import { forge, post, posts } from "./posts.ts";
import { sqliteOpen } from "./stores.ts";

const COMMIT = "da81607";
/** The forge's clock, and the engine's, when Phase 1 made the call. */
const POSTED_AT = 1_000_000;

const phase1 = process.argv[2];
if (!phase1) throw new Error("usage: phase1-retry.gen.ts <a checkout of Phase 1>");
const from = (path: string) => import(pathToFileURL(join(phase1, path)).href);
const core: { engine: typeof Engine } = await from("packages/core/src/index.ts");
const { openSqlite } = (await from("packages/store/src/index.ts")) as typeof import("@agentrail/store");
const { open } = (await from(
  `packages/store/src/sqlite-${process.versions.bun ? "bun" : "node"}.ts`,
)) as { open: typeof sqliteOpen };

const dir = await mkdtemp(join(tmpdir(), "sf-p2-f20-fixture-"));
try {
  const file = join(dir, "factory.db");
  const store = await openSqlite(open, file);
  const now = POSTED_AT;
  const remote = forge(() => now);
  const app = core.engine(store, "test", posts, () => now);
  const handled = await app.handle(post("first", "p1", "hello"));
  if (!handled.ok) throw new Error(handled.error);
  // The call reaches the forge, and the reply is lost: a failure that may have landed.
  const delivered = await app.dispatch((effect) => remote.lost(effect));
  if (delivered.status !== "recorded") throw new Error(delivered.status);
  await store.close();

  const db = new Kysely<Record<string, Record<string, unknown>>>({
    dialect: new SqliteDialect({ database: sqliteOpen(file) }),
  });
  try {
    const table = (name: string, order: string) =>
      db.selectFrom(name).selectAll().orderBy(order).execute();
    const fixture = {
      about: `A Phase 1 store (schema version 2), written by the Phase 1 engine at commit ${COMMIT} with the posts domain (packages/core/test/posts.ts) by packages/core/test/phase1-retry.gen.ts: generated, not hand-written. One post was asked for and its call got a transport error after the forge took the write (forge.written), so the row is finished and only the retry's timer is pending. Used by the legacy migration's retry test.`,
      version: await table("sf_version", "version"),
      events: await table("sf_event", "position"),
      queue: await table("sf_queue", "ordinal"),
      state: await table("sf_state", "bucket"),
      forge: { written: remote.written },
    };
    const out = new URL("../../store/test/fixtures/phase1-retry-store.json", import.meta.url);
    writeFileSync(out, `${JSON.stringify(fixture, null, 2)}\n`);
    console.log(`wrote ${out.pathname}: ${fixture.events.length} events`);
  } finally {
    await db.destroy();
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}
