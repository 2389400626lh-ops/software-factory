/**
 * Where a verification's catalog events go. The pipeline appends through `VerifyLog` and reads
 * the run's earlier events back to know its status, its artifact versions and which heads were
 * already verified.
 *
 * Two implementations: `memoryVerifyLog` (tests, and anything that exports and forgets) and
 * `sourceVerifyLog`, over the server's `coreSource` (`factory up`'s SQLite store), which appends
 * through packages/core's engine. Both refuse an event that doesn't validate against
 * `events.schema.json`, and both treat a repeated `key` as already appended.
 */
import {
  type Actor,
  type EventEnvelope,
  type FactoryEvent,
  formatEventId,
  validate,
} from "@agentrail/contracts";
import { tick } from "@agentrail/core";

/** A catalog event before the log stamps it with an id, a clock and a position. */
export type VerifyFact = {
  /** Idempotency key: appending the same key twice appends once. */
  key: string;
  type: FactoryEvent["type"];
  typeVersion: 1;
  /** `run:<id>` or `work_item:<id>`. */
  stream: string;
  actor: Actor;
  payload: unknown;
  /** Wall-clock time, ms since the epoch. */
  at: number;
  correlationId?: string;
};

export interface VerifyLog {
  /** The run's own events (its `run:<id>` stream), in log order. Empty for a new run. */
  runEvents(runId: string): Promise<readonly FactoryEvent[]>;
  /** Appends in order. Rejects (and stops) on the first fact the catalog doesn't accept. */
  append(facts: readonly VerifyFact[]): Promise<void>;
}

/** An in-memory log on one node. `events` holds every stamped envelope in order. */
export function memoryVerifyLog(node = "local"): VerifyLog & {
  readonly events: readonly FactoryEvent[];
} {
  formatEventId(node, 1);
  const events: FactoryEvent[] = [];
  const keys = new Set<string>();
  let hlc: string | undefined;
  return {
    events,
    async runEvents(runId) {
      return events.filter((e) => e.stream === `run:${runId}`);
    },
    async append(facts) {
      for (const fact of facts) {
        if (keys.has(fact.key)) continue;
        hlc = tick(node, fact.at, hlc);
        const envelope: EventEnvelope = {
          id: formatEventId(node, events.length + 1),
          node,
          seq: events.length + 1,
          hlc,
          type: fact.type,
          typeVersion: fact.typeVersion,
          stream: fact.stream,
          actor: fact.actor,
          occurredAt: new Date(fact.at).toISOString(),
          ...(fact.correlationId === undefined ? {} : { correlationId: fact.correlationId }),
          payload: fact.payload,
        };
        const checked = validate("Event", envelope);
        if (!checked.ok) {
          const first = checked.errors[0];
          throw new TypeError(
            `${fact.type} is not a valid catalog event: ${first?.pointer || "/"} ${first?.message ?? ""}`,
          );
        }
        keys.add(fact.key);
        events.push(envelope as FactoryEvent);
      }
    },
  };
}

/** What `sourceVerifyLog` needs from the server's `CoreSource`. */
export interface AppendableSource {
  events(query: {
    after?: `${string}:${number}`;
    runId?: string;
    limit: number;
  }): Promise<{ ok: true; events: FactoryEvent[] } | { ok: false; error: string }>;
  append(
    facts: readonly {
      key: string;
      type: FactoryEvent["type"];
      typeVersion: number;
      payload: unknown;
      stream: string;
      actor: Actor;
      at?: number;
      correlationId?: string;
    }[],
  ): Promise<unknown>;
}

/** A VerifyLog over `coreSource(store)` from @agentrail/server. */
export function sourceVerifyLog(source: AppendableSource): VerifyLog {
  return {
    async runEvents(runId) {
      const all: FactoryEvent[] = [];
      let after: `${string}:${number}` | undefined;
      for (;;) {
        const page = await source.events({
          runId,
          limit: 500,
          ...(after === undefined ? {} : { after }),
        });
        if (!page.ok) throw new Error(`reading run ${runId}: ${page.error}`);
        all.push(...page.events);
        if (page.events.length < 500) return all.filter((e) => e.stream === `run:${runId}`);
        after = page.events[page.events.length - 1]?.id as `${string}:${number}`;
      }
    },
    async append(facts) {
      await source.append(facts);
    },
  };
}
