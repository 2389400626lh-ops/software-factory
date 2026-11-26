import { isDeepStrictEqual } from "node:util";
import type { EventEnvelope } from "@agentrail/contracts";
import type { EventStore, StoreTransaction } from "@agentrail/store";
import type { Json, Projections, Views } from "./domain.ts";
import { encode } from "./json.ts";

/**
 * `converts`: whether the engine may rewrite the store's rows in this transaction. Asked only
 * while a version 1 store's rows wait to be converted to this version's layout (one row per
 * projection and stream). Converting is a write, in the layout this engine's domain gives the
 * rows, so only the engine that writes the store does it: a replica's engine, or any other that
 * may not write, leaves the rows and their marker as they are, and reads those projections as
 * if nothing had been applied to them.
 */
export function projectionStore<S extends Views>(
  store: EventStore,
  definitions: Projections<S>,
  converts: (tx: StoreTransaction) => Promise<boolean> = async () => true,
) {
  const names = Object.keys(definitions) as (keyof S & string)[];
  const rowKey = (name: keyof S & string, stream: string) =>
    JSON.stringify(definitions[name].perStream ? [name, stream] : [name]);
  const initial = (name: keyof S & string): S[typeof name] =>
    structuredClone(definitions[name].initial);

  function transaction<T>(work: (tx: StoreTransaction) => Promise<T>) {
    return store.transaction(async (tx) => {
      if ((await tx.get("clock", "legacy-projections")) === "pending" && (await converts(tx))) {
        const rows = await tx.projectionRows();
        for (const { key } of rows) await tx.removeProjection(key);
        for (const { key, value } of rows) {
          if (definitions[key]?.perStream) {
            for (const [stream, row] of Object.entries(JSON.parse(value)))
              await tx.put("projection", rowKey(key, stream), encode(row));
          } else await tx.put("projection", JSON.stringify([key]), value);
        }
        await tx.put("clock", "legacy-projections", "done");
      }
      return work(tx);
    });
  }
  async function readRow<K extends keyof S & string>(
    tx: StoreTransaction,
    name: K,
    stream: string,
  ): Promise<S[K]> {
    const raw = await tx.get("projection", rowKey(name, stream));
    return raw === undefined ? structuredClone(definitions[name].initial) : JSON.parse(raw);
  }
  async function state(tx: StoreTransaction, stream: string): Promise<S> {
    return Object.fromEntries(
      await Promise.all(names.map(async (name) => [name, await readRow(tx, name, stream)])),
    );
  }
  function affected(e: EventEnvelope) {
    return names.filter((name) => definitions[name].appliesTo?.(e) !== false);
  }
  async function apply(tx: StoreTransaction, e: EventEnvelope) {
    for (const name of affected(e)) {
      const prev = await readRow(tx, name, e.stream);
      const next = definitions[name].reduce(prev, e);
      if (next !== prev) await tx.put("projection", rowKey(name, e.stream), encode(next));
    }
  }
  async function replay(tx: StoreTransaction) {
    // Global defaults may be materialized in v1 or absent in a sparse v2 store.
    const defaults = names
      .filter((name) => !definitions[name].perStream)
      .map((name) => [rowKey(name, ""), initial(name)] as const);
    const rows = new Map<string, Json>(defaults);
    let after: string | number = 0;
    while (true) {
      const page = await tx.historyPage(after, 256);
      for (const { position, event } of page) {
        after = position;
        for (const name of affected(event)) {
          const key = rowKey(name, event.stream);
          const prev = rows.has(key) ? (rows.get(key) as S[typeof name]) : initial(name);
          const next = definitions[name].reduce(prev, event);
          if (next !== prev) rows.set(key, JSON.parse(encode(next)));
        }
      }
      if (page.length < 256) break;
    }
    const live = new Map<string, Json>(defaults);
    for (const { key, value } of await tx.projectionRows()) live.set(key, JSON.parse(value));
    const matches = isDeepStrictEqual(rows, live);
    const rebuilt: Record<string, Json> = Object.create(null);
    for (const name of names)
      rebuilt[name] = definitions[name].perStream ? Object.create(null) : initial(name);
    for (const [key, value] of rows) {
      const [name, stream] = JSON.parse(key);
      if (stream === undefined) rebuilt[name] = value;
      else (rebuilt[name] as Record<string, Json>)[stream] = value;
    }
    return { rebuilt, matches };
  }
  return { transaction, state, apply, replay };
}
