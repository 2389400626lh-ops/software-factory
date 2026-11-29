/**
 * The commit log over the store's journal: how a commit is stored and read back, how a page is
 * cut, and how a Phase 1 store's history becomes commits.
 */
import type { EventEnvelope, EventId, NodeId } from "@agentrail/contracts";
import { type JournalEntry, journal, PHASE1_SCHEMA, type StoreTransaction } from "@agentrail/store";
import { canonical } from "./canonical.ts";
import { tick } from "./clock.ts";
import {
  type Baseline,
  type CommandReceipt,
  type CommitRef,
  type CommitStub,
  chained,
  commandDigest,
  genesis,
  type LogCommit,
  type QueueChange,
} from "./commit.ts";
import { emptyLineage, extendLineage, type Lineage, sameTip } from "./lineage.ts";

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

/**
 * Chains `body` to the log's last commit and appends it. A commit over `limit` is refused
 * (`CommitTooLarge`); `Infinity` is for Phase 1 history, which had no bound.
 */
export async function appendCommit(
  tx: StoreTransaction,
  body: Omit<LogCommit, "chain" | "seq">,
  limit: number,
) {
  const last = await journal(tx).last(body.writer);
  const previous = await journal(tx).head();
  if (
    body.authority?.kind === "promote"
      ? last ||
        body.authority.authority.writer !== body.writer ||
        !sameTip(previous, body.authority.authority.adopted)
      : previous && previous.writer !== body.writer
  )
    throw new Error("writer transition requires exact adoption");
  const { commit, bytes } = chained(previous?.chain ?? genesis(body.writer), {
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
 * Where a caller's last commit sits in this log. `fork`: another writer, or that commit with
 * another chain here. `ahead`: beyond this log's head, which a store restored from a copy, or a
 * forgery, would claim.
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
 * The commits after `after` (from the start when absent), in log order, with the log's head read
 * in the same transaction. Whole commits only: at most `limit` entries, stopping before the
 * commit that would take the page over `maxBytes`. A commit larger than `maxBytes` on its own
 * (only a legacy one can be larger than a real page) is given as a `CommitStub` in its place.
 */
export async function page(
  tx: StoreTransaction,
  after: CommitRef | undefined,
  limit: number,
  maxBytes: number,
): Promise<
  { commits: (LogCommit | CommitStub)[]; head?: CommitRef } | { error: "fork" | "ahead" }
> {
  const end = await journal(tx).head();
  let from = 0;
  if (after) {
    const at = await locate(tx, after);
    if ("error" in at) return at;
    from = at.position;
  }
  const commits: (LogCommit | CommitStub)[] = [];
  let bytes = 0;
  for (let at = from + 1; end && at <= end.position && commits.length < limit; at++) {
    const stored = await read(tx, at);
    if (stored.bytes > maxBytes) {
      const { writer, seq, chain } = stored;
      commits.push({ stub: true, ref: { writer, seq, chain }, sizeBytes: stored.bytes });
      continue;
    }
    if (bytes + stored.bytes > maxBytes) break;
    bytes += stored.bytes;
    commits.push(await hydrate(tx, stored));
  }
  return { commits, ...(end ? { head: toRef(end) } : {}) };
}

/** One commit, as its canonical JSON bytes: what a `CommitStub` stands for. */
export async function commitBytes(tx: StoreTransaction, ref: CommitRef) {
  const at = await locate(tx, ref);
  if ("error" in at) return undefined;
  const commit = await hydrate(tx, await read(tx, at.position));
  return new TextEncoder().encode(canonical(commit));
}

// ─── Phase 1 history ──────────────────────────────────────────────────────────────────────────

/**
 * Imports a Phase 1 store's history as legacy commits, in the caller's transaction, so the store
 * holds either none of the baseline or all of it (ADR-0018, "Upgrading a Phase 1 store"):
 *
 * 1. one commit per event, in log order, whatever its size;
 * 2. the stored receipts, rewritten as `CommandReceipt`s marked `legacy`, so a command decided
 *    before the migration still answers a retry with its first result, here and on a replica;
 * 3. every queue row still pending, each as an `enqueue`.
 *
 * Receipts and rows go in as many commits as `limit` needs. The caller writes the `start` commit
 * after them, with the baseline this returns. The store's schema version says whether there is
 * anything to import: a Phase 1 store is still at Phase 1's version, and this transaction moves it
 * on (`activateJournal`). So until the import commits, a Phase 1 binary can open the store; after
 * it, only this one can. Any other store has a zero baseline.
 *
 * Phase 1 recorded no delivery attempts, so a pending effect row may already have been delivered.
 * Their keys are kept (`clock/legacy-effects`) for `dispatch`, which holds the ones that must wait.
 *
 * So may an effect whose row Phase 1 finished: a failure that may have landed is asked for again
 * in a new row, by a retry timer still pending at the upgrade or by a person. Which effects the
 * history asked for is what a domain reads in its events, and the engine that migrates a store
 * need not be the one that delivers its effects (a local factory's catalog writer names none).
 * So nothing of them is kept here: the baseline's event count says which events Phase 1 wrote,
 * and the engine that delivers reads them with its own domain (`askedBefore` in engine.ts).
 */
export async function importLegacy(
  tx: StoreTransaction,
  writer: NodeId,
  now: number,
  limit: number,
): Promise<Baseline> {
  const baseline: Baseline = { events: 0, receipts: 0, rows: 0 };
  if ((await tx.schema?.()) !== PHASE1_SCHEMA) return baseline;
  if (!tx.pending || !tx.entries || !tx.activateJournal)
    throw new Error("this store can't list its Phase 1 rows, so its history can't be imported");

  let after: number | string = 0;
  for (;;) {
    const events = await tx.historyPage(after, 256);
    for (const { position, event } of events) {
      after = position;
      const body = { writer, hlc: event.hlc, events: [event], legacy: true as const };
      await appendCommit(tx, body, Number.POSITIVE_INFINITY);
      baseline.events++;
    }
    if (events.length < 256) break;
  }

  const receipts: CommandReceipt[] = [];
  for (const { key, value } of await tx.entries("receipt")) {
    const old = JSON.parse(value) as {
      command: Parameters<typeof commandDigest>[0];
      ids: EventId[];
    };
    const receipt: CommandReceipt = {
      key,
      digest: commandDigest(old.command),
      actor: old.command.actor,
      events: old.ids,
      legacy: true,
    };
    await tx.put("receipt", key, JSON.stringify(receipt));
    receipts.push(receipt);
  }
  const pending = await tx.pending();
  const rows: QueueChange[] = pending.map(({ kind, key, due, body }) => ({
    op: "enqueue",
    row: { kind, key, due, body },
  }));
  const effects = pending.filter((row) => row.kind === "effect").map((row) => row.key);
  if (effects.length > 0) await tx.put("clock", "legacy-effects", JSON.stringify(effects));
  baseline.receipts = receipts.length;
  baseline.rows = rows.length;

  // As few commits as fit: halve a batch until it does. One item over the limit goes alone.
  async function batches<T>(items: T[], part: (items: T[]) => object): Promise<void> {
    if (items.length === 0) return;
    const body = {
      writer,
      hlc: tick(writer, now),
      events: [],
      ...part(items),
      legacy: true as const,
    };
    if (items.length > 1 && chained(genesis(writer), { ...body, seq: 1 }).bytes > limit) {
      const half = Math.ceil(items.length / 2);
      await batches(items.slice(0, half), part);
      await batches(items.slice(half), part);
      return;
    }
    const hlc = await freshClock(tx, writer, now);
    await appendCommit(tx, { ...body, hlc }, Number.POSITIVE_INFINITY);
  }
  await batches(receipts, (items) => ({ receipts: items }));
  await batches(rows, (items) => ({ queue: items }));
  await tx.activateJournal();
  return baseline;
}

/** Read all commits from a single transaction, including legacy oversized entries. */
export async function* orderedCommits(tx: StoreTransaction) {
  const end = await journal(tx).head();
  for (let pos = 1; end && pos <= end.position; pos++) yield await hydrate(tx, await read(tx, pos));
}
export async function verifyJournal(tx: StoreTransaction) {
  let prefix = emptyLineage();
  let position = 0;
  for await (const commit of orderedCommits(tx)) {
    const index = await journal(tx).find(commit.writer, commit.seq);
    if (index?.position !== ++position || !sameTip(index, commit))
      throw new Error("invalid commit index");
    prefix = extendLineage(prefix, commit);
  }
  if (!prefix.authority || !prefix.baseline || !sameTip(prefix.tip, await head(tx)))
    throw new Error("incomplete journal");
  return prefix as Lineage & Required<Pick<Lineage, "authority" | "baseline" | "tip">>;
}
