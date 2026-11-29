import { closeSync, fchmodSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import type { WrappedKey } from "@agentrail/blobs";
import type { SqliteOpen } from "@agentrail/store";
import { packetBytes, type RelayPacket, type RelayScope } from "./packet.ts";
import { deliveryPage, pageSize, retention } from "./storage.ts";

export type StoredEndpoint = Readonly<
  RelayScope & {
    handle: string;
    mode: RelayPacket["mode"];
    pullPublicKey: string;
    uploadPublicKey: string | null;
    recipientKeyId: string | null;
  }
>;
type SpoolRow = {
  seq: number;
  packet: Uint8Array;
  keyRevision: number | null;
  kekVersion: string | null;
  wrapped: Uint8Array | null;
};

export function openHostedSpool(open: SqliteOpen, path: string) {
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
  const run = (sql: string, ...args: unknown[]) => Number(db.prepare(sql).run(args).changes);
  const rows = <T>(sql: string, ...args: unknown[]) => db.prepare(sql).all(args) as T[];
  function atomic<T>(work: () => T): T {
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
    run("PRAGMA busy_timeout=5000");
    atomic(() => {
      run(`CREATE TABLE IF NOT EXISTS hosted_relay_endpoint (
        handle TEXT PRIMARY KEY, tenantId TEXT NOT NULL, teamId TEXT NOT NULL, endpointId TEXT NOT NULL,
        mode TEXT NOT NULL, pullPublicKey TEXT NOT NULL UNIQUE, uploadPublicKey TEXT UNIQUE, recipientKeyId TEXT,
        seq INTEGER NOT NULL DEFAULT 0, acked INTEGER NOT NULL DEFAULT 0, dropped INTEGER NOT NULL DEFAULT 0,
        keyRevision INTEGER NOT NULL DEFAULT 0, rateUntil INTEGER NOT NULL DEFAULT 0, rateCount INTEGER NOT NULL DEFAULT 0,
        UNIQUE(tenantId,teamId,endpointId)
      )`);
      run(`CREATE TABLE IF NOT EXISTS hosted_relay_delivery (
        handle TEXT NOT NULL, seq INTEGER NOT NULL, receivedAt INTEGER NOT NULL, packet BLOB NOT NULL,
        size INTEGER NOT NULL, keyRevision INTEGER, PRIMARY KEY(handle,seq)
      )`);
      run(`CREATE TABLE IF NOT EXISTS hosted_relay_key (
        handle TEXT NOT NULL, revision INTEGER NOT NULL, kekVersion TEXT NOT NULL, wrapped BLOB NOT NULL,
        PRIMARY KEY(handle,revision)
      )`);
      run(`CREATE TABLE IF NOT EXISTS hosted_relay_nonce (
        handle TEXT NOT NULL, domain TEXT NOT NULL, nonce TEXT NOT NULL, expires INTEGER NOT NULL,
        PRIMARY KEY(handle,domain,nonce)
      )`);
      run("CREATE INDEX IF NOT EXISTS hosted_relay_nonce_expiry ON hosted_relay_nonce(expires)");
    });
  } catch (error) {
    db.close();
    throw error;
  }

  function dropped(handle: string, count: number) {
    if (count)
      run("UPDATE hosted_relay_endpoint SET dropped=dropped+? WHERE handle=?", count, handle);
  }
  function expire(handle: string, now: number) {
    dropped(
      handle,
      run(
        "DELETE FROM hosted_relay_delivery WHERE handle=? AND receivedAt<=?",
        handle,
        now - retention.ageMs,
      ),
    );
  }
  function collectKeys(handle: string) {
    run(
      `DELETE FROM hosted_relay_key WHERE handle=? AND NOT EXISTS (
      SELECT 1 FROM hosted_relay_delivery d WHERE d.handle=hosted_relay_key.handle AND d.keyRevision=hosted_relay_key.revision
    )`,
      handle,
    );
  }
  function claim(handle: string, domain: string, nonce: string, expires: number, now: number) {
    return (
      run(
        `INSERT INTO hosted_relay_nonce VALUES (?,?,?,?)
      ON CONFLICT(handle,domain,nonce) DO UPDATE SET expires=excluded.expires WHERE hosted_relay_nonce.expires<?`,
        handle,
        domain,
        nonce,
        expires,
        now,
      ) === 1
    );
  }
  return {
    register(endpoint: StoredEndpoint) {
      const {
        handle,
        tenantId,
        teamId,
        endpointId,
        mode,
        pullPublicKey,
        uploadPublicKey,
        recipientKeyId,
      } = endpoint;
      atomic(() => {
        if (
          rows(
            `SELECT 1 FROM hosted_relay_endpoint
          WHERE pullPublicKey IN (?,?) OR uploadPublicKey IN (?,?) LIMIT 1`,
            pullPublicKey,
            uploadPublicKey,
            pullPublicKey,
            uploadPublicKey,
          ).length
        )
          throw Error("Relay signing key already registered");
        run(
          `INSERT INTO hosted_relay_endpoint
          (handle,tenantId,teamId,endpointId,mode,pullPublicKey,uploadPublicKey,recipientKeyId)
          VALUES (?,?,?,?,?,?,?,?)`,
          handle,
          tenantId,
          teamId,
          endpointId,
          mode,
          pullPublicKey,
          uploadPublicKey,
          recipientKeyId,
        );
      });
    },
    resolve(handle: string) {
      return rows<StoredEndpoint>(
        `SELECT handle,tenantId,teamId,endpointId,mode,pullPublicKey,uploadPublicKey,recipientKeyId
        FROM hosted_relay_endpoint WHERE handle=?`,
        handle,
      )[0];
    },
    permit({ handle }: StoredEndpoint, now: number, rate: number) {
      return (
        run(
          `UPDATE hosted_relay_endpoint SET
        rateCount=CASE WHEN rateUntil<=? THEN 1 ELSE rateCount+1 END,
        rateUntil=CASE WHEN rateUntil<=? THEN ? ELSE rateUntil END
        WHERE handle=? AND (rateUntil<=? OR rateCount<?)`,
          now,
          now,
          now + 60000,
          handle,
          now,
          rate,
        ) === 1
      );
    },
    reserveKey({ handle }: StoredEndpoint) {
      const row = rows<{ keyRevision: number }>(
        `UPDATE hosted_relay_endpoint SET keyRevision=keyRevision+1
        WHERE handle=? AND keyRevision<? RETURNING keyRevision`,
        handle,
        Number.MAX_SAFE_INTEGER,
      )[0];
      if (!row) throw Error("Relay key revision exhausted");
      return row.keyRevision;
    },
    append(
      { handle }: StoredEndpoint,
      now: number,
      seal: (seq: number) => RelayPacket,
      key?: { revision: number; wrapped: WrappedKey },
      uploadId?: string,
    ) {
      atomic(() => {
        if (uploadId && !claim(handle, "upload-id", uploadId, now + retention.ageMs, now)) return;
        const row = rows<{ seq: number }>(
          `UPDATE hosted_relay_endpoint SET seq=seq+1
          WHERE handle=? AND seq<? RETURNING seq`,
          handle,
          Number.MAX_SAFE_INTEGER,
        )[0];
        if (!row) throw Error("Relay sequence exhausted");
        const packet = packetBytes(seal(row.seq));
        if (key) {
          run(
            "INSERT OR IGNORE INTO hosted_relay_key VALUES (?,?,?,?)",
            handle,
            key.revision,
            key.wrapped.kekVersion,
            key.wrapped.bytes,
          );
        }
        run(
          "INSERT INTO hosted_relay_delivery VALUES (?,?,?,?,?,?)",
          handle,
          row.seq,
          now,
          packet,
          packet.length,
          key?.revision ?? null,
        );
        expire(handle, now);
        dropped(
          handle,
          run(
            `DELETE FROM hosted_relay_delivery WHERE handle=? AND seq IN (
          SELECT seq FROM (
            SELECT seq, row_number() OVER (ORDER BY seq DESC) AS position,
              sum(size) OVER (ORDER BY seq DESC) AS bytes
            FROM hosted_relay_delivery WHERE handle=?
          ) WHERE position>? OR bytes>?
        )`,
            handle,
            handle,
            retention.count,
            retention.bytes,
          ),
        );
        collectKeys(handle);
      });
    },
    pull({ handle }: StoredEndpoint, after: number, now: number) {
      return atomic(() => {
        expire(handle, now);
        collectKeys(handle);
        const state = rows<{ seq: number; acked: number; dropped: number }>(
          "SELECT seq,acked,dropped FROM hosted_relay_endpoint WHERE handle=?",
          handle,
        )[0];
        if (!state) throw Error("Unknown relay endpoint");
        const deliveries = rows<SpoolRow>(
          `SELECT d.seq,d.packet,d.keyRevision,k.kekVersion,k.wrapped
          FROM hosted_relay_delivery d LEFT JOIN hosted_relay_key k
            ON k.handle=d.handle AND k.revision=d.keyRevision
          WHERE d.handle=? AND d.seq>? ORDER BY d.seq LIMIT ?`,
          handle,
          after,
          pageSize,
        );
        return deliveryPage(state, after, deliveries);
      });
    },
    ack({ handle }: StoredEndpoint, through: number) {
      atomic(() => {
        run("DELETE FROM hosted_relay_delivery WHERE handle=? AND seq<=?", handle, through);
        run(
          "UPDATE hosted_relay_endpoint SET acked=max(acked,min(seq,?)) WHERE handle=?",
          through,
          handle,
        );
        collectKeys(handle);
      });
    },
    claimNonce(
      { handle }: StoredEndpoint,
      domain: "coordinator" | "receiver",
      nonce: string,
      expires: number,
      now: number,
    ) {
      return claim(handle, domain, nonce, expires, now);
    },
    sweep(now: number) {
      atomic(() => {
        for (const { handle } of rows<{ handle: string }>(
          "SELECT handle FROM hosted_relay_endpoint",
        )) {
          expire(handle, now);
          collectKeys(handle);
        }
        run("DELETE FROM hosted_relay_nonce WHERE expires<?", now);
      });
    },
    close: () => db.close(),
  };
}
