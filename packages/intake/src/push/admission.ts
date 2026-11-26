import { randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { PushMatch } from "./matcher.ts";
import { digest } from "./signature.ts";

export type PushAdmission = { match: PushMatch; completed: boolean };

export interface PushAdmissionStore {
  get(deliveryId: string): PushAdmission | undefined;
  /** Atomically saves the first admission and its exact submission intent for this delivery. */
  commit(match: PushMatch): PushAdmission;
  pending(): Iterable<PushMatch>;
  complete(deliveryId: string): void;
}

const missing = (e: unknown) => (e as NodeJS.ErrnoException)?.code === "ENOENT";

function syncDirectory(path: string) {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Private outbox under the coordinator's state directory and its exclusive writer lock. */
export function openPushAdmissionStore(directory: string): PushAdmissionStore {
  try {
    mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
  }
  syncDirectory(dirname(directory));
  const path = (id: string, suffix: "pending" | "done") =>
    join(directory, `${digest(id).slice(7)}.${suffix}`);
  function read(filename: string): PushMatch | undefined {
    try {
      return JSON.parse(readFileSync(filename, "utf8")) as PushMatch;
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
  function get(deliveryId: string): PushAdmission | undefined {
    const completed = read(path(deliveryId, "done"));
    if (completed) return { match: completed, completed: true };
    const pending = read(path(deliveryId, "pending"));
    if (pending) {
      // Also covers a process that stopped after linking the file and before syncing its name.
      syncDirectory(directory);
      return { match: pending, completed: false };
    }
  }

  return {
    get,
    commit(match) {
      const id = match.record.deliveryId;
      const existing = get(id);
      if (existing) return existing;
      const temporary = join(directory, `.${randomUUID()}.tmp`);
      const fd = openSync(temporary, "wx", 0o600);
      try {
        try {
          writeFileSync(fd, JSON.stringify(match));
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        linkSync(temporary, path(id, "pending"));
        syncDirectory(directory);
      } finally {
        unlinkSync(temporary);
      }
      return { match, completed: false };
    },
    *pending() {
      for (const name of readdirSync(directory)) {
        if (!name.endsWith(".pending")) continue;
        const match = read(join(directory, name));
        if (match) {
          syncDirectory(directory);
          yield match;
        }
      }
    },
    complete(deliveryId) {
      try {
        renameSync(path(deliveryId, "pending"), path(deliveryId, "done"));
        syncDirectory(directory);
      } catch (error) {
        if (!missing(error) || !read(path(deliveryId, "done"))) throw error;
      }
    },
  };
}
