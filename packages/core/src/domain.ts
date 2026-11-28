import type { Actor, EventEnvelope, EventId } from "@agentrail/contracts";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export interface Fact {
  type: string;
  typeVersion: number;
  payload: Json;
  /** The event that directly caused this one. Defaults to the trigger, when there is one. */
  causationId?: EventId;
}
export interface Command<C extends Json> {
  key: string;
  stream: string;
  actor: Actor;
  body: C;
  correlationId?: string;
}
export type Views = Record<string, Json>;
export type Projections<S extends Views> = {
  [K in keyof S]: {
    perStream?: boolean;
    appliesTo?(event: EventEnvelope): boolean;
    initial: S[K];
    reduce: (state: S[K], event: EventEnvelope) => S[K];
    /**
     * A global projection's version, for one added to a domain whose stores already hold events,
     * or one whose fold changed (P2-F76). A store records the version its row was built at
     * (`clock`, `projection-version:<name>`); while that is below this one, the row is folded
     * from the whole log, once: by the writer in its next transaction, before that transaction's
     * work reads anything, and by a replica in the transaction that ingests its next commit. Until
     * then a read folds it in memory and writes nothing. Absent: the row starts at `initial` when
     * it is absent, as before. Ignored on a per-stream projection.
     */
    version?: number;
  };
};
export interface Domain<C extends Json, S extends Views> {
  projections: Projections<S>;
  /**
   * `leases`: the leases `leasesRead` named that are live at `now`, by key, as this transaction
   * read their rows. Absent when the domain names none.
   */
  decide(
    command: Readonly<Command<C>>,
    state: Readonly<S>,
    now: number,
    leases?: Readonly<Record<string, Lease>>,
  ): readonly Fact[];
  /**
   * The lease keys a command's decision reads beside its state (P2-R1 M7): a decision that
   * depends on whether a lease is live now, which no projection records (a renewal is no event).
   * The engine reads each key's row in the transaction that decides the command, as a fence check
   * reads it (its holder, epoch and generation, and its current expiry at that transaction's
   * clock), and hands `decide` the ones that are live.
   */
  leasesRead?(command: Readonly<Command<C>>, state: Readonly<S>): readonly string[];
  /** Called only for newly emitted local events. Keys must be unique per intent. */
  intents?(event: EventEnvelope): {
    /**
     * `redeliverAfterMs`: how long a redelivery waits. A receiver that can only look for an
     * earlier call's result needs that call to have settled first (ADR-0018). The engine holds
     * the row on its own monotonic clock; a first delivery never waits.
     *
     * `effectKey`: the stable key of the effect the row delivers, when a domain asks for the
     * same effect again in a new row (a retry after a failure that may have landed). A delivery
     * is a redelivery when any row with that key was attempted before, so the new row waits out
     * the earlier row's attempt. Absent: the row is its own effect.
     */
    effects?: readonly {
      key: string;
      request: Json;
      redeliverAfterMs?: number;
      effectKey?: string;
    }[];
    timers?: readonly { key: string; due: number; event: Fact }[];
    /** Keys of pending timers that are no longer needed. They never fire. */
    cancelTimers?: readonly string[];
  };
  /**
   * Turns an effect's result into a command, decided in the transaction that records the
   * result. `result` is undefined when the receiver returned something JSON can't carry. With
   * this hook the engine writes no `effect.succeeded`/`effect.result_invalid` of its own: the
   * domain records the outcome in its own events (the catalog's `effect.*`).
   */
  completed?(effect: Readonly<Effect>, result: Json | undefined): Command<C> | undefined;
  /**
   * Whether `completed` records the outcomes of effects on this stream. Absent: it does on
   * every stream when `completed` is defined. `composeDomains` sets it, so a domain without
   * `completed` keeps the engine's own `effect.succeeded` beside one that has it.
   */
  ownsOutcomes?(stream: string): boolean;
  /** Called after a timer's event is appended. A returned command is decided in that transaction. */
  fired?(event: EventEnvelope): Command<C> | undefined;
  /** Explicit allowlists for worker-originated commands and replicated events. */
  workerCommand?(command: Readonly<Command<C>>): boolean;
  /**
   * Whether a worker's command may be admitted under the lease keyed `lease`, a key that isn't
   * the command's own stream: a fanout branch's lease (`run:<id>/b<n>`), whose work is recorded on
   * the run's stream (P2-R3d H3). The engine then checks that lease's row, receipt first, in the
   * transaction that decides the command, exactly as it checks a lease on the command's stream.
   * Absent or false: a command is fenced only by a lease on its own stream.
   */
  fencedBy?(command: Readonly<Command<C>>, lease: string): boolean;
  acceptsPeer?(event: EventEnvelope): boolean;
  /** Payload/version check for domain events, including inbound peer events. */
  accepts(event: EventEnvelope): boolean;
}

export interface Fence {
  stream: string;
  holder: string;
  epoch: number;
  generation: number;
}
export interface Lease extends Fence {
  expires: number;
}
export interface Effect {
  key: string;
  request: Json;
  cause: EventId;
  stream: string;
  correlationId?: string;
  /** Set by the row's intent: how long a redelivery waits. */
  redeliverAfterMs?: number;
  /** Set by the row's intent: the effect this row delivers, across the rows that deliver it. */
  effectKey?: string;
}
