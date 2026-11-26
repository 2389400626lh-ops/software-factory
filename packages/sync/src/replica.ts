/**
 * A replica's local log: `ReplicaLog` over core's engine (ADR-0013, ADR-0018).
 *
 * The engine does the work: `ingestCommit` checks a commit's writer, chain and place, appends its
 * events through the relayed checks, stores its receipts and applies its queue changes to queues
 * it never runs, all in one transaction. This module owns the store under it, because a replica's
 * store is disposable: core can't empty a store, so `rebuild` exports the log, closes the store,
 * deletes it and opens a new one, and the replicator copies the coordinator's log from the start.
 * The blob cache is a separate directory and is never touched.
 *
 * Only a replica's store is disposable. Before it deletes anything, `rebuild` reads what the
 * store itself records being (core's authority record, written once): a coordinator's store, or
 * one that holds history no replica wrote (a Phase 1 store), is the only copy of a log, and is
 * refused whatever this process was configured as. Such a store never becomes a replica's
 * either: core binds only an empty store to a coordinator (`follow`, `ingest`), and reading what
 * a store is (`stored`) changes nothing in it, so a Phase 1 store this module was pointed at is
 * still Phase 1's, for its coordinator to migrate.
 */
import { mkdir, open as openFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { NodeId } from "@agentrail/contracts";
import { type Domain, type EngineOptions, engine, type Json, type Views } from "@agentrail/core";
import { openSqlite, type SqliteOpen } from "@agentrail/store";
import type { AuthorityState, Result } from "@agentrail/workflow";
import { isStub, syncError } from "./codec.ts";
import type {
  Baseline,
  CommitRef,
  CommitStub,
  IngestResult,
  LogCommit,
  ReplicaLog,
  SyncError,
} from "./contract.ts";

/** The members of core's engine (P2-01a) a `ReplicaLog` uses. */
export interface ReplicaCore {
  ingestCommit(commit: unknown, sender: NodeId): Promise<IngestResult>;
  follow(
    authority: unknown,
  ): Promise<
    | { ok: true; epoch: number }
    | { ok: false; error: "invalid-authority" | "not-replica" | "populated" | "conflict" }
  >;
  authority(): Promise<AuthorityState>;
  baseline(): Promise<Baseline | undefined>;
  /** What the store itself records being, and whether it holds anything at all. */
  stored(): Promise<{ role?: "coordinator" | "replica"; empty: boolean }>;
  head(): Promise<CommitRef | undefined>;
  commits(
    after: CommitRef | undefined,
    limit: number,
    maxBytes: number,
  ): Promise<
    { commits: (LogCommit | CommitStub)[]; head?: CommitRef } | { error: "fork" | "ahead" }
  >;
}

/** An open replica store with the engine on it. */
export type OpenReplica<E extends ReplicaCore> = { core: E; close(): Promise<void> };

/** Where a replica's log lives, and how to throw it away. */
export type ReplicaStore<E extends ReplicaCore> = {
  /** Opens the store, creating it when absent, with a `role: "replica"` engine on it. */
  open(): Promise<OpenReplica<E>>;
  /** Deletes the closed store: the SQLite file, or the replica's own schema in Postgres. */
  destroy(): Promise<void>;
};

export type ReplicaLogOptions<E extends ReplicaCore> = {
  store: ReplicaStore<E>;
  /** Where `rebuild` writes the old log, one commit per line. Created 0700 when absent. */
  exportDir: string;
  clock?: () => number;
};

/** A `ReplicaLog` that also hands out its engine, for reads, and closes its store. */
export type LocalReplicaLog<E extends ReplicaCore> = ReplicaLog & {
  /** The engine on the current store. A rebuild replaces it, so don't keep it. */
  core(): E;
  close(): Promise<void>;
};

const EXPORT_PAGE = 64;

export async function replicaLog<E extends ReplicaCore>(
  options: ReplicaLogOptions<E>,
): Promise<LocalReplicaLog<E>> {
  const clock = options.clock ?? Date.now;
  let current = await options.store.open();
  let closed = false;

  // One at a time: a rebuild never runs under an ingest, nor an ingest on a closed store.
  let tail: Promise<unknown> = Promise.resolve();
  function serial<T>(work: () => Promise<T>): Promise<T> {
    const next = tail.then(work, work);
    tail = next.catch(() => undefined);
    return next;
  }

  /** Writes every commit this log holds to a new file, in log order, one JSON commit per line. */
  async function exportLog(): Promise<{ exported: number; path: string }> {
    await mkdir(options.exportDir, { recursive: true, mode: 0o700 });
    const stamp = new Date(clock()).toISOString().replace(/[:.]/g, "-");
    let file: Awaited<ReturnType<typeof openFile>> | undefined;
    let path = "";
    for (let n = 0; !file; n++) {
      path = join(options.exportDir, `replica-log-${stamp}${n ? `-${n}` : ""}.jsonl`);
      try {
        file = await openFile(path, "wx", 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST" || n > 1000) throw error;
      }
    }
    let exported = 0;
    try {
      let after: CommitRef | undefined;
      for (;;) {
        const page = await current.core.commits(after, EXPORT_PAGE, Number.MAX_SAFE_INTEGER);
        if ("error" in page) throw new Error(`the local log can't be read: ${page.error}`);
        for (const entry of page.commits) {
          if (isStub(entry)) throw new Error("the local log gave a stub with no size limit");
          await file.write(`${JSON.stringify(entry)}\n`);
          after = { writer: entry.writer, seq: entry.seq, chain: entry.chain };
          exported++;
        }
        if (page.commits.length < EXPORT_PAGE) break;
      }
      await file.sync();
    } catch (error) {
      await file.close();
      await rm(path, { force: true });
      throw error;
    }
    await file.close();
    return { exported, path };
  }

  return {
    core: () => current.core,
    last: () => serial(() => current.core.head()),
    ingest: (commit, sender) => serial(() => current.core.ingestCommit(commit, sender)),
    authority: () => serial(() => current.core.authority()),
    follow: (authority) =>
      serial(async (): Promise<Result<{ epoch: number }, SyncError>> => {
        const followed = await current.core.follow(authority);
        if (followed.ok) return { ok: true, value: { epoch: followed.epoch } };
        if (followed.error === "conflict")
          return {
            ok: false,
            error: syncError(
              "fork",
              "the coordinator's authority (writer, key or node) isn't the one this replica follows",
            ),
          };
        return {
          ok: false,
          error: syncError(
            "invalid",
            followed.error === "not-replica"
              ? "this store is a coordinator's, not a replica's"
              : followed.error === "populated"
                ? "this store holds history no replica wrote: it follows no coordinator, and nothing in it was changed"
                : "the authority is malformed",
          ),
        };
      }),
    baseline: () => serial(async () => (await current.core.baseline()) !== undefined),
    rebuild: () =>
      serial(async (): Promise<Result<{ exported: number; path: string }, SyncError>> => {
        if (closed)
          return { ok: false, error: syncError("unavailable", "the replica log is closed") };
        // The store's own record decides, not this process's configuration: a path that names
        // a coordinator's store must never get that store deleted.
        const { role, empty } = await current.core.stored();
        if (role === "coordinator")
          return {
            ok: false,
            error: syncError(
              "invalid",
              "this store is a coordinator's, not a replica's: it is not rebuilt, and nothing was deleted",
            ),
          };
        if (role === undefined && !empty)
          return {
            ok: false,
            error: syncError(
              "invalid",
              "this store holds history no replica wrote: it is not rebuilt, and nothing was deleted",
            ),
          };
        let exported: { exported: number; path: string };
        try {
          exported = await exportLog();
        } catch (error) {
          // Nothing is deleted until the old log is safely on disk.
          const why = error instanceof Error ? error.message : String(error);
          return {
            ok: false,
            error: syncError("unavailable", `the old log could not be exported: ${why}`),
          };
        }
        await current.close();
        await options.store.destroy();
        current = await options.store.open();
        return { ok: true, value: exported };
      }),
    close: () =>
      serial(async () => {
        if (closed) return;
        closed = true;
        await current.close();
      }),
  };
}

/** A replica's engine on a SQLite file. `rebuild` deletes the file and its journals. */
export function sqliteReplicaStore<C extends Json, S extends Views>(options: {
  /** The driver for this runtime: `@agentrail/store/sqlite-bun` or `sqlite-node`. */
  open: SqliteOpen;
  /** The database file. `:memory:` works too: closing it is what deletes it. */
  path: string;
  /** This replica's node id. */
  node: NodeId;
  domain: Domain<C, S>;
  clock?: () => number;
  engineOptions?: Omit<EngineOptions, "role">;
}): ReplicaStore<ReturnType<typeof engine<C, S>>> {
  return {
    async open() {
      const store = await openSqlite(options.open, options.path);
      const core = engine(store, options.node, options.domain, options.clock, {
        ...options.engineOptions,
        role: "replica",
      });
      return { core, close: () => store.close() };
    },
    async destroy() {
      if (options.path === ":memory:") return;
      for (const suffix of ["", "-wal", "-shm", "-journal"])
        await rm(`${options.path}${suffix}`, { force: true });
    },
  };
}
