/**
 * The server reads everything through a `ReadModelSource`. Two implementations ship:
 * `memorySource` (built from a FactoryEvent sequence, for tests and demo data) and
 * `coreSource` (over packages/core's event log in packages/store).
 */
import {
  type EventEnvelope,
  type EventId,
  type FactoryEvent,
  type FindingsReportedPayload,
  type InboxItem,
  type LedgerEntry,
  type Principal,
  parseEventId,
  type RunDetailResponse,
  type RunSummary,
  validate,
  type WorkItemsResponse,
} from "@agentrail/contracts";
import { entriesOf, initialLedgerState, inWindow, reduceLedger } from "@agentrail/ledger";
import { createProjection, type PolicyBook, type Projection } from "./projection.ts";

export type EventsResult =
  | { ok: true; events: FactoryEvent[] }
  | { ok: false; error: "unknown_event_id" };

export interface EventsQuery {
  /** Return events strictly after this one, in log order. Omitted: from the start of the log. */
  after?: EventId;
  /** Only this run's events. */
  runId?: string;
  limit: number;
}

/** A ledger time window (RFC 3339): `from` inclusive, `to` exclusive, on when a run finished. */
export interface LedgerQuery {
  from?: string;
  to?: string;
}

export interface ReadModelSource {
  /** Enable Slack in default approval channels once the coordinator wires its app. */
  enableSlack?(): void;
  /** Owner-socket diagnostics for findings and replay, read in one store transaction. */
  snapshot?(): Promise<{ events: EventEnvelope[]; projections: { key: string; value: string }[] }>;
  listRuns(): Promise<RunSummary[]>;
  /** Undefined when the run is unknown. */
  getRun(id: string, viewer?: Principal): Promise<RunDetailResponse | undefined>;
  inbox(viewer?: Principal): Promise<InboxItem[]>;
  /**
   * The run ledger (`@agentrail/ledger`'s projection over the same events), sorted by id, kept to
   * entries whose run finished in the window (`inWindow`: `finishedAt`, else `updatedAt`).
   */
  ledger(query?: LedgerQuery): Promise<LedgerEntry[]>;
  listWorkItems(): Promise<WorkItemsResponse>;
  findingsReports?(): Promise<(FindingsReportedPayload & { at: string })[]>;
  restrictedBlob?(hash: string): Promise<boolean>;
  referencesBlob(hash: string): Promise<boolean>;
  hasRun(id: string): Promise<boolean>;
  /** Events after a cursor. `unknown_event_id` when `after` is not in the log. */
  events(query: EventsQuery): Promise<EventsResult>;
  /** The id of the newest event, if any. */
  head(): Promise<EventId | undefined>;
  /**
   * Live subscription: `onAppend` runs after new events become readable through `events`.
   * It carries no payload; readers pull from their own cursor, so nothing is buffered per
   * subscriber and a notification can never be missed between a read and the next wait.
   */
  subscribe(onAppend: () => void): () => void;
  /**
   * Where approval policies come from (the pinned configurations' `approvals`), for
   * `ApprovalView.rules` and the viewer's rights. Replaces any earlier book. Configurations are loaded on read. Optional: a source without it shows no rules.
   */
  usePolicies?(book: PolicyBook): void;
}

export interface MemorySourceOptions {
  slackEnabled?: boolean;
  /** The local owner. Gate asks in the inbox belong to them. */
  owner?: Principal;
  /** Clock used when reading approval expiry. */
  now?: () => number;
  /** Check every event against the v1beta1 catalog schema (default true). */
  validateEvents?: boolean;
  /** Pinned configurations' approval policies (see `ReadModelSource.usePolicies`). */
  policies?: PolicyBook;
}

export const LOCAL_OWNER: Principal = { kind: "user", id: "owner", displayName: "Local owner" };

export interface SourceSnapshot {
  projection: ReturnType<Projection["snapshot"]>;
  ledgerState: ReturnType<typeof initialLedgerState>;
}

/** A read-model source over a projection, fed by `append`. Shared by both implementations. */
export function projectionSource(options: MemorySourceOptions = {}, saved?: SourceSnapshot) {
  let book = options.policies;
  const { policies: _policies, ...rest } = options;
  const projection: Projection = createProjection(
    {
      ...rest,
      owner: options.owner ?? LOCAL_OWNER,
      policies: () => book,
    },
    saved?.projection,
  );
  // The ledger folds the same events with @agentrail/ledger's reducer; entries are derived on
  // read and cached until the next event.
  let ledgerState = saved?.ledgerState ?? initialLedgerState();
  let entries: LedgerEntry[] | undefined;
  const listeners = new Set<() => void>();
  const check = options.validateEvents ?? true;

  function notify() {
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // A broken subscriber must not stop the others.
      }
    }
  }

  /** Folds events in log order. Returns how many were new. Invalid events throw. */
  function append(events: readonly FactoryEvent[]): number {
    let added = 0;
    for (const event of events) {
      if (check) {
        const result = validate("Event", event);
        if (!result.ok)
          throw new TypeError(
            `event ${event.id} (${event.type}) is not a valid catalog event: ${result.errors
              .slice(0, 3)
              .map((e) => `${e.pointer || "/"} ${e.message}`)
              .join("; ")}`,
          );
      }
      if (projection.apply(event)) {
        added++;
        const next = reduceLedger(ledgerState, event);
        if (next !== ledgerState) {
          ledgerState = next;
          entries = undefined;
        }
      }
    }
    if (added > 0) notify();
    return added;
  }

  const source: ReadModelSource = {
    enableSlack: projection.enableSlack,
    usePolicies(next) {
      book = next;
    },
    listRuns: async () => projection.listRuns(),
    async getRun(id, viewer) {
      const digest = projection.approvalConfigDigest(id);
      if (digest) await book?.prime?.(digest);
      return projection.getRun(id, viewer);
    },
    async inbox(viewer) {
      const current = book;
      if (current?.prime)
        await Promise.all(projection.inboxConfigDigests().map((digest) => current.prime?.(digest)));
      return projection.inbox(viewer);
    },
    listWorkItems: async () => projection.listWorkItems(),
    findingsReports: async () => projection.findingsReports(),
    restrictedBlob: async (hash) => projection.restrictedBlob(hash),
    referencesBlob: async (hash) => projection.referencesBlob(hash),
    async ledger(query = {}) {
      entries ??= entriesOf(ledgerState);
      const all = entries;
      const kept =
        query.from === undefined && query.to === undefined
          ? all
          : all.filter((entry) => inWindow(entry, query));
      return structuredClone(kept);
    },
    hasRun: async (id) => projection.hasRun(id),
    head: async () => projection.head(),
    async events({ after, runId, limit }) {
      let position = -1;
      if (after !== undefined) {
        const found = projection.position(after);
        if (found === undefined) return { ok: false, error: "unknown_event_id" };
        position = found;
      }
      return { ok: true, events: projection.eventsAfter(position, limit, runId) };
    },
    subscribe(onAppend) {
      listeners.add(onAppend);
      return () => listeners.delete(onAppend);
    },
  };
  return {
    source,
    append,
    size: () => projection.size(),
    snapshot: (): SourceSnapshot => ({ projection: projection.snapshot(), ledgerState }),
  };
}

/** An in-memory source built from a FactoryEvent sequence. `append` adds more, live. */
export function memorySource(events: readonly FactoryEvent[] = [], options?: MemorySourceOptions) {
  const inner = projectionSource(options);
  inner.append(events);
  return {
    ...inner.source,
    append: (more: readonly FactoryEvent[]) => inner.append(more),
  };
}

/** True when `id` is a syntactically valid event id. */
export function isEventId(id: string): id is EventId {
  try {
    parseEventId(id);
    return true;
  } catch {
    return false;
  }
}
