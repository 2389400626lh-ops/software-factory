/**
 * The commit log over the store's journal: how a commit is stored and read back, how a page is
 * cut, and how a Phase 1 store's history becomes commits.
 */
import type { EventEnvelope, EventId, NodeId } from "@agentrail/contracts";
import { type JournalEntry, journal, type StoreTransaction } from "@agentrail/store";
import { tick } from "./clock.ts";
import {
  COMMIT_LIMITS,
  type CommandReceipt,
  type CommitRef,
  chained,
  commandDigest,
  genesis,
  type LogCommit,
  type QueueChange,
} from "./commit.ts";

/** A transaction whose commit would be over the limit. Nothing of it is kept. */
export class CommitTooLarge extends Error {
  readonly bytes: number;
  readonly limit: number;
  constructor(bytes: number, limit: number) {
    super(`commit of ${bytes} bytes is over the ${limit}-byte limit`);
    this.bytes = bytes;
    this.limit = limit;
  }
}

/**
 * A commit as the journal holds it: its events by id (their bodies are in the event log, stored
 * once), and the size the limits measure, so a page is cut without reading every event.
 */
type StoredCommit = Omit<LogCommit, "events"> & { events: EventId[]; bytes: number };

const toRef = ({ writer, seq, chain }: JournalEntry): CommitRef => ({ writer, seq, chain });

/** Moves the store's HLC watermark to a fresh tick for `writer` and returns it. */
export async function freshClock(tx: StoreTransaction, writer: NodeId, now: number) {
  const hlc = tick(writer, now, await tx.get("clock", "hlc"));
  await tx.put("clock", "hlc", hlc);
  return hlc;
}

/** Chains `body` to its writer's last commit and appends it. Returns its size in bytes. */
export async function appendCommit(
  tx: StoreTransaction,
  body: Omit<LogCommit, "chain" | "seq">,
  limit: number,
) {
  const log = journal(tx);
  const last = await log.last(body.writer);
  const { commit, bytes } = chained(last?.chain ?? genesis(body.writer), {
    ...body,
    seq: (last?.seq ?? 0) + 1,
  });
  if (bytes > limit) throw new CommitTooLarge(bytes, limit);
  await store(tx, commit, bytes);
  return commit;
}

/** Stores a commit whose chain and place are already checked. */
export async function store(tx: StoreTransaction, commit: LogCommit, bytes: number) {
  const stored: StoredCommit = { ...commit, events: commit.events.map((e) => e.id), bytes };
  const { writer, seq, chain } = commit;
  await journal(tx).append({ writer, seq, chain, body: JSON.stringify(stored) });
}

async function read(tx: StoreTransaction, position: number) {
  const body = await journal(tx).body(position);
  if (body === undefined) throw new Error(`the commit journal has no commit at ${position}`);
  return JSON.parse(body) as StoredCommit;
}

async function hydrate(tx: StoreTransaction, stored: StoredCommit): Promise<LogCommit> {
  const { bytes: _bytes, events: ids, ...rest } = stored;
  const events: EventEnvelope[] = [];
  for (const id of ids) {
    const event = await tx.event(id);
    if (!event)
      throw new Error(`commit ${stored.writer}:${stored.seq} names a missing event ${id}`);
    events.push(event);
  }
  return { ...rest, events };
}

export async function head(tx: StoreTransaction): Promise<CommitRef | undefined> {
  const entry = await journal(tx).head();
  return entry && toRef(entry);
}

/**
 * Where a caller's last commit sits in this log. `fork`: this log never had its writer, or holds
 * that commit with another chain. `ahead`: it is beyond the writer's last commit here, which a
 * store restored from a copy, or a forgery, would claim.
 *
 * Phase 3: with one coordinator, no writer's tenure ends, so nothing is ever `orphaned`.
 */
export async function locate(
  tx: StoreTransaction,
  after: CommitRef,
): Promise<{ position: number } | { error: "fork" | "ahead" }> {
  const log = journal(tx);
  const last = await log.last(after.writer);
  if (!last) return { error: "fork" };
  if (after.seq > last.seq) return { error: "ahead" };
  const held = await log.find(after.writer, after.seq);
  return held && held.chain === after.chain ? { position: held.position } : { error: "fork" };
}

/**
 * The commits after `after` (from the start when absent), in log order: at most `limit`, and
 * within `maxBytes` except that a page always carries its first commit. `head` is read in the
 * same transaction.
 */
export async function page(
  tx: StoreTransaction,
  after: CommitRef | undefined,
  limit: number,
  maxBytes: number,
): Promise<{ commits: LogCommit[]; head?: CommitRef } | { error: "fork" | "ahead" }> {
  const end = await journal(tx).head();
  let from = 0;
  if (after) {
    const at = await locate(tx, after);
    if ("error" in at) return at;
    from = at.position;
  }
  const commits: LogCommit[] = [];
  let bytes = 0;
  for (let at = from + 1; end && at <= end.position && commits.length < limit; at++) {
    const stored = await read(tx, at);
    if (commits.length > 0 && bytes + stored.bytes > maxBytes) break;
    bytes += stored.bytes;
    commits.push(await hydrate(tx, stored));
  }
  return { commits, ...(end ? { head: toRef(end) } : {}) };
}

// ─── Phase 1 history ──────────────────────────────────────────────────────────────────────────

/** The state of a store's Phase 1 baseline, kept under `clock/legacy-commits`. */
export type Baseline = "none" | "partial" | "complete";

export async function baseline(tx: StoreTransaction): Promise<Baseline> {
  const flag = await tx.get("clock", "legacy-commits");
  return flag === undefined ? "none" : flag === "done" ? "complete" : "partial";
}

const RECEIPTS_PER_COMMIT = 500;

/**
 * Imports a Phase 1 store's history as legacy commits, in the caller's transaction, so the
 * store holds either none of the baseline or all of it:
 *
 * 1. one commit per event, in log order, by the event's own node;
 * 2. the stored receipts, rewritten as `CommandReceipt`s, so a command decided before the
 *    migration still answers a retry with its first result, here and on every replica;
 * 3. one commit that enqueues every row still pending. It is always written, and it is the
 *    checkpoint: a replica's baseline is complete once it holds a legacy commit with `queue`.
 *
 * The store's own flag (`clock/legacy-commits`, set by its schema migration) says whether this
 * is still to do. Returns whether it ran.
 */
export async function importLegacy(
  tx: StoreTransaction,
  node: NodeId,
  now: number,
  limit: number = COMMIT_LIMITS.legacyCommitBytes,
) {
  if ((await tx.get("clock", "legacy-commits")) !== "pending") return false;
  if (!tx.pending || !tx.entries)
    throw new Error("this store can't list its Phase 1 rows, so its history can't be imported");
  const refuse = (what: string, error: unknown) => {
    if (!(error instanceof CommitTooLarge)) return error;
    return new Error(
      `${what} is ${error.bytes} bytes as a commit, over the ${limit}-byte limit for imported history. The store was not migrated.`,
    );
  };

  let after: number | string = 0;
  for (;;) {
    const events = await tx.historyPage(after, 256);
    for (const { position, event } of events) {
      after = position;
      try {
        const body = { writer: event.node, hlc: event.hlc, events: [event], legacy: true as const };
        await appendCommit(tx, body, limit);
      } catch (error) {
        throw refuse(`Phase 1 event ${event.id}`, error);
      }
    }
    if (events.length < 256) break;
  }

  const receipts: CommandReceipt[] = [];
  for (const { key, value } of await tx.entries("receipt")) {
    const old = JSON.parse(value) as {
      command?: Parameters<typeof commandDigest>[0];
      ids?: EventId[];
    };
    if (!old.command || !old.ids) continue;
    const receipt: CommandReceipt = {
      key,
      digest: commandDigest(old.command),
      actor: old.command.actor,
      events: old.ids,
    };
    await tx.put("receipt", key, JSON.stringify(receipt));
    receipts.push(receipt);
  }
  const legacy = async (part: { receipts: CommandReceipt[] } | { queue: QueueChange[] }) => {
    const hlc = await freshClock(tx, node, now);
    await appendCommit(tx, { writer: node, hlc, events: [], ...part, legacy: true }, limit);
  };
  try {
    for (let at = 0; at < receipts.length; at += RECEIPTS_PER_COMMIT)
      await legacy({ receipts: receipts.slice(at, at + RECEIPTS_PER_COMMIT) });
    const rows = await tx.pending();
    await legacy({
      queue: rows.map(({ kind, key, due, body }) => ({
        op: "enqueue",
        row: { kind, key, due, body },
      })),
    });
  } catch (error) {
    throw refuse("The Phase 1 store's receipts or pending rows", error);
  }
  await tx.put("clock", "legacy-commits", "done");
  return true;
}
