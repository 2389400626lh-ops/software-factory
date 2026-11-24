import type { Actor, EventEnvelope, EventId } from "@agentrail/contracts";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export interface Fact {
  type: string;
  typeVersion: number;
  payload: Json;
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
    effects?: readonly { key: string; request: Json }[];
    timers?: readonly { key: string; due: number; event: Fact }[];
  };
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
}
