import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite } from "@agentrail/store";
import { expect, it } from "vitest";
import { sqliteOpen } from "./stores.ts";

it("keeps exclusive ownership of a SQLite file until close", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sf-p0-02-owner-"));
  const file = join(dir, "store.db");
  try {
    await (await openSqlite(sqliteOpen, file)).close();
    const first = await openSqlite(sqliteOpen, file);
    try {
      await expect(openSqlite(sqliteOpen, file)).rejects.toThrow(/locked|busy/i);
    } finally {
      await first.close();
    }
    await (await openSqlite(sqliteOpen, file)).close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
