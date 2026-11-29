/**
 * Keeps a replica's log in step with its coordinator (ADR-0013): hello, then pull the commits
 * after the last one held, page by page, long-polling once it has caught up.
 *
 * - **The cursor is the log itself.** Every page asks after `log.last()`, read from the store, so
 *   a restart, a crash mid-page or a lost disk resumes from what is really held. Ingesting a
 *   commit already held is a no-op.
 * - **One coordinator.** It follows the one address it was given and the authority it first saw
 *   there. A page with another authority, a commit that doesn't chain, a gap, another writer, or
 *   the coordinator's own `fork` or `ahead` stops it until a person runs `rebuild`. It never
 *   keeps any part of a refused commit: core ingests a commit in one transaction or not at all.
 * - **Network trouble never throws.** A failed call is retried with backoff, from hello, so a
 *   coordinator restart mid-tail costs one failed long-poll.
 * - **The copy's age outlives the process.** The time of the last page ingested whole is kept
 *   where the caller says (`synced`, beside the log), and a rebuild clears it, so a copy started
 *   while the coordinator can't be reached still says how old it is.
 */

import { isDeepStrictEqual } from "node:util";
import type { EventEnvelope, NodeId, Sha256 } from "@agentrail/contracts";
import { chained, validCommit } from "@agentrail/core";
import type { Result } from "@agentrail/workflow";
import { standbyReadiness } from "./blobs.ts";
import {
  type CallError,
  commitPath,
  isLogPage,
  isStub,
  isWelcome,
  parseJson,
  readError,
  readValue,
  refOf,
  refQuery,
  sameRef,
  showRef,
  syncError,
  utf8,
} from "./codec.ts";
import {
  type CommitRef,
  type CommitStub,
  type IngestResult,
  type LogCommit,
  type LogPage,
  type PeerRequest,
  type PeerResponse,
  type ReplicaStatus,
  type Replicator,
  type ReplicatorOptions,
  SYNC_LIMITS,
  SYNC_PREFIX,
  SYNC_PROTOCOL,
  SYNC_ROUTES,
  type SyncError,
  type SyncHello,
  type SyncWelcome,
} from "./contract.ts";

/** What the replicator needs beyond the contract's options. Every field has a default. */
export type ReplicatorSettings = {
  /** This build's version, for the coordinator's node list. */
  version?: string;
  clock?: () => number;
  /** Resolves after `ms`, or as soon as `signal` aborts. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** In [0, 1): spreads retries. */
  random?: () => number;
  /** Commits asked for per page (at most `SYNC_LIMITS.pageCommits`). */
  pageCommits?: number;
  /** How long a long-poll asks the coordinator to hold (at most `SYNC_LIMITS.waitMs`). */
  waitMs?: number;
  /** A request's timeout, and what a long-poll adds to its wait. */
  timeoutMs?: number;
  /** The first retry delay and the longest. */
  backoffMs?: { first: number; most: number };
  /**
   * Which events' blobs to keep readable offline (the events of pinned runs). With `blobRefs`
   * and `blobs`, their blobs are fetched as their commits arrive. A failed fetch is retried the
   * next time the blob is viewed.
   */
  pinned?: (event: EventEnvelope) => boolean;
  /** The blob hashes an event tombstones (`artifact.tombstoned`): the cache drops them. */
  tombstoned?: (event: EventEnvelope) => readonly Sha256[];
  /** Told on every status change, for logs. */
  onStatus?: (status: ReplicaStatus) => void;
  /**
   * The last successful sync, kept beside the log so a restart still knows the copy's age
   * (P2-R2d N13). Without it the time lives only in this process, and a copy started while the
   * coordinator can't be reached reports none.
   *
   * - `at`: the time an earlier process kept, read before this one starts. The status carries
   *   it from the start, until a page arrives.
   * - `keep`: called with the time of each page that was ingested whole, and with `undefined`
   *   once a rebuild has emptied the log. It may reject: the log goes on, and the time is kept
   *   with the next page.
   */
  synced?: { at?: number; keep(at: number | undefined): Promise<void> };
};

/** A `Replicator` a person can restart from the beginning after a `fork` or `ahead`. */
export type LocalReplicator = Replicator & {
  /**
   * `factory replica --rebuild`: exports the local log, empties it, and copies the coordinator's
   * log from the start. Works while `run` is going (it pauses the loop) or before it starts.
   */
  rebuild(): Promise<Result<{ exported: number; path: string }, SyncError>>;
};

/** Refusals that mean this log and the coordinator's aren't one history. */
const FORKS = new Set<string>(["chain-mismatch", "sequence-gap", "not-followed", "id-conflict"]);

const defaultSleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });

/** What one step of the loop asks for next. */
type Step =
  /** Keep going without waiting. */
  | { next: "continue" }
  /** Start again from hello after a delay. */
  | { next: "reconnect"; state: "connecting" | "failed"; error: SyncError; afterMs?: number }
  /** Stop until a person rebuilds. */
  | { next: "halt"; error: SyncError };

export function replicator(
  options: ReplicatorOptions,
  settings: ReplicatorSettings = {},
): LocalReplicator {
  const { log, transport, roles, blobRefs, blobs } = options;
  let coordinator = options.coordinator;
  const clock = settings.clock ?? Date.now;
  const sleep = settings.sleep ?? defaultSleep;
  const random = settings.random ?? Math.random;
  const pageCommits = Math.min(
    settings.pageCommits ?? SYNC_LIMITS.pageCommits,
    SYNC_LIMITS.pageCommits,
  );
  const waitMs = Math.min(settings.waitMs ?? SYNC_LIMITS.waitMs, SYNC_LIMITS.waitMs);
  const timeoutMs = settings.timeoutMs ?? 10_000;
  const backoff = settings.backoffMs ?? { first: 250, most: 30_000 };

  const kept = settings.synced?.at;
  let status: ReplicaStatus = {
    state: "connecting",
    ...(kept === undefined ? {} : { syncedAt: kept }),
  };
  /** Keeps the last sync's time beside the log. A time that can't be kept doesn't stop the log. */
  async function keepSynced(at: number | undefined) {
    try {
      await settings.synced?.keep(at);
    } catch {
      // Kept with the next page.
    }
  }
  function set(next: ReplicaStatus) {
    status = next;
    settings.onStatus?.({ ...next });
  }
  /** Changes the state, keeping what is known of the coordinator and the last sync. */
  function move(state: ReplicaStatus["state"], error?: SyncError) {
    const { error: _old, state: _state, ...kept } = status;
    set({ ...kept, state, ...(error ? { error } : {}) });
  }

  // ─── Calls ───────────────────────────────────────────────────────────────────────────────────

  async function call(request: PeerRequest): Promise<Result<PeerResponse, CallError>> {
    const answer = await transport.request(coordinator, request);
    return answer.ok ? answer : { ok: false, error: { transport: answer.error } };
  }

  /** What a failed call means for the loop. */
  function failed(error: CallError, signal: AbortSignal): Step {
    if ("transport" in error) {
      if (signal.aborted) return { next: "continue" };
      const { code, message } = error.transport;
      return {
        next: "reconnect",
        state: "connecting",
        error: syncError("unavailable", `the coordinator can't be reached (${code}): ${message}`),
      };
    }
    const refusal = error.sync;
    if (refusal.code === "fork" || refusal.code === "ahead")
      return { next: "halt", error: refusal };
    if (refusal.code === "unavailable")
      return {
        next: "reconnect",
        state: "connecting",
        error: refusal,
        ...(refusal.retryAfterMs === undefined ? {} : { afterMs: refusal.retryAfterMs }),
      };
    // Not this replica's to fix by waiting a moment: a clock, a grant, a version, an address.
    return { next: "reconnect", state: "failed", error: refusal };
  }

  /** The coordinator this session talks to, as hello named it. */
  type Session = { sender: NodeId; authority: NonNullable<SyncWelcome["authority"]> };

  async function hello(signal: AbortSignal): Promise<Result<Session, Step>> {
    const localState = await log.authority();
    const local = localState.state === "replica" ? localState.following : undefined;
    if (local && local.how !== "initial") {
      const active = options.candidates?.find(
        (c) => c.node === local.coordinator && c.key === local.key,
      );
      if (active && isDeepStrictEqual(coordinator, options.coordinator))
        coordinator = active.address;
    }
    const last = await log.last();
    const body: SyncHello = {
      protocol: SYNC_PROTOCOL,
      version: settings.version ?? "0.0.0",
      roles,
      ...(local ? { epochSeen: local.epoch, coordinatorKeySeen: local.key } : {}),
      ...(roles.includes("standby") ? { promotionVersion: 1 as const } : {}),
      clock: clock(),
      ...(last ? { last } : {}),
    };
    const answer = await call({
      method: "POST",
      path: SYNC_ROUTES.hello,
      headers: { "content-type": "application/json" },
      body: utf8(JSON.stringify(body)),
      signal,
      timeoutMs,
    });
    if (!answer.ok) return { ok: false, error: failed(answer.error, signal) };
    const read = readValue(answer.value, isWelcome, "welcome");
    if (!read.ok) return { ok: false, error: failed(read.error, signal) };
    const welcome: SyncWelcome = read.value;
    const refuse = (error: SyncError, halt = false): Result<Session, Step> => ({
      ok: false,
      error: halt ? { next: "halt", error } : { next: "reconnect", state: "failed", error },
    });
    set({ ...status, coordinator: welcome.node });
    if (welcome.state === "replica")
      return refuse(
        syncError("not_coordinator", `${welcome.node} is a replica, not the coordinator`, {
          ...(welcome.authority ? { coordinator: welcome.authority.coordinator } : {}),
        }),
      );
    // The coordinator checked this replica's clock; check the coordinator's too, before any
    // commit moves (ADR-0013 condition 1).
    const skew = Math.abs(welcome.serverTime - clock());
    const allowed = Math.min(welcome.maxSkewMs, SYNC_LIMITS.skewMs);
    if (skew > allowed)
      return refuse(
        syncError(
          "clock_skew",
          `this clock and the coordinator's differ by ${skew} ms; at most ${allowed} ms is allowed`,
        ),
      );
    if (roles.includes("replica") && !welcome.granted.includes("replica"))
      return refuse(syncError("forbidden", "the coordinator didn't grant the replica role"));
    if (!welcome.authority)
      return refuse(syncError("unavailable", "the coordinator named no authority"));
    if (roles.includes("standby") && !welcome.granted.includes("standby"))
      return refuse(syncError("forbidden", "standby grant required"));
    const a = welcome.authority;
    if (
      a.how !== "initial" &&
      !options.candidates?.some(
        (c) =>
          c.node === a.coordinator && c.key === a.key && isDeepStrictEqual(c.address, coordinator),
      )
    )
      return refuse(syncError("forbidden", "successor is not pinned"), true);
    const state = await log.authority();
    const earlier = state.state === "replica" ? state.following : undefined;
    if (earlier && a.epoch < earlier.epoch)
      return refuse(syncError("stale_epoch", "older authority"), true);
    if (earlier && a.epoch === earlier.epoch && !isDeepStrictEqual(a, earlier) && a.epoch > 1)
      return refuse(syncError("epoch_conflict", "competing authority"), true);
    if (
      welcome.state === "retired" &&
      welcome.successor &&
      !roles.includes("standby") &&
      sameRef(last, welcome.head)
    ) {
      const next = options.candidates?.find(
        (c) => c.node === welcome.successor?.node && c.key === welcome.successor.key,
      );
      if (next && !isDeepStrictEqual(next.address, coordinator)) {
        coordinator = next.address;
        return {
          ok: false,
          error: {
            next: "reconnect",
            state: "connecting",
            error: syncError("unavailable", "connecting to appointed successor"),
            afterMs: 0,
          },
        };
      }
    }
    const followed = await log.follow(welcome.authority);
    if (!followed.ok) return refuse(followed.error, followed.error.code === "fork");
    return { ok: true, value: { sender: welcome.node, authority: a } };
  }

  /** A stub's commit, fetched alone and checked against the reference the stub gave. */
  async function fetchStub(stub: CommitStub, signal: AbortSignal): Promise<Result<unknown, Step>> {
    const answer = await call({
      method: "GET",
      path: `${commitPath(SYNC_PREFIX, stub.ref)}?chain=${encodeURIComponent(stub.ref.chain)}`,
      signal,
      // A large commit takes longer than a page.
      timeoutMs: timeoutMs + Math.ceil(stub.sizeBytes / 1024),
    });
    if (!answer.ok) return { ok: false, error: failed(answer.error, signal) };
    if (answer.value.status !== 200)
      return { ok: false, error: failed(readError(answer.value), signal) };
    const parsed = parseJson(answer.value.body);
    const commit = parsed?.value as Partial<LogCommit> | undefined;
    const named =
      typeof commit === "object" && commit !== null
        ? { writer: commit.writer, seq: commit.seq, chain: commit.chain }
        : undefined;
    if (!named || !sameRef(named as CommitRef, stub.ref))
      return {
        ok: false,
        error: {
          next: "halt",
          error: syncError(
            "fork",
            `the commit fetched for the stub ${showRef(stub.ref)} isn't that commit`,
          ),
        },
      };
    return { ok: true, value: commit };
  }

  /** What a refused commit means: wait for the clock, or stop. */
  function refused(result: IngestResult & { ok: false }, ref: CommitRef): Step {
    if (result.error === "clock-skew") {
      const wait = Math.max(0, (result.retryAt ?? clock()) - clock());
      return {
        next: "reconnect",
        state: "connecting",
        error: syncError(
          "clock_skew",
          `commit ${showRef(ref)} is too far ahead of this node's clock`,
          { retryAfterMs: wait },
        ),
        afterMs: Math.min(wait, backoff.most),
      };
    }
    const what = `the coordinator's commit ${showRef(ref)} was refused (${result.error})`;
    return {
      next: "halt",
      error: FORKS.has(result.error) ? syncError("fork", what) : syncError("invalid", what),
    };
  }

  /**
   * Blobs a commit's events retire, and the ones they ask for. The log is what must not fall
   * behind, so pinned blobs are fetched behind it, one batch at a time, and a blob that couldn't
   * be fetched is fetched again when it is viewed.
   */
  let pins: Promise<void> = Promise.resolve();
  async function afterCommit(commit: unknown, signal: AbortSignal) {
    if (!blobs) return;
    const events = (commit as LogCommit).events;
    try {
      if (
        !roles.includes("standby") &&
        settings.tombstoned &&
        "drop" in blobs &&
        typeof blobs.drop === "function"
      )
        for (const event of events)
          for (const hash of settings.tombstoned(event)) await blobs.drop(hash);
    } catch {
      // A cache that can't drop a blob doesn't stop the log.
    }
    if (!settings.pinned || !blobRefs) return;
    const wanted = events.filter(settings.pinned).flatMap((event) => [...blobRefs(event)]);
    if (wanted.length === 0) return;
    pins = pins
      .then(() => blobs.pin(wanted, signal))
      .then(
        () => undefined,
        () => undefined,
      );
  }

  /** Pages in a row that said more was ready and brought nothing this log didn't hold. */
  let idle = 0;

  /** One page: ask after the last commit held, ingest what comes, say what to do next. */
  async function pull(session: Session, tailing: boolean, signal: AbortSignal) {
    const last = await log.last();
    const wait = tailing ? waitMs : 0;
    const query = [refQuery(last), `limit=${pageCommits}`, `waitMs=${wait}`].filter(Boolean);
    const answer = await call({
      method: "GET",
      path: `${SYNC_ROUTES.log}?${query.join("&")}`,
      signal,
      timeoutMs: wait + timeoutMs,
    });
    if (!answer.ok) return { step: failed(answer.error, signal) };
    if (answer.value.body.byteLength > SYNC_LIMITS.pageBytes)
      return {
        step: failed(
          { transport: { code: "protocol", message: "the page is over pageBytes" } },
          signal,
        ),
      };
    const read = readValue(answer.value, isLogPage, "log page");
    if (
      !read.ok &&
      "sync" in read.error &&
      (read.error.sync.code === "fork" || read.error.sync.code === "ahead") &&
      session.authority.how === "recovery" &&
      last?.writer === session.authority.adopted.writer &&
      last.seq > session.authority.adopted.seq
    ) {
      const a = session.authority;
      const opening = await call({
        method: "GET",
        path: `${SYNC_ROUTES.log}?${refQuery(a.adopted)}&limit=1`,
        signal,
        timeoutMs,
      });
      if (!opening.ok) return { step: failed(opening.error, signal) };
      const page = readValue(opening.value, isLogPage, "adoption proof");
      if (!page.ok) return { step: failed(page.error, signal) };
      const first = page.value.commits[0];
      if (
        !first ||
        !validCommit(first) ||
        first.authority?.kind !== "promote" ||
        first.writer !== a.writer ||
        first.seq !== 1 ||
        !isDeepStrictEqual(first.authority.authority, a)
      )
        return {
          step: {
            next: "halt",
            error: syncError("fork", "missing recovery opening"),
          } satisfies Step,
        };
      const { chain, ...body } = first;
      if (chained(a.adopted.chain, body).commit.chain !== chain)
        return {
          step: {
            next: "halt",
            error: syncError("fork", "invalid recovery opening"),
          } satisfies Step,
        };
      if (!log.quarantine)
        return {
          step: {
            next: "halt",
            error: syncError("orphaned", "verified recovery precedes local tail", {
              adopted: a.adopted,
            }),
          } satisfies Step,
        };
      const archived = await log.quarantine(a.adopted);
      return archived.ok
        ? { step: { next: "continue" } satisfies Step }
        : { step: { next: "halt", error: archived.error } satisfies Step };
    }
    if (!read.ok) return { step: failed(read.error, signal) };
    const page: LogPage = read.value;
    if (page.commits.length > SYNC_LIMITS.pageCommits)
      return {
        step: failed(
          { transport: { code: "protocol", message: "the page is over pageCommits" } },
          signal,
        ),
      };
    if (!isDeepStrictEqual(page.authority, session.authority))
      return {
        step: {
          next: "halt",
          error: syncError("fork", "page authority differs from hello"),
        } satisfies Step,
      };
    const followed = await log.follow(page.authority);
    if (!followed.ok) return { step: { next: "halt", error: followed.error } satisfies Step };
    if (page.head.writer !== page.authority.writer)
      return {
        step: {
          next: "halt",
          error: syncError("fork", `the log's head is by ${page.head.writer}, not its writer`),
        } satisfies Step,
      };

    let held = last;
    let inserted = 0;
    for (const entry of page.commits) {
      if (signal.aborted) return { step: { next: "continue" } satisfies Step };
      let commit: unknown = entry;
      if (isStub(entry)) {
        const fetched = await fetchStub(entry, signal);
        if (!fetched.ok) return { step: fetched.error };
        commit = fetched.value;
      }
      const result = await log.ingest(commit, session.sender);
      if (!result.ok) return { step: refused(result, refOf(entry)) };
      held = refOf(entry);
      if (result.inserted) {
        inserted++;
        await afterCommit(commit, signal);
      }
    }
    const baseline = await log.baseline();
    let readiness: ReplicaStatus["readiness"];
    if (roles.includes("standby") && (!options.standbySnapshot || !blobs))
      throw new Error("standby blob index and cache required");
    if (roles.includes("standby") && options.standbySnapshot && blobs) {
      const snapshot = await options.standbySnapshot();
      readiness = (
        await standbyReadiness(
          snapshot.refs,
          blobs,
          baseline,
          sameRef(snapshot.tip, page.head),
          signal,
        )
      ).readiness;
    }
    const syncedAt = clock();
    // Beside the commits it came with, before anyone is told: a restart finds the same time.
    await keepSynced(syncedAt);
    set({
      ...(readiness ? { readiness } : {}),
      state: baseline ? "tailing" : "copying",
      ...(status.coordinator ? { coordinator: status.coordinator } : {}),
      syncedAt,
      lagCommits: Math.max(0, page.head.seq - (held?.seq ?? 0)),
    });
    // "More" that brings nothing new would spin. A lost cursor explains it once or twice (the
    // commits come again and are no-ops); after that it is a broken answer.
    idle = page.more && inserted === 0 ? idle + 1 : 0;
    if (page.more && (page.commits.length === 0 || idle > 3))
      return {
        step: failed(
          {
            transport: {
              code: "protocol",
              message: "the coordinator keeps saying more is ready and sends nothing new",
            },
          },
          signal,
        ),
      };
    return { step: { next: "continue" } satisfies Step, tailing: !page.more };
  }

  // ─── The loop ────────────────────────────────────────────────────────────────────────────────

  type Rebuilt = Result<{ exported: number; path: string }, SyncError>;
  let running = false;
  /** A rebuild someone asked for while the loop runs, and how to interrupt the loop for it. */
  let wanted: ((result: Rebuilt) => void)[] = [];
  let interrupt: (() => void) | undefined;

  async function rebuildNow(): Promise<Rebuilt> {
    move("rebuilding");
    const result = await log.rebuild();
    if (result.ok) {
      // The log is empty again: it has no last sync, here or kept.
      await keepSynced(undefined);
      set({ state: "connecting" });
    } else move("failed", result.error);
    return result;
  }

  return {
    status: () => ({ ...status }),
    rebuild() {
      if (!running) return rebuildNow();
      return new Promise<Rebuilt>((resolve) => {
        wanted.push(resolve);
        interrupt?.();
      });
    },
    async run(signal) {
      if (running) throw new Error("this replicator is already running");
      running = true;
      let delay = backoff.first;
      let halted = false;
      try {
        while (!signal.aborted) {
          // Each turn can be cut short by the caller's signal or by a rebuild request.
          const turn = new AbortController();
          const cut = () => turn.abort();
          signal.addEventListener("abort", cut, { once: true });
          interrupt = cut;
          try {
            if (wanted.length > 0) {
              const waiting = wanted;
              wanted = [];
              const result = await rebuildNow();
              for (const resolve of waiting) resolve(result);
              halted = false;
              delay = backoff.first;
              continue;
            }
            if (halted) {
              // Stopped until a person acts: `rebuild`, or the end of `run`.
              await new Promise<void>((resolve) => {
                if (turn.signal.aborted) return resolve();
                turn.signal.addEventListener("abort", () => resolve(), { once: true });
              });
              continue;
            }
            let step: Step;
            const greeted = await hello(turn.signal);
            if (!greeted.ok) step = greeted.error;
            else {
              move((await log.baseline()) ? "tailing" : "copying");
              let tailing = false;
              idle = 0;
              step = { next: "continue" };
              while (step.next === "continue" && !turn.signal.aborted) {
                const pulled = await pull(greeted.value, tailing, turn.signal);
                step = pulled.step;
                tailing = pulled.tailing ?? false;
                // A page that arrived whole: the next failure starts the backoff over.
                if (pulled.tailing !== undefined) delay = backoff.first;
              }
            }
            if (turn.signal.aborted) continue;
            if (step.next === "halt") {
              halted = true;
              move("stopped", step.error);
            } else if (step.next === "reconnect") {
              move(step.state, step.error);
              const pause = step.afterMs ?? delay * (0.5 + random() / 2);
              delay = Math.min(delay * 2, backoff.most);
              await sleep(pause, turn.signal);
            }
          } finally {
            signal.removeEventListener("abort", cut);
            interrupt = undefined;
          }
        }
      } finally {
        running = false;
        await pins;
        // A rebuild asked for as the loop ended still happens.
        const waiting = wanted;
        wanted = [];
        if (waiting.length > 0) {
          const result = await rebuildNow();
          for (const resolve of waiting) resolve(result);
        }
      }
    },
  };
}
