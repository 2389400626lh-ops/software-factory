// `ReplicaLog` over core's engine, on a SQLite file: what it answers before and after `start`,
// how it reports another authority, and `rebuild`, which recreates the store (a replica's store
// is disposable; core can't empty one).
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { engine } from "@agentrail/core";
import { openSqlite } from "@agentrail/store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { toy } from "../../core/test/toy.ts";
import { phase1 } from "../../store/test/phase1.ts";
import { replicaLog, sqliteReplicaStore } from "../src/index.ts";
import { AUTHORITY, add, allCommits, MINI, notes, sqliteOpen } from "./support.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sfs-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A coordinator's commits, made in memory. */
async function someCommits() {
  const store = await openSqlite(sqliteOpen, ":memory:");
  try {
    const app = engine(store, "writer", notes, () => 100, { identity: MINI });
    await app.handle(add("k1", "hello"));
    await app.handle(add("k2", "world"));
    return await allCommits(app);
  } finally {
    await store.close();
  }
}

const open = (path: string, exportDir = join(dir, "exports")) =>
  replicaLog({
    store: sqliteReplicaStore({
      open: sqliteOpen,
      path,
      node: "laptop",
      domain: notes,
      clock: () => 100,
    }),
    exportDir,
    clock: () => Date.UTC(2026, 10, 25, 12, 0, 0),
  });

describe("a replica's log", () => {
  it("binds the first authority it is given, ingests its commits, and reports any other as a fork", async () => {
    const commits = await someCommits();
    const log = await open(join(dir, "replica.db"));
    try {
      expect(await log.last()).toBeUndefined();
      expect(await log.baseline()).toBe(false);
      expect(await log.authority()).toEqual({ state: "replica" });
      // Before it follows anyone, only `start` could say whom to follow: any other commit is
      // no one's.
      expect(await log.ingest(commits[1], "mini")).toEqual({ ok: false, error: "not-followed" });

      expect(await log.follow(AUTHORITY)).toEqual({ ok: true, value: { epoch: 1 } });
      expect(await log.follow(AUTHORITY)).toEqual({ ok: true, value: { epoch: 1 } });
      for (const other of [
        { writer: "other" },
        { key: "test-key-other" },
        { coordinator: "mini2" },
      ])
        expect(await log.follow({ ...AUTHORITY, ...other })).toMatchObject({
          ok: false,
          error: { code: "fork" },
        });
      expect(await log.follow({ ...AUTHORITY, epoch: 0 })).toMatchObject({
        ok: false,
        error: { code: "invalid" },
      });

      for (const commit of commits)
        expect(await log.ingest(commit, "mini")).toEqual({ ok: true, inserted: true });
      expect(await log.ingest(commits[1], "mini")).toEqual({ ok: true, inserted: false });
      // The sender must be the coordinator it follows.
      expect(await log.ingest(commits[1], "laptop")).toEqual({ ok: false, error: "not-followed" });
      const head = commits.at(-1);
      expect(await log.last()).toEqual({ writer: "writer", seq: head?.seq, chain: head?.chain });
      expect(await log.baseline()).toBe(true);
      expect(await log.authority()).toEqual({ state: "replica", following: AUTHORITY });
    } finally {
      await log.close();
    }
  });

  it("rebuild exports the log, deletes the store's file and starts an empty one; what it follows is forgotten too", async () => {
    const commits = await someCommits();
    const path = join(dir, "replica.db");
    const log = await open(path);
    try {
      await log.follow(AUTHORITY);
      for (const commit of commits) await log.ingest(commit, "mini");
      const before = log.core();
      const inode = statSync(path).ino;

      const rebuilt = await log.rebuild();
      if (!rebuilt.ok) throw new Error(rebuilt.error.message);
      expect(rebuilt.value.exported).toBe(commits.length);
      expect(rebuilt.value.path).toBe(
        join(dir, "exports", "replica-log-2026-11-25T12-00-00-000Z.jsonl"),
      );
      const lines = readFileSync(rebuilt.value.path, "utf8").trimEnd().split("\n");
      expect(lines.map((line) => JSON.parse(line))).toEqual(commits);
      expect(statSync(rebuilt.value.path).mode & 0o777).toBe(0o600);
      expect(statSync(join(dir, "exports")).mode & 0o777).toBe(0o700);

      // A new store: nothing held, no baseline, no one followed, a new engine.
      expect(statSync(path).ino).not.toBe(inode);
      expect(log.core()).not.toBe(before);
      expect(await log.last()).toBeUndefined();
      expect(await log.baseline()).toBe(false);
      expect(await log.authority()).toEqual({ state: "replica" });
      expect((await log.core().history()).length).toBe(0);
      // So it can follow the coordinator again, or another one.
      expect((await log.follow({ ...AUTHORITY, key: "test-key-new" })).ok).toBe(true);

      // A second export in the same millisecond doesn't overwrite the first.
      const again = await log.rebuild();
      expect(again.ok && again.value).toEqual({
        exported: 0,
        path: join(dir, "exports", "replica-log-2026-11-25T12-00-00-000Z-1.jsonl"),
      });
      expect(readFileSync(rebuilt.value.path, "utf8").trimEnd().split("\n").length).toBe(
        commits.length,
      );
    } finally {
      await log.close();
    }
    // A closed log doesn't rebuild.
    expect(await log.rebuild()).toMatchObject({ ok: false, error: { code: "unavailable" } });
  });

  it("deletes nothing when the old log can't be exported", async () => {
    const commits = await someCommits();
    const path = join(dir, "replica.db");
    // Where the export should go is a file, not a directory.
    const blocked = join(dir, "exports");
    writeFileSync(blocked, "in the way");
    const log = await open(path, blocked);
    try {
      await log.follow(AUTHORITY);
      for (const commit of commits) await log.ingest(commit, "mini");
      const head = await log.last();
      const refused = await log.rebuild();
      expect(refused).toMatchObject({ ok: false, error: { code: "unavailable" } });
      expect(existsSync(path)).toBe(true);
      expect(await log.last()).toEqual(head);
      expect(await log.baseline()).toBe(true);
    } finally {
      await log.close();
    }
  });

  it("says a coordinator's store is not a replica's", async () => {
    const store = await openSqlite(sqliteOpen, ":memory:");
    const log = await replicaLog({
      store: {
        open: async () => ({
          core: engine(store, "writer", notes, () => 100, { identity: MINI }),
          close: () => store.close(),
        }),
        destroy: async () => {},
      },
      exportDir: join(dir, "exports"),
    });
    try {
      expect(await log.follow(AUTHORITY)).toMatchObject({
        ok: false,
        error: { code: "invalid", message: expect.stringContaining("coordinator's") },
      });
      expect(await log.authority()).toMatchObject({ state: "coordinator" });
    } finally {
      await log.close();
    }
  });

  it("refuses to rebuild a coordinator's store, whatever the engine on it was started as, before anything is deleted", async () => {
    // A coordinator's store on disk, with its log.
    const path = join(dir, "factory.db");
    const first = await openSqlite(sqliteOpen, path);
    const app = engine(first, "writer", notes, () => 100, { identity: MINI });
    await app.handle(add("k1", "hello"));
    const commits = await allCommits(app);
    await first.close();

    // A replica pointed at that path by mistake: the real replica store, real `destroy`.
    let destroyed = 0;
    const real = sqliteReplicaStore({ open: sqliteOpen, path, node: "laptop", domain: notes });
    const log = await replicaLog({
      store: {
        open: real.open,
        destroy: async () => {
          destroyed++;
          await real.destroy();
        },
      },
      exportDir: join(dir, "exports"),
    });
    try {
      expect(await log.rebuild()).toMatchObject({
        ok: false,
        error: { code: "invalid", message: expect.stringContaining("coordinator's") },
      });
      expect(destroyed).toBe(0);
      expect(existsSync(join(dir, "exports"))).toBe(false);
      // The log is still open on the same store, which still holds the coordinator's commits.
      expect(await log.last()).toMatchObject({ writer: "writer", seq: commits.length });
    } finally {
      await log.close();
    }
    const again = await openSqlite(sqliteOpen, path);
    try {
      const back = engine(again, "writer", notes, () => 100, { identity: MINI });
      expect(await allCommits(back)).toEqual(commits);
      expect((await back.handle(add("k2", "still here"))).ok).toBe(true);
    } finally {
      await again.close();
    }
  });

  it("pointed at a Phase 1 store, it reads it and changes nothing: no follow, no ingest and no rebuild, and the coordinator then migrates the whole store", () =>
    phase1("sqlite", async (openStore, path) => {
      const snapshot = async () => {
        const store = await openStore();
        try {
          return await store.transaction(async (tx) => ({
            version: await tx.schema?.(),
            clock: await tx.entries?.("clock"),
            receipts: await tx.entries?.("receipt"),
            projections: await tx.entries?.("projection"),
            commits: await tx.entries?.("commit"),
            authority: await tx.entries?.("authority"),
            pending: await tx.pending?.(),
            events: await tx.history(),
          }));
        } finally {
          await store.close();
        }
      };
      const asLeft = await snapshot();
      expect(asLeft).toMatchObject({ version: 2, commits: [], authority: [] });
      expect(asLeft.events.length).toBe(6);

      // The real replica store on the Phase 1 file, as `factory replica` would open it.
      const commits = await someCommits();
      let destroyed = 0;
      const real = sqliteReplicaStore({ open: sqliteOpen, path, node: "laptop", domain: toy });
      const log = await replicaLog({
        store: {
          open: real.open,
          destroy: async () => {
            destroyed++;
            await real.destroy();
          },
        },
        exportDir: join(dir, "exports"),
      });
      const refused = {
        ok: false,
        error: { code: "invalid", message: expect.stringContaining("no replica wrote") },
      };
      try {
        expect(await log.core().stored()).toEqual({ empty: false });
        expect(await log.last()).toBeUndefined();
        expect(await log.baseline()).toBe(false);
        expect(await log.authority()).toEqual({ state: "replica" });
        expect(await log.follow(AUTHORITY)).toMatchObject(refused);
        expect(await log.ingest(commits[0], "mini")).toEqual({ ok: false, error: "not-followed" });
        // Not marked a replica's by any of that, so still not a replica's to throw away.
        expect(await log.core().stored()).toEqual({ empty: false });
        expect(await log.rebuild()).toMatchObject(refused);
        expect(destroyed).toBe(0);
        expect(existsSync(join(dir, "exports"))).toBe(false);
      } finally {
        await log.close();
      }
      expect(await snapshot()).toEqual(asLeft);

      // Reopened as the coordinator: the full baseline over all six events.
      const store = await openStore();
      try {
        const app = engine(store, "test", toy, () => 300);
        expect(await app.baseline()).toEqual({ events: 6, receipts: 4, rows: 4 });
        const migrated = await allCommits(app);
        expect(migrated.length).toBe(9);
        expect(migrated.flatMap((c) => c.events)).toEqual(asLeft.events);
        expect(await app.stored()).toEqual({ role: "coordinator", empty: false });
      } finally {
        await store.close();
      }
    }));

  it("refuses to rebuild a store that holds history no replica wrote, and rebuilds one that holds nothing", async () => {
    // A solo store nobody bound, opened by a replica's engine: its events are the only copy.
    const path = join(dir, "solo.db");
    const first = await openSqlite(sqliteOpen, path);
    await first.transaction(async (tx) => {
      await tx.append({
        id: "old:1",
        node: "old",
        seq: 1,
        hlc: "0000000000000100-0000000000-old",
        stream: "board",
        type: "note.added",
        typeVersion: 1,
        actor: { kind: "user", id: "test-user" },
        occurredAt: new Date(100).toISOString(),
        payload: { text: "from before" },
      });
    });
    await first.close();
    let destroyed = 0;
    const real = sqliteReplicaStore({ open: sqliteOpen, path, node: "laptop", domain: notes });
    const counted = {
      open: real.open,
      destroy: async () => {
        destroyed++;
        await real.destroy();
      },
    };
    const log = await replicaLog({ store: counted, exportDir: join(dir, "exports") });
    try {
      expect(await log.rebuild()).toMatchObject({
        ok: false,
        error: { code: "invalid", message: expect.stringContaining("no replica wrote") },
      });
      expect(destroyed).toBe(0);
      expect((await log.core().history()).length).toBe(1);
    } finally {
      await log.close();
    }
    // A replica's store that has followed no one and holds nothing is still its to rebuild.
    const fresh = sqliteReplicaStore({
      open: sqliteOpen,
      path: join(dir, "fresh.db"),
      node: "laptop",
      domain: notes,
    });
    const empty = await replicaLog({ store: fresh, exportDir: join(dir, "exports") });
    try {
      expect(await empty.rebuild()).toMatchObject({ ok: true, value: { exported: 0 } });
    } finally {
      await empty.close();
    }
  });
});
