/**
 * A worker's local outbox (ADR-0014): reports it hasn't had an answer to yet. A report waits here
 * while the coordinator is unreachable and is sent again, byte for byte, on reconnect, so the
 * coordinator answers it from its receipt if it landed before (`duplicate`). The file outbox keeps
 * them across a worker restart; the memory one serves the one-process path and tests.
 */
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Fence } from "@agentrail/core";
import { sha256Hex } from "./canonical.ts";
import type { AttemptReport, LeaseId } from "./contract.ts";

export type OutboxEntry = {
  leaseId: LeaseId;
  fence: Fence;
  /** The report exactly as it is sent: a retry must carry the same bytes. */
  report: AttemptReport;
  /** The worker had already lost the lease (a refused renewal, its deadline): a refusal is expected. */
  lost: boolean;
};

export interface WorkerOutbox {
  put(entry: OutboxEntry): Promise<void>;
  delete(leaseId: string): Promise<void>;
  /** Oldest first. */
  list(): Promise<OutboxEntry[]>;
}

export function memoryOutbox(): WorkerOutbox {
  const entries = new Map<string, string>();
  return {
    async put(entry) {
      entries.set(entry.leaseId, JSON.stringify(entry));
    },
    async delete(leaseId) {
      entries.delete(leaseId);
    },
    async list() {
      return [...entries.values()].map((e) => JSON.parse(e) as OutboxEntry);
    },
  };
}

/**
 * One JSON file per report in `dir` (created 0700), written to a temporary name and renamed, so
 * a crash leaves the old file or the new one. Reports hold no secrets: the outcome and the fence.
 */
export function fileOutbox(dir: string): WorkerOutbox {
  const ready = mkdir(dir, { recursive: true, mode: 0o700 });
  const file = (leaseId: string) => join(dir, `${sha256Hex(leaseId)}.json`);
  return {
    async put(entry) {
      await ready;
      const target = file(entry.leaseId);
      const temp = `${target}.${process.pid}.tmp`;
      await writeFile(temp, `${JSON.stringify({ ...entry, at: Date.now() })}\n`, { mode: 0o600 });
      await rename(temp, target);
    },
    async delete(leaseId) {
      await ready;
      await rm(file(leaseId), { force: true });
    },
    async list() {
      await ready;
      const out: (OutboxEntry & { at: number })[] = [];
      for (const name of await readdir(dir)) {
        if (!name.endsWith(".json")) continue;
        try {
          out.push(JSON.parse(await readFile(join(dir, name), "utf8")));
        } catch {
          // A file that isn't a whole entry was never renamed into place.
        }
      }
      return out.sort((a, b) => a.at - b.at).map(({ at: _at, ...entry }) => entry);
    },
  };
}
