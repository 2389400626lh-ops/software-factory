/**
 * A ReadModelSource over packages/core's event log (stored by packages/store).
 *
 * What core provides today: the append-only log with gapless per-node ids, HLCs, receipts and a
 * generic projection mechanism, but no catalog projections (runs, inbox, evidence). So this
 * adapter pages through the log in append order (`historyPage`) and folds each catalog event
 * into the server's own projection (projection.ts). The fold is in memory and rebuilt at open;
 * for a local factory that is cheap, and it can move into core as real projections later.
 *
 * Writes go through `engine.handle` with a small pass-through domain whose commands carry
 * catalog facts, so every append is validated against the catalog schema and committed with a
 * receipt (a repeated command key is a no-op). Wave 2's run machine will write through its own
 * domain on the same store; `sync()` (or `pollMs`) picks those events up.
 */
import { type Actor, type FactoryEvent, type Principal, validate } from "@agentrail/contracts";
import { type Domain, type EngineOptions, engine, type Handled } from "@agentrail/core";
import type { EventStore } from "@agentrail/store";
import type { PolicyBook } from "./projection.ts";
import { projectionSource, type ReadModelSource } from "./source.ts";

/** A catalog event before the engine gives it an id, clock and stream position. */
export interface CatalogFact {
  type: FactoryEvent["type"];
  typeVersion: number;
  payload: unknown;
  stream: string;
  actor: Actor;
  /** Wall-clock time to record (ms since the epoch). Defaults to now. */
  at?: number;
  correlationId?: string;
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Body = { type: string; typeVersion: number; payload: Json };

/** A core refusal of a catalog append, with the command key it refused. */
export class CoreAppendError extends Error {
  readonly code: Extract<Handled, { ok: false }>["error"];
  readonly key: string;

  constructor(key: string, code: CoreAppendError["code"]) {
    super(`append ${key}: ${code}`);
    this.code = code;
    this.key = key;
  }
}

export interface CoreSourceOptions {
  /** The local node id that appends (default "local"). */
  node?: string;
  identity?: EngineOptions["identity"];
  owner?: Principal;
  /** Also re-read the log on this interval, for writers that bypass `append`. 0 disables. */
  pollMs?: number;
  /** Called when the background poll fails (it keeps going). */
  onError?: (error: unknown) => void;
  /** Pinned configurations' approval policies (see `ReadModelSource.usePolicies`). */
  policies?: PolicyBook;
}

/** A domain whose commands each carry one catalog fact, validated against the catalog. */
const passThrough: Domain<Body, Record<string, never>> = {
  projections: {},
  decide: (command) => [command.body],
  accepts: (event) => validate("Event", event).ok,
};

export async function coreSource(store: EventStore, options: CoreSourceOptions = {}) {
  const inner = projectionSource({
    ...(options.owner ? { owner: options.owner } : {}),
    ...(options.policies ? { policies: options.policies } : {}),
  });
  let at: number | undefined;
  const writer = engine(
    store,
    options.node ?? "local",
    passThrough as never,
    () => at ?? Date.now(),
    options.identity ? { identity: options.identity } : {},
  );
  let cursor: number | string = 0;
  let skipped = 0;

  // One reader at a time: concurrent syncs would race on the cursor.
  let chain: Promise<unknown> = Promise.resolve();
  function serial<T>(work: () => Promise<T>): Promise<T> {
    const next = chain.then(work, work);
    chain = next.catch(() => undefined);
    return next;
  }

  /** Reads events committed since the last sync and folds them. Returns how many were new. */
  function sync() {
    return serial(async () => {
      let added = 0;
      while (true) {
        const page = await store.transaction((tx) => tx.historyPage(cursor, 256));
        const events: FactoryEvent[] = [];
        for (const { position, event } of page) {
          cursor = position;
          // The engine's own events (effect results) are not catalog events; skip them.
          if (validate("Event", event).ok) events.push(event as FactoryEvent);
          else skipped++;
        }
        added += inner.append(events);
        if (page.length < 256) break;
      }
      return added;
    });
  }

  /** Appends catalog facts, one command each, in order, then syncs. Keys make it idempotent. */
  function append(facts: readonly (CatalogFact & { key: string })[]) {
    return serial(async () => {
      const ids: string[] = [];
      for (const fact of facts) {
        at = fact.at;
        try {
          const result = await writer.handle({
            key: fact.key,
            stream: fact.stream,
            actor: fact.actor,
            body: { type: fact.type, typeVersion: fact.typeVersion, payload: fact.payload as Json },
            ...(fact.correlationId === undefined ? {} : { correlationId: fact.correlationId }),
          });
          if (!result.ok) throw new CoreAppendError(fact.key, result.error);
          ids.push(...result.ids);
        } finally {
          at = undefined;
        }
      }
      return ids;
    }).then(async (ids) => {
      await sync();
      return ids;
    });
  }

  await sync();
  const timer =
    options.pollMs && options.pollMs > 0
      ? setInterval(() => {
          sync().catch((error) => options.onError?.(error));
        }, options.pollMs)
      : undefined;
  timer?.unref?.();

  const source: ReadModelSource = inner.source;
  return {
    ...source,
    snapshot: () =>
      store.transaction(async (tx) => ({
        events: await tx.history(),
        projections: await tx.projectionRows(),
      })),
    append,
    sync,
    /** Non-catalog events the log holds (engine bookkeeping), which the API does not expose. */
    skipped: () => skipped,
    /** Stops polling. The caller closes the store. */
    async close() {
      if (timer) clearInterval(timer);
      await chain;
    },
  };
}

export type CoreSource = Awaited<ReturnType<typeof coreSource>>;
