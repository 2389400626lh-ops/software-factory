/**
 * The server reads everything through a `ReadModelSource`. Two implementations ship:
 * `memorySource` (built from a FactoryEvent sequence, for tests and demo data) and
 * `coreSource` (over packages/core's event log in packages/store).
 */
import {
  type EventId,
  type FactoryEvent,
  type InboxItem,
  type Principal,
  parseEventId,
  type RunDetailResponse,
  type RunSummary,
  validate,
} from "@agentrail/contracts";
import { createProjection, type Projection } from "./projection.ts";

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

export interface ReadModelSource {
  listRuns(): Promise<RunSummary[]>;
  /** Undefined when the run is unknown. */
  getRun(id: string): Promise<RunDetailResponse | undefined>;
  inbox(): Promise<InboxItem[]>;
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
}

export interface MemorySourceOptions {
  /** The local owner. Gate asks in the inbox belong to them. */
  owner?: Principal;
  /** Check every event against the v1beta1 catalog schema (default true). */
  validateEvents?: boolean;
}

export const LOCAL_OWNER: Principal = { kind: "user", id: "owner", displayName: "Local owner" };

/** A read-model source over a projection, fed by `append`. Shared by both implementations. */
export function projectionSource(options: MemorySourceOptions = {}) {
  const projection: Projection = createProjection({ owner: options.owner ?? LOCAL_OWNER });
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
      if (projection.apply(event)) added++;
    }
    if (added > 0) notify();
    return added;
  }

  const source: ReadModelSource = {
    listRuns: async () => projection.listRuns(),
    getRun: async (id) => projection.getRun(id),
    inbox: async () => projection.inbox(),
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
  return { source, append, size: () => projection.size() };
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
