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
     * `effect` names the logical effect a row delivers, when several rows can deliver the same
     * one (a retry requested again, a reconciliation). Delivery attempts are counted per logical
     * effect. Absent: the row's key.
     */
    effects?: readonly { key: string; request: Json; effect?: string }[];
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
  /** The logical effect this row delivers, when its intent named one. Absent: `key`. */
  effect?: string;
}

/** One delivery of a logical effect, as the engine recorded it before calling the receiver. */
export interface DeliveryAttempt {
  /** From 1, counted per logical effect across every row that delivers it. */
  attempt: number;
  /** The outbox row this attempt delivered. */
  key: string;
  /** This node's clock when the attempt was claimed. */
  startedAt: number;
  /** The engine instance that made it. Another instance's unfinished attempt was interrupted. */
  by: string;
  /** This node's clock when the delivery ended. Absent: unknown (still running, or it crashed). */
  endedAt?: number;
  /**
   * How it ended. `recorded` and `invalid-result`: the receiver answered and the result was
   * committed. `threw`: the receiver's call failed here, so it has ended on this side.
   * `superseded`: another attempt recorded the result first.
   */
  outcome?: "recorded" | "invalid-result" | "threw" | "superseded";
}

/**
 * An attempt as another delivery sees it. `interrupted`: it has no recorded end and another
 * engine instance made it. After a restart that is a process that has stopped, but its call may
 * still be committing at the receiver (ADR-0018).
 */
export type Attempted = DeliveryAttempt & { interrupted: boolean };

/** What `dispatch` tells the receiver about the delivery it is asked to make. */
export interface Delivery {
  /** The logical effect: the intent's `effect`, or the row's key. */
  effect: string;
  attempt: number;
  startedAt: number;
  /** The attempt before this one. */
  previous?: Attempted;
}
