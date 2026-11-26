import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  linkSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import type { ReplayCache } from "./client-auth.ts";
import type { RunRecord, RunStore } from "./runs.ts";

export function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

/** Directory must exist and belong to the coordinator. Publish only complete, synced files. */
export function writePrivateFile(path: string, data: Uint8Array, exclusive = false): void {
  const temp = `${path}.${randomUUID()}.tmp`;
  const file = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(file, data);
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    if (exclusive) linkSync(temp, path);
    else renameSync(temp, path);
    const directory = openSync(dirname(path), constants.O_RDONLY);
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
  } finally {
    rmSync(temp, { force: true });
  }
}

/** Small local deployment, one coordinator writer per file. */
export function createFileRunStore(
  path: string,
  now = () => Math.floor(Date.now() / 1000),
): RunStore {
  type Stored = Omit<RunRecord, "tokens"> & {
    pruneAfter?: number;
    tokens: [string, { exp: number; leaseId?: string }][];
  };
  function load(): Map<string, Stored> {
    try {
      return new Map(JSON.parse(readFileSync(path, "utf8")));
    } catch (error) {
      if (missing(error)) return new Map();
      throw error;
    }
  }
  return {
    *entries() {
      for (const [id, row] of load()) yield [id, { ...row, tokens: new Map(row.tokens) }];
    },
    get(id) {
      const row = load().get(id);
      return row && { ...row, tokens: new Map(row.tokens) };
    },
    set(id, record) {
      const records = load();
      const previous = records.get(id);
      const row: Stored = { ...record, tokens: [...record.tokens] };
      records.set(id, row);
      const at = now();
      for (const [key, ended] of records) {
        if (!ended.ended) continue;
        if (ended.pruneAfter === undefined) {
          // Also stamp legacy tombstones on their first write after upgrade.
          let until = at + 86400;
          for (const lease of ended.leases) until = Math.max(until, lease.cap);
          if (key === id && previous) {
            for (const [, token] of previous.tokens) until = Math.max(until, token.exp);
          }
          ended.pruneAfter = until;
        }
        if (Math.max(ended.pruneAfter, ended.upstreamExpiry ?? 0) <= at && key !== id)
          records.delete(key);
      }
      writePrivateFile(path, Buffer.from(JSON.stringify([...records])));
    },
  };
}

/** A restart must not make an already-used gateway assertion or admin command usable again. */
export function createFileReplayCache(path: string): ReplayCache {
  return {
    claim(id, expiresAt, now) {
      let entries: Map<string, number>;
      try {
        entries = new Map(JSON.parse(readFileSync(path, "utf8")));
      } catch (error) {
        if (!missing(error)) throw error;
        entries = new Map();
      }
      if ((entries.get(id) ?? -Infinity) > now) return false;
      for (const [key, expiry] of entries) if (expiry <= now) entries.delete(key);
      if (entries.size >= 100_000) return false;
      entries.set(id, expiresAt);
      writePrivateFile(path, Buffer.from(JSON.stringify([...entries])));
      return true;
    },
  };
}
