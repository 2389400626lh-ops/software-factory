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
  };
};
export interface Domain<C extends Json, S extends Views> {
  projections: Projections<S>;
  decide(command: Readonly<Command<C>>, state: Readonly<S>, now: number): readonly Fact[];
  /** Called only for newly emitted local events. Keys must be unique per intent. */
  intents?(event: EventEnvelope): {
    /**
     * `redeliverAfterMs`: how long a redelivery of this row waits. A receiver that can only look
     * for an earlier call's result needs that call to have settled first (ADR-0018). The engine
     * holds the row on its own monotonic clock; the first delivery never waits.
     */
    effects?: readonly { key: string; request: Json; redeliverAfterMs?: number }[];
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
}
