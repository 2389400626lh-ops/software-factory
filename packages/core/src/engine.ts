import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  type Actor,
  type EventEnvelope,
  type EventId,
  formatEventId,
  type NodeId,
} from "@agentrail/contracts";
import { type EventStore, journal, type StoreTransaction } from "@agentrail/store";
import { attemptsSeen, endAttempt, startAttempt } from "./attempts.ts";
import { claimStore, follow, type Self, standing, storedRole } from "./authority.ts";
import { tick, validClock } from "./clock.ts";
import {
  COMMIT_LIMITS,
  type CommandReceipt,
  type CommitRef,
  chained,
  commandDigest,
  genesis,
  type IngestResult,
  type QueueChange,
  requestDigest,
  validAuthority,
  validCommit,
} from "./commit.ts";
import type {
  Attempted,
  Command,
  Delivery,
  Domain,
  Effect,
  Fact,
  Fence,
  Json,
  Views,
} from "./domain.ts";
import { validEnvelope } from "./envelope.ts";
import { encode } from "./json.ts";
import { deadline, leases, permits } from "./leases.ts";
import {
  appendCommit,
  baseline,
  CommitTooLarge,
  freshClock,
  head,
  importLegacy,
  locate,
  page,
  store as storeCommit,
} from "./log.ts";
import { projectionStore } from "./projections.ts";

const component: Actor = { kind: "system", component: "coordinator" };

export type EngineOptions = {
  /** Phase 1's `ingest`: the one origin that may relay user-attributed events. */
  coordinatorNode?: string;
  maxPeerSkewMs?: number;
  /**
   * `replica`: this engine never writes. It follows one coordinator (`follow`) and ingests its
   * commits (`ingestCommit`). Default `coordinator`.
   */
  role?: "coordinator" | "replica";
  /**
   * The coordinator's transport identity, in team mode. The store keeps the first one it is
   * started under, and an engine started under another may not write it: a store copied to a
   * second machine is not a second coordinator.
   */
  identity?: { coordinator: NodeId; key: string };
  /** Largest commit this engine writes (`COMMIT_LIMITS.commitBytes`). */
  maxCommitBytes?: number;
  /** Largest commit imported from Phase 1 or ingested (`COMMIT_LIMITS.legacyCommitBytes`). */
  maxLegacyCommitBytes?: number;
  /** How often `appended` looks for commits another engine on the store wrote. */
  appendPollMs?: number;
};

export type Handled =
  | { ok: true; ids: EventId[] }
  | {
      ok: false;
      error:
        | "stale-fence"
        | "worker-command-denied"
        | "key-conflict"
        /** This engine may not write the store: it is a replica's, or another coordinator's. */
        | "not-authority"
        /** The store's HLC is further ahead of this node's clock than the allowed skew. */
        | "clock-ahead"
        /** The decision's commit would be over `maxCommitBytes`. Nothing was written. */
        | "too-large";
    };

/** Leaves a transaction, rolling it back, with a result its caller returns. */
class Refusal extends Error {
  readonly value: unknown;
  constructor(value: unknown) {
    super("refused");
    this.value = value;
  }
}

/** What a transaction has written so far that its commit must carry. */
type Draft = {
  now: number;
  events: EventEnvelope[];
  receipts: CommandReceipt[];
  queue: QueueChange[];
  /** Set by work that stores a commit itself (`ingestCommit`). */
  stored: boolean;
};

export function engine<C extends Json, S extends Views>(
  store: EventStore,
  node: string,
  domain: Domain<C, S>,
  clock = Date.now,
  {
    coordinatorNode = node,
    maxPeerSkewMs = 300_000,
    role = "coordinator",
    identity,
    maxCommitBytes = COMMIT_LIMITS.commitBytes,
    maxLegacyCommitBytes = COMMIT_LIMITS.legacyCommitBytes,
    appendPollMs = 250,
  }: EngineOptions = {},
) {
  formatEventId(node, 1);
  if (!Number.isSafeInteger(maxPeerSkewMs) || maxPeerSkewMs < 0)
    throw new RangeError("invalid maximum peer skew");
  const projections = projectionStore(store, domain.projections);
  const { transaction, state } = projections;
  const self: Self = { node, role, ...(identity ? { identity } : {}) };
  /** This engine instance. A delivery another instance left unfinished was interrupted. */
  const instance = randomUUID();
  /** Whether this engine has seen the store past any Phase 1 import. */
  let settled = false;
  const waiters = new Set<() => void>();

  /**
   * One store transaction. With `writer`, every event appended, receipt written and queue row
   * enqueued, finished or failed in it is recorded as one commit by that writer, in the same
   * transaction: all of it lands, or none. Without one (`null`), nothing is recorded: reads, and
   * state local to this store.
   */
  async function run<T>(
    work: (tx: StoreTransaction, draft: Draft) => Promise<T>,
    writer: NodeId | null = node,
  ): Promise<T> {
    let wrote = false;
    let result: T;
    try {
      result = await transaction(async (raw) => {
        const now = clock();
        if (!settled && (await importLegacy(raw, node, now, maxLegacyCommitBytes))) {
          await claimStore(raw, self);
          wrote = true;
        }
        const draft: Draft = { now, events: [], receipts: [], queue: [], stored: false };
        const out = await work(writer === null ? raw : recording(raw, draft), draft);
        if (writer !== null && (await seal(raw, writer, draft))) wrote = true;
        if (draft.stored) wrote = true;
        return out;
      });
    } catch (error) {
      if (error instanceof Refusal) return error.value as T;
      throw error;
    }
    settled = true;
    if (wrote) for (const wake of [...waiters]) wake();
    return result;
  }
  function recording(tx: StoreTransaction, draft: Draft): StoreTransaction {
    return {
      ...tx,
      async append(event) {
        await tx.append(event);
        draft.events.push(event);
      },
      async enqueue(row) {
        await tx.enqueue(row);
        const { kind, key, due, body } = row;
        draft.queue.push({ op: "enqueue", row: { kind, key, due, body } });
      },
      async finish(kind, key) {
        const finished = await tx.finish(kind, key);
        if (finished) draft.queue.push({ op: "finish", kind, key });
        return finished;
      },
      async failTimer(key) {
        await tx.failTimer(key);
        draft.queue.push({ op: "fail", kind: "timer", key });
      },
    };
  }
  async function seal(tx: StoreTransaction, writer: NodeId, draft: Draft) {
    const { events, receipts, queue } = draft;
    if (events.length + receipts.length + queue.length === 0) return false;
    await claimStore(tx, self);
    const hlc = events.at(-1)?.hlc ?? (await freshClock(tx, writer, draft.now));
    await appendCommit(
      tx,
      {
        writer,
        hlc,
        events,
        ...(receipts.length ? { receipts } : {}),
        ...(queue.length ? { queue } : {}),
      },
      // Another node's event, ingested one at a time as Phase 1 did, has no bound of ours.
      writer === node ? maxCommitBytes : maxLegacyCommitBytes,
    );
    return true;
  }
  /** Why this engine may not write now, if it may not. */
  async function gate(tx: StoreTransaction, now: number) {
    if (!(await standing(tx, self)).writes) return "not-authority" as const;
    // A clock that jumped forward and came back leaves the HLC ahead. Writing on would put every
    // later event further ahead than a replica accepts, so a coordinator that replicas follow
    // waits for its wall clock (ADR-0013). Solo mode has no replica to protect and writes on, as
    // Phase 1 did.
    if (!identity) return undefined;
    const hlc = await tx.get("clock", "hlc");
    if (hlc !== undefined && Number(hlc.slice(0, 16)) > now + maxPeerSkewMs)
      return "clock-ahead" as const;
    return undefined;
  }

  async function append(tx: StoreTransaction, e: EventEnvelope, local: boolean) {
    await tx.append(e);
    await projections.apply(tx, e);
    const prior = await tx.get("clock", "hlc");
    if (!prior || e.hlc > prior) await tx.put("clock", "hlc", e.hlc);
    if (!local) return;
    const intents = domain.intents?.(e);
    const origin = {
      cause: e.id,
      stream: e.stream,
      ...(e.correlationId === undefined ? {} : { correlationId: e.correlationId }),
    };
    for (const { key, request, effect } of intents?.effects ?? []) {
      const body = { ...origin, key, request, ...(effect === undefined ? {} : { effect }) };
      await tx.enqueue({ kind: "effect", key, due: 0, body: encode(body) });
    }
    for (const { key, event, due } of intents?.timers ?? []) {
      if (!Number.isSafeInteger(due) || due < 0) throw new RangeError("invalid timer deadline");
      const preview = await makeEvent(tx, event, e.stream, component, e.correlationId, e.id);
      if (!validEnvelope(preview) || !accepted(preview)) throw new TypeError("Invalid timer event");
      await tx.enqueue({ kind: "timer", key, due, body: encode({ ...origin, event }) });
    }
    for (const key of intents?.cancelTimers ?? []) await tx.finish("timer", key);
  }
  /** Whether the domain records the outcomes of effects on this stream in its own events. */
  const owns = (stream: string) => domain.ownsOutcomes?.(stream) ?? domain.completed !== undefined;
  function accepted(e: EventEnvelope) {
    // A domain that records effect outcomes itself owns every event type, these included.
    if (owns(e.stream) || (e.type !== "effect.succeeded" && e.type !== "effect.result_invalid"))
      return domain.accepts(e);
    const payload = e.payload;
    return (
      e.typeVersion === 1 &&
      !!e.causationId &&
      typeof payload === "object" &&
      payload !== null &&
      "key" in payload &&
      typeof payload.key === "string" &&
      (e.type === "effect.result_invalid" || "result" in payload)
    );
  }
  async function makeEvent(
    tx: StoreTransaction,
    fact: Fact,
    stream: string,
    actor: Actor,
    correlationId?: string,
    cause?: EventId,
    // A decision's events carry the time the decision was made, not a later reading.
    now = clock(),
  ) {
    const seq = ((await tx.latest(node))?.seq ?? 0) + 1;
    const { causationId: own, ...body } = fact;
    const causationId = own ?? cause;
    const event: EventEnvelope = {
      ...body,
      stream,
      actor,
      seq,
      node,
      id: formatEventId(node, seq),
      hlc: tick(node, now, await tx.get("clock", "hlc")),
      occurredAt: new Date(now).toISOString(),
      ...(causationId === undefined ? {} : { causationId }),
      ...(correlationId === undefined ? {} : { correlationId }),
    };
    return JSON.parse(encode(event)) as EventEnvelope;
  }
  async function emit(tx: StoreTransaction, event: EventEnvelope) {
    if (!validEnvelope(event) || !accepted(event))
      throw new TypeError("Domain emitted invalid event");
    await append(tx, event, true);
    return event.id;
  }

  async function handle(
    command: Command<C>,
    worker: boolean,
    token?: Fence,
    request?: Json,
  ): Promise<Handled> {
    const cmd: Command<C> = JSON.parse(encode(command));
    const fence = token && { ...token };
    const digest =
      request === undefined ? commandDigest(cmd) : requestDigest(JSON.parse(encode(request)));
    try {
      return await run<Handled>(async (tx, draft) => {
        const { now } = draft;
        if (worker && !fence) return { ok: false, error: "stale-fence" };
        const live = () => permits(tx, cmd.stream, fence, now);
        // The receipt is read before the fence (ADR-0018): an identical retry gets its first
        // answer after the lease expired or was released. Only a new decision needs a live one.
        const raw = await tx.get("receipt", cmd.key);
        if (raw !== undefined) {
          const receipt = JSON.parse(raw) as CommandReceipt;
          if (worker && receipt.worker !== fence?.holder) {
            // Decided for another worker: its key. Decided for no worker (the coordinator's own
            // command, or one from before the migration): a worker needs its lease to ask.
            if (receipt.worker !== undefined) return { ok: false, error: "key-conflict" };
            if (!(await live())) return { ok: false, error: "stale-fence" };
            if (!domain.workerCommand?.(cmd)) return { ok: false, error: "worker-command-denied" };
          }
          if (receipt.digest !== digest) return { ok: false, error: "key-conflict" };
          return { ok: true, ids: receipt.events };
        }
        const refused = await gate(tx, now);
        if (refused === "not-authority") return { ok: false, error: refused };
        if (worker && !(await live())) return { ok: false, error: "stale-fence" };
        if (worker && !domain.workerCommand?.(cmd))
          return { ok: false, error: "worker-command-denied" };
        if (refused) return { ok: false, error: refused };
        const ids = await decideAndAppend(tx, cmd, now);
        const receipt: CommandReceipt = {
          key: cmd.key,
          digest,
          actor: cmd.actor,
          ...(worker && fence ? { worker: fence.holder } : {}),
          events: ids,
        };
        await tx.put("receipt", cmd.key, JSON.stringify(receipt));
        draft.receipts.push(receipt);
        return { ok: true, ids };
      });
    } catch (error) {
      if (error instanceof CommitTooLarge) return { ok: false, error: "too-large" };
      throw error;
    }
  }
  /** Decides a command against the stream's current rows and appends its events at `now`. */
  async function decideAndAppend(
    tx: StoreTransaction,
    cmd: Command<C>,
    now: number,
    cause?: EventId,
  ) {
    const ids: EventId[] = [];
    for (const fact of domain.decide(cmd, await state(tx, cmd.stream), now))
      ids.push(
        await emit(
          tx,
          await makeEvent(tx, fact, cmd.stream, cmd.actor, cmd.correlationId, cause, now),
        ),
      );
    return ids;
  }
  return {
    leases: leases(store, clock, async (tx) => (await standing(tx, self)).writes),
    /**
     * `request`: what the caller was sent, when the command was built from it (a worker's
     * report). The receipt then keeps the request's digest, and a retry of the same request gets
     * the first answer whatever command it would be built into now.
     */
    handle: (command: Command<C>, fence?: Fence, request?: Json) =>
      handle(command, fence !== undefined, fence, request),
    handleWorker: (command: Command<C>, fence: Fence, request?: Json) =>
      handle(command, true, fence, request),
    /** The receipt of a decided command, on any node that holds its commit. */
    receipt: (key: string) =>
      run(async (tx) => {
        const raw = await tx.get("receipt", key);
        return raw === undefined ? undefined : (JSON.parse(raw) as CommandReceipt);
      }, null),
    async ingest(input: unknown, sender: string) {
      let value: unknown;
      try {
        value = JSON.parse(encode(input));
      } catch {
        return { ok: false, error: "invalid-event" } as const;
      }
      if (!validEnvelope(value)) return { ok: false, error: "invalid-event" } as const;
      if (sender !== value.node) return { ok: false, error: "invalid-event" } as const;
      type Ingested =
        | { ok: true; inserted: boolean }
        | {
            ok: false;
            error: "id-conflict" | "invalid-event" | "sequence-gap" | "clock-regression";
          }
        | { ok: false; error: "clock-skew"; retryAt: number };
      try {
        // Recorded as a commit by the event's own node, so the log stays whole for replicas.
        return await run<Ingested>(async (tx, { now }) => {
          const existing = await tx.event(value.id);
          if (existing)
            return isDeepStrictEqual(existing, value)
              ? { ok: true, inserted: false }
              : { ok: false, error: "id-conflict" };
          if (
            value.node === node ||
            !accepted(value) ||
            (sender !== coordinatorNode &&
              (value.actor.kind === "user" || !domain.acceptsPeer?.(value))) ||
            value.hlc.startsWith("8640000000000000-") ||
            // A replica's log holds only what its coordinator committed.
            (await storedRole(tx))?.role === "replica"
          )
            return { ok: false, error: "invalid-event" };
          const wall = Number(value.hlc.slice(0, 16));
          if (wall > now + maxPeerSkewMs)
            return { ok: false, error: "clock-skew", retryAt: wall - maxPeerSkewMs };
          const last = await tx.latest(value.node);
          if (value.seq !== (last?.seq ?? 0) + 1) return { ok: false, error: "sequence-gap" };
          if (last && value.hlc <= last.hlc) return { ok: false, error: "clock-regression" };
          await append(tx, value, false);
          return { ok: true, inserted: true };
        }, value.node);
      } catch (error) {
        if (error instanceof CommitTooLarge) return { ok: false, error: "invalid-event" } as const;
        throw error;
      }
    },
    /**
     * A replica's ingest: one commit of the coordinator it follows, in one transaction. The
     * commit's chain and place in its writer's sequence are checked, its events go through the
     * per-event checks, its receipts are stored and its queue changes are applied to queues this
     * engine never runs. If any check fails, nothing of the commit is kept. Holding the commit
     * already is a no-op.
     */
    async ingestCommit(input: unknown, sender: NodeId): Promise<IngestResult> {
      let commit: unknown;
      try {
        commit = JSON.parse(encode(input));
      } catch {
        return { ok: false, error: "invalid-commit" };
      }
      if (!validCommit(commit)) return { ok: false, error: "invalid-commit" };
      const { chain, ...body } = commit;
      const refuse = (error: (IngestResult & { ok: false })["error"]): never => {
        throw new Refusal({ ok: false, error } satisfies IngestResult);
      };
      return run<IngestResult>(async (tx, draft) => {
        const role = await storedRole(tx);
        const following = role?.role === "replica" ? role.following : undefined;
        if (!following || sender !== following.coordinator)
          return { ok: false, error: "invalid-commit" };
        const log = journal(tx);
        const held = await log.find(commit.writer, commit.seq);
        if (held)
          return held.chain === chain
            ? { ok: true, inserted: false }
            : { ok: false, error: "chain-mismatch" };
        const last = await log.last(commit.writer);
        if (commit.seq !== (last?.seq ?? 0) + 1) return { ok: false, error: "sequence-gap" };
        const checked = chained(last?.chain ?? genesis(commit.writer), body);
        if (checked.commit.chain !== chain) return { ok: false, error: "chain-mismatch" };
        if (
          checked.bytes > maxLegacyCommitBytes ||
          !validClock(commit.hlc, commit.writer) ||
          commit.hlc.startsWith("8640000000000000-")
        )
          return { ok: false, error: "invalid-commit" };
        const wall = Number(commit.hlc.slice(0, 16));
        if (wall > draft.now + maxPeerSkewMs)
          return { ok: false, error: "clock-skew", retryAt: wall - maxPeerSkewMs };

        for (const event of commit.events) {
          if (!validEnvelope(event) || event.node !== commit.writer || !accepted(event))
            refuse("invalid-event");
          if (await tx.event(event.id)) refuse("id-conflict");
          const prior = await tx.latest(event.node);
          if (event.seq !== (prior?.seq ?? 0) + 1) refuse("sequence-gap");
          if (prior && event.hlc <= prior.hlc) refuse("clock-regression");
          // A commit's clock is its last event's, so no event of it is later.
          if (event.hlc > commit.hlc) refuse("invalid-commit");
          await append(tx, event, false);
        }
        const final = commit.events.at(-1);
        if (final && final.hlc !== commit.hlc) refuse("invalid-commit");
        for (const receipt of commit.receipts ?? [])
          await tx.put("receipt", receipt.key, JSON.stringify(receipt));
        for (const change of commit.queue ?? []) {
          let applied = true;
          try {
            if (change.op === "enqueue") await tx.enqueue(change.row);
            else if (change.op === "finish") applied = await tx.finish(change.kind, change.key);
            else await tx.failTimer(change.key);
          } catch {
            applied = false;
          }
          // A row enqueued twice, or settled when it isn't pending: not this log's next commit.
          if (!applied) refuse("invalid-commit");
        }
        const watermark = await tx.get("clock", "hlc");
        if (!watermark || commit.hlc > watermark) await tx.put("clock", "hlc", commit.hlc);
        // A Phase 1 baseline is whole once its last commit, the one with `queue`, is held.
        if (commit.legacy)
          await tx.put("clock", "legacy-commits", commit.queue ? "done" : "partial");
        await storeCommit(tx, commit, checked.bytes);
        draft.stored = true;
        return { ok: true, inserted: true };
      }, null);
    },
    /** Makes this store a replica of `authority`'s coordinator (see `follow` in authority.ts). */
    async follow(input: unknown) {
      let authority: unknown;
      try {
        authority = JSON.parse(encode(input));
      } catch {
        return { ok: false, error: "invalid-authority" } as const;
      }
      if (!validAuthority(authority)) return { ok: false, error: "invalid-authority" } as const;
      return run((tx) => follow(tx, self, authority), null);
    },
    /** This engine's place on its store. */
    authority: () => run(async (tx) => (await standing(tx, self)).state, null),
    /** The last commit in the log. */
    head: () => run((tx) => head(tx), null),
    /**
     * The commits after `after` (from the start when absent), with the log's head read in the
     * same transaction. Whole commits only: at most `limit`, and within `maxBytes` except that a
     * page always carries its first commit.
     */
    commits: (after: CommitRef | undefined, limit: number, maxBytes: number) =>
      run((tx) => page(tx, after, limit, maxBytes), null),
    /** Resolves once the log holds a commit after `after`, or when `signal` aborts. */
    async appended(after: CommitRef | undefined, signal: AbortSignal) {
      const beyond = () =>
        run(async (tx) => {
          const end = await journal(tx).head();
          if (!end || !after) return end !== undefined;
          const at = await locate(tx, after);
          // A commit this log doesn't hold: let the caller ask for the page and learn why.
          return "error" in at || at.position < end.position;
        }, null);
      while (!signal.aborted) {
        // Listen first, then look: a commit landing in between still wakes this.
        let wake: () => void = () => {};
        const woken = new Promise<void>((resolve) => {
          wake = resolve;
        });
        const timer = setTimeout(wake, appendPollMs);
        waiters.add(wake);
        signal.addEventListener("abort", wake, { once: true });
        try {
          if (await beyond()) return;
          await woken;
        } finally {
          clearTimeout(timer);
          waiters.delete(wake);
          signal.removeEventListener("abort", wake);
        }
      }
    },
    /** Whether the store's Phase 1 history is in the log: none to import, part of it, or all. */
    baseline: () => run((tx) => baseline(tx), null),
    /** Every delivery attempt recorded for a logical effect, oldest first. */
    attempts: (effect: string) => run((tx) => attemptsSeen(tx, effect, instance), null),
    history: () => store.transaction((tx) => tx.history()),
    projections: (stream: string) => transaction((tx) => state(tx, stream)),
    replay: () => transaction(projections.replay),
    async fireTimer() {
      let picked: string | undefined;
      try {
        return await run(async (tx, { now }) => {
          if (await gate(tx, now)) return false;
          const row = await tx.next("timer", now);
          if (!row) return false;
          picked = row.key;
          const { event, cause, stream, correlationId } = JSON.parse(row.body);
          const fact = await makeEvent(tx, event, stream, component, correlationId, cause, now);
          if (!validEnvelope(fact) || !accepted(fact)) {
            await tx.failTimer(row.key);
            return true;
          }
          await append(tx, fact, true);
          await tx.finish("timer", row.key);
          const reaction = domain.fired?.(fact);
          if (reaction) await decideAndAppend(tx, JSON.parse(encode(reaction)), now, fact.id);
          return true;
        });
      } catch (error) {
        // A timer whose commit can never be written must not block the ones behind it.
        if (!(error instanceof CommitTooLarge) || picked === undefined) throw error;
        const key = picked;
        await run((tx) => tx.failTimer(key));
        return true;
      }
    },
    /**
     * Delivers the next due effect. Before the call, the claim transaction records a delivery
     * attempt for the row's logical effect, and `deliver` is told its number and what is known
     * of the attempt before it.
     *
     * `defer` is asked first, inside the claim: given the effect, its attempts so far and this
     * node's clock, it may return a later time. The row then waits until then and no attempt is
     * recorded, which is how a receiver that must let an interrupted call settle waits it out.
     */
    async dispatch(
      deliver: (effect: Effect, delivery: Delivery) => Promise<Json>,
      visibilityMs = 30000,
      options: {
        defer?: (effect: Effect, attempts: readonly Attempted[], now: number) => number | undefined;
      } = {},
    ) {
      type Claim =
        | { refused: "not-authority" | "clock-ahead" }
        | { deferred: { key: string; until: number } }
        | { job: Effect; delivery: Delivery }
        | undefined;
      const claim = await run<Claim>(async (tx, { now }) => {
        const refused = await gate(tx, now);
        if (refused) return { refused };
        const row = await tx.next("effect", now);
        if (!row) return;
        const job = JSON.parse(row.body) as Effect;
        const effect = job.effect ?? job.key;
        const until = options.defer
          ? options.defer(structuredClone(job), await attemptsSeen(tx, effect, instance), now)
          : undefined;
        if (until !== undefined && until > now) {
          if (!Number.isSafeInteger(until)) throw new RangeError("invalid deferral");
          await tx.deferEffect(row.key, until);
          return { deferred: { key: row.key, until } };
        }
        const delivery = await startAttempt(tx, effect, row.key, now, instance);
        await tx.deferEffect(row.key, deadline(now, visibilityMs));
        return { job, delivery };
      }, null);
      if (!claim) return { status: "idle" } as const;
      if ("refused" in claim) return { status: "idle", refused: claim.refused } as const;
      if ("deferred" in claim) return { status: "deferred", ...claim.deferred } as const;
      const { job, delivery } = claim;
      let result: Json;
      try {
        result = await deliver(structuredClone(job), delivery);
      } catch {
        // The call ended on this side. If this can't be recorded, the attempt stays open,
        // which is the cautious reading.
        await run((tx, { now }) => endAttempt(tx, delivery, "threw", now), null).catch(() => {});
        return { status: "retry", key: job.key } as const;
      }
      let valid: Json | undefined;
      try {
        const text = encode(result);
        // A result too large for any commit is one the log can't carry.
        valid = Buffer.byteLength(text, "utf8") > maxCommitBytes ? undefined : JSON.parse(text);
      } catch {
        valid = undefined;
      }
      const own = owns(job.stream);
      const reaction = own ? domain.completed?.(structuredClone(job), valid) : undefined;
      const completion: Fact =
        valid === undefined
          ? { type: "effect.result_invalid", typeVersion: 1, payload: { key: job.key } }
          : { type: "effect.succeeded", typeVersion: 1, payload: { key: job.key, result: valid } };
      return run(async (tx, { now }) => {
        const refused = await gate(tx, now);
        if (refused) return { status: "retry", key: job.key, refused } as const;
        if (!(await tx.finish("effect", job.key))) {
          await endAttempt(tx, delivery, "superseded", now);
          return { status: "already-recorded" } as const;
        }
        if (!own) {
          const { stream, correlationId, cause } = job;
          await emit(
            tx,
            await makeEvent(tx, completion, stream, component, correlationId, cause, now),
          );
        } else if (reaction)
          await decideAndAppend(tx, JSON.parse(encode(reaction)), now, job.cause);
        const status = valid === undefined ? "invalid-result" : "recorded";
        await endAttempt(tx, delivery, status, now);
        return { status, key: job.key } as const;
      });
    },
  };
}
