import { chmodSync, closeSync, fchmodSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import type { SqliteOpen } from "@agentrail/store";
import {
  type Delivery,
  deliveryPage,
  pageSize,
  payloadSize,
  type RelayStore,
  retention,
} from "./storage.ts";

/** The caller selects @agentrail/store/sqlite-node or sqlite-bun (ADR-0007). */
export function sqliteRelayStore(open: SqliteOpen, path: string): RelayStore & { close(): void } {
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const fd = openSync(path, "a", 0o600);
    try {
      fchmodSync(fd, 0o600);
    } finally {
      closeSync(fd);
    }
  }
  const db = open(path);
  function run(sql: string, ...args: unknown[]) {
    return db.prepare(sql).run(args);
  }
  function rows<T>(sql: string, ...args: unknown[]) {
    return db.prepare(sql).all(args) as T[];
  }
  function atomic<T>(work: () => T) {
    run("BEGIN IMMEDIATE");
    try {
      const result = work();
      run("COMMIT");
      return result;
    } catch (error) {
      run("ROLLBACK");
      throw error;
    }
  }
  try {
    if (path !== ":memory:") chmodSync(path, 0o600);
    atomic(() => {
      run(
        "CREATE TABLE IF NOT EXISTS relay_endpoint (id TEXT PRIMARY KEY, key TEXT NOT NULL, seq INTEGER NOT NULL DEFAULT 0, acked INTEGER NOT NULL DEFAULT 0, dropped INTEGER NOT NULL DEFAULT 0)",
      );
      run(
        "CREATE TABLE IF NOT EXISTS relay_delivery (id TEXT, seq INTEGER, receivedAt INTEGER NOT NULL, headers TEXT NOT NULL, body BLOB NOT NULL, size INTEGER NOT NULL, PRIMARY KEY(id,seq))",
      );
      run(
        "CREATE TABLE IF NOT EXISTS relay_nonce (id TEXT, nonce TEXT, expires INTEGER NOT NULL, PRIMARY KEY(id,nonce))",
      );
      run("CREATE INDEX IF NOT EXISTS relay_nonce_expiry ON relay_nonce(expires)");
    });
  } catch (error) {
    db.close();
    throw error;
  }
  function expire(id: string, now: number) {
    const { changes } = run(
      "DELETE FROM relay_delivery WHERE id=? AND receivedAt<=?",
      id,
      now - retention.ageMs,
    );
    if (Number(changes))
      run("UPDATE relay_endpoint SET dropped=dropped+? WHERE id=?", Number(changes), id);
  }
  return {
    register(id, key) {
      run("INSERT INTO relay_endpoint(id,key) VALUES (?,?)", id, key);
    },
    key(id) {
      return rows<{ key: string }>("SELECT key FROM relay_endpoint WHERE id=?", id)[0]?.key;
    },
    append(id, p) {
      atomic(() => {
        const [endpoint] = rows<{ seq: number }>(
          "UPDATE relay_endpoint SET seq=seq+1 WHERE id=? RETURNING seq",
          id,
        );
        if (!endpoint) throw Error("Unknown relay endpoint");
        run(
          "INSERT INTO relay_delivery VALUES (?,?,?,?,?,?)",
          id,
          endpoint.seq,
          p.receivedAt,
          JSON.stringify(p.headers),
          p.body,
          payloadSize(p),
        );
        expire(id, p.receivedAt);
        // Keep the longest suffix fitting both limits, including header bytes.
        const { changes } = run(
          `DELETE FROM relay_delivery WHERE id=? AND seq IN (
          SELECT seq FROM (SELECT seq, row_number() OVER w AS n, sum(size) OVER w AS bytes
          FROM relay_delivery WHERE id=? WINDOW w AS (ORDER BY seq DESC))
          WHERE n>? OR bytes>?)`,
          id,
          id,
          retention.count,
          retention.bytes,
        );
        if (Number(changes))
          run("UPDATE relay_endpoint SET dropped=dropped+? WHERE id=?", Number(changes), id);
      });
    },
    pull(id, after, now) {
      return atomic(() => {
        expire(id, now);
        const [endpoint] = rows<{ dropped: number; seq: number; acked: number }>(
          "SELECT dropped,seq,acked FROM relay_endpoint WHERE id=?",
          id,
        );
        if (!endpoint) throw Error("Unknown relay endpoint");
        const deliveries = rows<Omit<Delivery, "headers"> & { headers: string }>(
          "SELECT seq,receivedAt,headers,body FROM relay_delivery WHERE id=? AND seq>? ORDER BY seq LIMIT ?",
          id,
          after,
          pageSize,
        );
        return deliveryPage(
          endpoint,
          after,
          deliveries.map((r) => ({ ...r, headers: JSON.parse(r.headers) })),
        );
      });
    },
    ack(id, through) {
      atomic(() => {
        run("DELETE FROM relay_delivery WHERE id=? AND seq<=?", id, through);
        run("UPDATE relay_endpoint SET acked=max(acked,min(seq,?)) WHERE id=?", through, id);
      });
    },
    claimNonce(id, nonce, expires, now) {
      return (
        Number(
          run(
            "INSERT INTO relay_nonce VALUES (?,?,?) ON CONFLICT(id,nonce) DO UPDATE SET expires=excluded.expires WHERE relay_nonce.expires<?",
            id,
            nonce,
            expires,
            now,
          ).changes,
        ) === 1
      );
    },
    sweep(now) {
      atomic(() => {
        for (const { id } of rows<{ id: string }>("SELECT id FROM relay_endpoint")) expire(id, now);
        run("DELETE FROM relay_nonce WHERE expires<?", now);
      });
    },
    close() {
      db.close();
    },
  };
}
