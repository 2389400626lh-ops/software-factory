import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/**
 * One verification of a run at a time (R1 finding VER-07). A verification reads the run's
 * events, decides the next facts and appends them; two at once would read the same state and
 * both claim the next stage attempt. The lock is per log and run id, and module-wide, so two
 * verifiers built over the same log in one process also take turns. A waiting call then sees
 * what the first one recorded and reuses its result instead of repeating it.
 *
 * Processes that share a store (`factory up` and a `factory gate run` on the same state
 * directory) are not serialized by this; their pass ids still differ (see `passIdFor`).
 */
const held = new WeakMap<object, Map<string, Promise<void>>>();

export async function withRunLock<T>(
  log: object,
  runId: string,
  work: () => Promise<T>,
): Promise<T> {
  let runs = held.get(log);
  if (!runs) {
    runs = new Map();
    held.set(log, runs);
  }
  const before = runs.get(runId) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = before.then(() => mine);
  runs.set(runId, tail);
  await before;
  try {
    return await work();
  } finally {
    release();
    if (runs.get(runId) === tail) runs.delete(runId);
  }
}

// A dedicated SQLite connection holds the writer lock for this PR only. It never
// locks the event store, and the OS releases it even if the verifier crashes.
export async function withSimulationLock<T>(
  dir: string,
  runId: string,
  signal: AbortSignal,
  work: () => Promise<T>,
): Promise<T> {
  const driver = process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const db = driver.open(join(dir, `${runId}.lock.sqlite`));
  try {
    // Never block the event loop while a peer is polling Agentrail.
    db.prepare("PRAGMA busy_timeout = 0").all([]);
    const begin = db.prepare("BEGIN IMMEDIATE");
    for (;;) {
      signal.throwIfAborted();
      try {
        begin.run([]);
        break;
      } catch (error) {
        const sqlite = error as { code?: string; errcode?: number };
        if (sqlite.code !== "SQLITE_BUSY" && sqlite.errcode !== 5) throw error;
        await delay(100, undefined, { signal });
      }
    }
    return await work();
  } finally {
    db.close();
  }
}
