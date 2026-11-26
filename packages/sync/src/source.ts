/**
 * The coordinator's log as the sync routes serve it: `SourceLog` over core's engine (ADR-0013).
 *
 * Core cuts a page by the size it measures (a commit's canonical JSON without its chain). This
 * module holds the page to `pageBytes` as it travels, the JSON body with every chain and the
 * page's own fields: it drops trailing commits that would cross the bound, and sends a commit
 * that could never fit a page alone as a `CommitStub`, so every commit moves whatever its size.
 */
import type { NodeId } from "@agentrail/contracts";
import type { AuthorityState, Result } from "@agentrail/workflow";
import { isStub, refOf, sameRef, showRef, syncError } from "./codec.ts";
import {
  type CommitRef,
  type CommitStub,
  type LogCommit,
  type LogPage,
  type SourceLog,
  SYNC_LIMITS,
  type SyncError,
} from "./contract.ts";

/** The members of core's engine (P2-01a) a `SourceLog` reads. */
export interface CoreLog {
  authority(): Promise<AuthorityState>;
  head(): Promise<CommitRef | undefined>;
  commits(
    after: CommitRef | undefined,
    limit: number,
    maxBytes: number,
  ): Promise<
    { commits: (LogCommit | CommitStub)[]; head?: CommitRef } | { error: "fork" | "ahead" }
  >;
  commit(ref: CommitRef): Promise<Uint8Array | undefined>;
  appended(after: CommitRef | undefined, signal: AbortSignal): Promise<void>;
}

export type SourceLogOptions = {
  /** Most bytes in one page's JSON body (`SYNC_LIMITS.pageBytes`). Tests make it small. */
  pageBytes?: number;
  /** Most commits in one page (`SYNC_LIMITS.pageCommits`). */
  pageCommits?: number;
};

/** A `SourceLog` that also names its head, for hello. */
export type LogSource = SourceLog & { head(): Promise<CommitRef | undefined> };

/** Room for a page's own fields: `head`, `more`, the authority and the success wrapper. */
const PAGE_FIELDS = 1024;
/** Room for at least a stub, which is what a commit over the page's size travels as. */
const MIN_ROOM = 256;
const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

const notCoordinator = (state: AuthorityState): SyncError =>
  syncError(
    "not_coordinator",
    "this node is a replica: only the coordinator serves the log",
    state.state === "replica" && state.following
      ? { coordinator: state.following.coordinator }
      : {},
  );

export function sourceLog(core: CoreLog, node: NodeId, options: SourceLogOptions = {}): LogSource {
  const pageBytes = options.pageBytes ?? SYNC_LIMITS.pageBytes;
  const pageCommits = options.pageCommits ?? SYNC_LIMITS.pageCommits;
  if (!Number.isSafeInteger(pageBytes) || pageBytes < PAGE_FIELDS + MIN_ROOM)
    throw new RangeError(`a page needs at least ${PAGE_FIELDS + MIN_ROOM} bytes`);
  if (!Number.isSafeInteger(pageCommits) || pageCommits < 1)
    throw new RangeError("a page holds at least one commit");
  const room = pageBytes - PAGE_FIELDS;

  /** Holds a page to `room` bytes as it travels: whole commits, or a stub for one too large. */
  function fit(entries: (LogCommit | CommitStub)[]): (LogCommit | CommitStub)[] {
    const kept: (LogCommit | CommitStub)[] = [];
    let used = 0;
    for (const entry of entries) {
      let next = entry;
      let bytes = size(entry) + 1;
      if (!isStub(entry) && bytes > room) {
        const { chain: _chain, ...body } = entry;
        next = { stub: true, ref: refOf(entry), sizeBytes: size(body) };
        bytes = size(next) + 1;
      }
      if (kept.length > 0 && used + bytes > room) break;
      used += bytes;
      kept.push(next);
    }
    return kept;
  }

  return {
    node,
    authority: () => core.authority(),
    head: () => core.head(),
    async page(after, limit): Promise<Result<LogPage, SyncError>> {
      const state = await core.authority();
      if (state.state !== "coordinator") return { ok: false, error: notCoordinator(state) };
      const most = Math.min(Math.max(1, Math.floor(limit) || 1), pageCommits);
      const read = await core.commits(after, most, room);
      if ("error" in read)
        return {
          ok: false,
          error:
            read.error === "fork"
              ? syncError(
                  "fork",
                  `this log doesn't hold ${showRef(after)}: another chain, or another writer`,
                )
              : syncError(
                  "ahead",
                  `${showRef(after)} is beyond this log's head: a restored store, or a forgery`,
                ),
        };
      if (!read.head)
        return {
          ok: false,
          error: syncError("unavailable", "the log hasn't started", { retryAfterMs: 1000 }),
        };
      const commits = fit(read.commits);
      const last = commits.at(-1);
      // Tailing exactly when the page ends at the head, or is empty and the caller is there.
      const end = last ? refOf(last) : after;
      return {
        ok: true,
        value: {
          commits,
          head: read.head,
          more: !sameRef(end, read.head),
          authority: state.authority,
        },
      };
    },
    async commit(ref) {
      const state = await core.authority();
      if (state.state !== "coordinator") return { ok: false, error: notCoordinator(state) };
      const bytes = await core.commit(ref);
      return bytes
        ? { ok: true, value: bytes }
        : { ok: false, error: syncError("not_found", `this log doesn't hold ${showRef(ref)}`) };
    },
    appended: (after, signal) => core.appended(after, signal),
  };
}
