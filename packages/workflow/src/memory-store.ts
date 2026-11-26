/**
 * An in-memory `EventStore` with the same semantics as packages/store's SQLite and Postgres
 * stores: serialized transactions that commit or roll back as a whole, append order as the
 * history position, unique `(node, seq)` and event ids, and the effect/timer queue's ordering.
 * `simulate` runs on it, and so can tests that don't need a file. Nothing is persisted.
 */
import type { EventEnvelope } from "@agentrail/contracts";
import type { EventStore, Pending, StoreTransaction } from "@agentrail/store";

type Row = Pending & { done: number; ordinal: number };

export function memoryStore(): EventStore {
  let state = new Map<string, string>();
  const events: EventEnvelope[] = [];
  const ids = new Map<string, number>();
  let queue = new Map<string, Row>();
  let chain: Promise<unknown> = Promise.resolve();
  let closed = false;

  const sk = (bucket: string, key: string) => `${bucket}\u0000${key}`;
  const qk = (kind: string, key: string) => `${kind}\u0000${key}`;

  /** Undone rows of a kind due by `through`, in queue order (timers by due first). */
  const dueRows = (kind: string, through: number) =>
    [...queue.values()]
      .filter((r) => r.kind === kind && r.done === 0 && r.due <= through)
      .sort(
        (a, b) =>
          (kind === "timer" ? a.due - b.due : 0) ||
          a.ordinal - b.ordinal ||
          (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
      );
  const nextOrdinal = () => Math.max(0, ...[...queue.values()].map((r) => r.ordinal)) + 1;

  const tx: StoreTransaction = {
    async get(bucket, key) {
      return state.get(sk(bucket, key));
    },
    async put(bucket, key, value) {
      state.set(sk(bucket, key), value);
    },
    async event(id) {
      const at = ids.get(id);
      return at === undefined ? undefined : structuredClone(events[at]);
    },
    async latest(node) {
      let best: EventEnvelope | undefined;
      for (const e of events) if (e.node === node && (!best || e.seq > best.seq)) best = e;
      return best && structuredClone(best);
    },
    async append(event) {
      if (ids.has(event.id) || events.some((e) => e.node === event.node && e.seq === event.seq))
        throw new Error(`UNIQUE constraint failed: event ${event.id}`);
      ids.set(event.id, events.length);
      events.push(structuredClone(event));
    },
    async historyPage(after, limit) {
      const from = Number(after);
      return events
        .slice(from, from + limit)
        .map((event, i) => ({ position: from + i + 1, event: structuredClone(event) }));
    },
    async projectionRows() {
      const out: { key: string; value: string }[] = [];
      for (const [k, value] of state) {
        const [bucket, key] = k.split("\u0000") as [string, string];
        if (bucket === "projection") out.push({ key, value });
      }
      return out;
    },
    async removeProjection(key) {
      state.delete(sk("projection", key));
    },
    async history() {
      return events.map((e) => structuredClone(e));
    },
    async enqueue(row) {
      const k = qk(row.kind, row.key);
      if (queue.has(k))
        throw new Error(`UNIQUE constraint failed: sf_queue.kind, sf_queue.key (${row.key})`);
      queue.set(k, { ...row, done: 0, ordinal: nextOrdinal() });
    },
    async next(kind, through, except = []) {
      // `except`: rows core holds in memory (an ambiguity hold, P2-F16), passed over, not moved.
      const skip = new Set(except);
      const row = dueRows(kind, through).find((r) => !skip.has(r.key));
      return row && { kind: row.kind, key: row.key, due: row.due, body: row.body };
    },
    // Due rows in queue order, a page at a time (P2-F20): core skips held rows in memory.
    async due(kind, through, limit, offset) {
      return dueRows(kind, through)
        .slice(offset, offset + limit)
        .map((r) => ({ kind: r.kind, key: r.key, due: r.due, body: r.body }));
    },
    async deferEffect(key, due) {
      const row = queue.get(qk("effect", key));
      if (row) queue.set(qk("effect", key), { ...row, due, ordinal: nextOrdinal() });
    },
    async failTimer(key) {
      const row = queue.get(qk("timer", key));
      if (row) queue.set(qk("timer", key), { ...row, done: 2 });
    },
    async finish(kind, key) {
      const row = queue.get(qk(kind, key));
      if (row?.done !== 0) return false;
      queue.set(qk(kind, key), { ...row, done: 1 });
      return true;
    },
  };

  return {
    transaction<T>(work: (tx: StoreTransaction) => Promise<T>): Promise<T> {
      const run = async () => {
        if (closed) throw new Error("store is closed");
        const savedState = new Map(state);
        const savedQueue = new Map(queue);
        const savedLength = events.length;
        try {
          return await work(tx);
        } catch (error) {
          state = savedState;
          queue = savedQueue;
          for (const e of events.splice(savedLength)) ids.delete(e.id);
          throw error;
        }
      };
      const next = chain.then(run, run);
      chain = next.catch(() => undefined);
      return next;
    },
    async close() {
      await chain;
      closed = true;
    },
  };
}
