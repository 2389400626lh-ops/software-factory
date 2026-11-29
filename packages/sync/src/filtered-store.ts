import type { Sha256 } from "@agentrail/contracts";
import type { open } from "@agentrail/store/sqlite-node";
import { canonical, hashBytes } from "@agentrail/workflow";
import {
  cursorOf,
  type FCommit,
  type FCursor,
  type FRow,
  filteredCommit,
  genesis,
  nextCommit,
  VIEW,
} from "./filtered-contract.ts";

export type FilteredDatabase = ReturnType<typeof open>;
/** A distinct SQLite schema. The unsupported sf_version makes every existing
 * authoritative store opener refuse the file before migration or fencing. */
export function filteredStore(db: FilteredDatabase, source: string, stream: string) {
  const run = (sql: string, ...args: unknown[]) => db.prepare(sql).run(args);
  const all = (sql: string, ...args: unknown[]) =>
    db.prepare(sql).all(args) as Record<string, unknown>[];
  function atomic<T>(work: () => T): T {
    run("BEGIN IMMEDIATE");
    try {
      const value = work();
      run("COMMIT");
      return value;
    } catch (error) {
      run("ROLLBACK");
      throw error;
    }
  }
  const meta = (key: string) =>
    all("SELECT value FROM f_meta WHERE key=?", key)[0]?.value as string | undefined;
  const set = (key: string, value: string) =>
    run("INSERT OR REPLACE INTO f_meta VALUES (?,?)", key, value);
  run("PRAGMA secure_delete=ON");
  atomic(() => {
    const existing = all(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'",
    );
    const markFiltered = () => {
      run(
        "CREATE TABLE IF NOT EXISTS sf_state (bucket TEXT,key TEXT,value TEXT NOT NULL,PRIMARY KEY(bucket,key))",
      );
      run("INSERT OR REPLACE INTO sf_state VALUES (?,?,?)", "authority", "store-kind", VIEW);
    };
    if (existing.length) {
      if (
        !existing.some((r) => r.name === "f_meta") ||
        meta("kind") !== VIEW ||
        meta("source") !== source ||
        meta("stream") !== stream
      )
        throw new Error("filtered store identity mismatch");
      markFiltered();
      return;
    }
    run("CREATE TABLE sf_version (version INTEGER PRIMARY KEY)");
    run("INSERT INTO sf_version VALUES (-1)");
    run("CREATE TABLE f_meta (key TEXT PRIMARY KEY,value TEXT NOT NULL)");
    run("CREATE TABLE f_rows (kind TEXT,id TEXT,value TEXT,hash TEXT,PRIMARY KEY(kind,id))");
    run("CREATE INDEX f_hash ON f_rows(hash)");
    run("CREATE TABLE f_chain (seq INTEGER PRIMARY KEY,chain TEXT NOT NULL)");
    run("CREATE TABLE f_expired (hash TEXT PRIMARY KEY,at TEXT NOT NULL)");
    run("CREATE TABLE f_cache (hash TEXT PRIMARY KEY,bytes BLOB NOT NULL)");
    markFiltered();
    set("kind", VIEW);
    set("source", source);
    set("stream", stream);
    set("cursor", canonical(genesis(stream)));
  });
  const cursor = (): FCursor => JSON.parse(meta("cursor")!);
  const live = (hash: Sha256) => all("SELECT 1 FROM f_rows WHERE hash=? LIMIT 1", hash).length > 0;
  function apply(commits: FCommit[], head: FCursor, more: boolean) {
    atomic(() => {
      let prev = cursor();
      for (const c of commits) {
        if (!filteredCommit(c) || c.stream !== stream) throw new Error("invalid filtered commit");
        if (c.seq <= prev.seq) {
          const old = all("SELECT chain FROM f_chain WHERE seq=?", c.seq)[0];
          const parentChain =
            c.seq === 1
              ? genesis(stream).chain
              : all("SELECT chain FROM f_chain WHERE seq=?", c.seq - 1)[0]?.chain;
          if (
            old?.chain !== c.chain ||
            nextCommit({ ...prev, seq: c.seq - 1, chain: parentChain as Sha256 }, c.ops).chain !==
              c.chain
          )
            throw new Error("filtered fork");
          continue;
        }
        if (c.seq !== prev.seq + 1 || nextCommit(prev, c.ops).chain !== c.chain)
          throw new Error("filtered discontinuity");
        for (const op of c.ops) {
          const { kind, id } = op.op === "put" ? op.row : op;
          const prior = all("SELECT hash FROM f_rows WHERE kind=? AND id=?", kind, id)[0]?.hash;
          if (op.op === "delete") run("DELETE FROM f_rows WHERE kind=? AND id=?", kind, id);
          else {
            const row = op.row;
            if (prior && row.kind === "artifact" && row.expiredAt)
              run("INSERT OR REPLACE INTO f_expired VALUES (?,?)", prior, row.expiredAt);
            run(
              "INSERT OR REPLACE INTO f_rows VALUES (?,?,?,?)",
              kind,
              id,
              canonical(row),
              row.kind === "artifact" ? (row.blob?.sha256 ?? null) : null,
            );
          }
        }
        run("INSERT INTO f_chain VALUES (?,?)", c.seq, c.chain);
        prev = cursorOf(c);
      }
      if (
        head.view !== VIEW ||
        head.stream !== stream ||
        prev.seq > head.seq ||
        (prev.seq === head.seq && prev.chain !== head.chain) ||
        more !== prev.seq < head.seq ||
        (more && !commits.length)
      )
        throw new Error("invalid filtered head");
      run(
        "DELETE FROM f_cache WHERE NOT EXISTS (SELECT 1 FROM f_rows WHERE f_rows.hash=f_cache.hash)",
      );
      set("cursor", canonical(prev));
      if (!more) set("ready", "1");
    });
  }
  const ready = () => meta("ready") === "1";
  function availability(hash: Sha256) {
    if (!ready()) return { status: 503 } as const;
    if (live(hash)) return { status: 200 } as const;
    const at = all("SELECT at FROM f_expired WHERE hash=?", hash)[0]?.at;
    return at
      ? ({
          status: 410,
          tombstone: { sha256: hash, reason: "retention", tombstonedAt: String(at) },
        } as const)
      : ({ status: 404 } as const);
  }
  return {
    kind: VIEW,
    cursor,
    apply,
    ready,
    availability,
    rows: (): FRow[] =>
      ready()
        ? all("SELECT value FROM f_rows ORDER BY kind,id").map((r) => JSON.parse(String(r.value)))
        : [],
    cache(hash: Sha256, bytes: Uint8Array) {
      return atomic(() => {
        if (availability(hash).status !== 200 || hashBytes(bytes) !== hash) return false;
        run("INSERT OR REPLACE INTO f_cache VALUES (?,?)", hash, bytes);
        return true;
      });
    },
    cached(hash: Sha256) {
      return availability(hash).status === 200
        ? (all("SELECT bytes FROM f_cache WHERE hash=?", hash)[0]?.bytes as Uint8Array | undefined)
        : undefined;
    },
    close: () => db.close(),
  };
}
export type FilteredStore = ReturnType<typeof filteredStore>;
