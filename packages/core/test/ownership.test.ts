import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite } from "@agentrail/store";
import { expect, it } from "vitest";

it("keeps exclusive ownership of a SQLite file until close", async () => {
  const dir = await mkdtemp(join(tmpdir(), "sf-p0-02-owner-"));
  const file = join(dir, "store.db");
  try {
    await (await openSqlite(file)).close();
    const first = await openSqlite(file);
    try {
      await expect(openSqlite(file)).rejects.toThrow(/locked|busy/i);
    } finally {
      await first.close();
    }
    await (await openSqlite(file)).close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
