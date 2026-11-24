import type { EventEnvelope } from "@agentrail/contracts";

export type Bucket = "clock" | "receipt" | "projection" | "lease";
export type Queue = "effect" | "timer";
export interface Pending {
  kind: Queue;
  key: string;
  due: number;
  body: string;
}

/** Every callback sees a single serializable cut of this factory's history. */
export interface StoreTransaction {
  get(bucket: Bucket, key: string): Promise<string | undefined>;
  put(bucket: Bucket, key: string, value: string): Promise<void>;
  event(id: string): Promise<EventEnvelope | undefined>;
  latest(node: string): Promise<EventEnvelope | undefined>;
  append(event: EventEnvelope): Promise<void>;
  historyPage(
    after: number | string,
    limit: number,
  ): Promise<{ position: number | string; event: EventEnvelope }[]>;
  projectionRows(): Promise<{ key: string; value: string }[]>;
  removeProjection(key: string): Promise<void>;
  history(): Promise<EventEnvelope[]>;
  enqueue(row: Pending): Promise<void>;
  next(kind: Queue, through: number): Promise<Pending | undefined>;
  deferEffect(key: string, due: number): Promise<void>;
  failTimer(key: string): Promise<void>;
  finish(kind: Queue, key: string): Promise<boolean>;
}

export interface EventStore {
  transaction<T>(work: (tx: StoreTransaction) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}
