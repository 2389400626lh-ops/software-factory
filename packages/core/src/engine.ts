import { isDeepStrictEqual } from "node:util";
import { type Actor, type EventEnvelope, type EventId, formatEventId } from "@agentrail/contracts";
import type { EventStore, StoreTransaction } from "@agentrail/store";
import { tick } from "./clock.ts";
import type { Command, Domain, Effect, Fact, Fence, Json, Views } from "./domain.ts";
import { validEnvelope } from "./envelope.ts";
import { deadline, leases, permits } from "./leases.ts";

const component: Actor = { kind: "system", component: "coordinator" };
// Reject lossy serialization (e.g. NaN, undefined) before live reducers see it.
function encode(value: unknown) {
  const text = JSON.stringify(value);
  if (text === undefined || !isDeepStrictEqual(value, JSON.parse(text)))
    throw new TypeError("Expected lossless JSON");
  return text;
}

export function engine<C extends Json, S extends Views>(
  store: EventStore,
  node: string,
  domain: Domain<C, S>,
  clock = Date.now,
) {
  formatEventId(node, 1);
  const names = Object.keys(domain.projections) as (keyof S & string)[];
  async function state(tx?: StoreTransaction): Promise<S> {
    const entries = await Promise.all(
      names.map(async (name) => {
        const raw = await tx?.get("projection", name);
        return [
          name,
          raw === undefined
            ? JSON.parse(encode(domain.projections[name].initial))
            : JSON.parse(raw),
        ];
      }),
    );
    return Object.fromEntries(entries);
  }
  function reduce(s: S, e: EventEnvelope) {
    for (const name of names) s[name] = domain.projections[name].reduce(s[name], e);
  }
  async function append(tx: StoreTransaction, e: EventEnvelope, local: boolean) {
    await tx.append(e);
    const s = await state(tx);
    reduce(s, e);
    for (const name of names) await tx.put("projection", name, encode(s[name]));
    const prior = await tx.get("clock", "hlc");
    if (!prior || e.hlc > prior) await tx.put("clock", "hlc", e.hlc);
    if (!local) return;
    const intents = domain.intents?.(e);
    const origin = {
      cause: e.id,
      stream: e.stream,
      ...(e.correlationId === undefined ? {} : { correlationId: e.correlationId }),
    };
    for (const { key, request } of intents?.effects ?? []) {
      await tx.enqueue({ kind: "effect", key, due: 0, body: encode({ ...origin, key, request }) });
    }
    for (const { key, event, due } of intents?.timers ?? []) {
      if (!Number.isSafeInteger(due) || due < 0) throw new RangeError("invalid timer deadline");
      await tx.enqueue({ kind: "timer", key, due, body: encode({ ...origin, event }) });
    }
  }
  function accepted(e: EventEnvelope) {
    if (e.type !== "effect.succeeded") return domain.accepts(e);
    const payload = e.payload;
    return (
      e.typeVersion === 1 &&
      !!e.causationId &&
      typeof payload === "object" &&
      payload !== null &&
      "key" in payload &&
      typeof payload.key === "string" &&
      "result" in payload
    );
  }
  async function emit(
    tx: StoreTransaction,
    fact: Fact,
    stream: string,
    actor: Actor,
    correlationId?: string,
    cause?: EventId,
  ) {
    const now = clock();
    const seq = ((await tx.latest(node))?.seq ?? 0) + 1;
    const event: EventEnvelope = {
      ...fact,
      stream,
      actor,
      seq,
      node,
      id: formatEventId(node, seq),
      hlc: tick(node, now, await tx.get("clock", "hlc")),
      occurredAt: new Date(now).toISOString(),
      ...(cause === undefined ? {} : { causationId: cause }),
      ...(correlationId === undefined ? {} : { correlationId }),
    };
    encode(event);
    if (!validEnvelope(event) || !accepted(event))
      throw new TypeError("Domain emitted invalid event");
    await append(tx, event, true);
    return event.id;
  }

  return {
    leases: leases(store, clock),
    handle(command: Command<C>, token?: Fence) {
      const cmd: Command<C> = JSON.parse(encode(command));
      const fence = token && { ...token };
      return store.transaction(async (tx) => {
        if (!(await permits(tx, cmd.stream, fence, clock())))
          return { ok: false, error: "stale-fence" } as const;
        const raw = await tx.get("receipt", cmd.key);
        if (raw !== undefined) {
          const receipt = JSON.parse(raw) as { command: unknown; ids: EventId[] };
          if (!isDeepStrictEqual(receipt.command, cmd))
            return { ok: false, error: "key-conflict" } as const;
          return { ok: true, ids: receipt.ids } as const;
        }
        const ids: EventId[] = [];
        for (const fact of domain.decide(cmd, await state(tx)))
          ids.push(await emit(tx, fact, cmd.stream, cmd.actor, cmd.correlationId));
        await tx.put("receipt", cmd.key, JSON.stringify({ command: cmd, ids }));
        return { ok: true, ids } as const;
      });
    },
    async ingest(input: unknown) {
      let value: unknown;
      try {
        value = JSON.parse(encode(input));
      } catch {
        return { ok: false, error: "invalid-event" } as const;
      }
      if (!validEnvelope(value)) return { ok: false, error: "invalid-event" } as const;
      return store.transaction(async (tx) => {
        const existing = await tx.event(value.id);
        if (existing)
          return isDeepStrictEqual(existing, value)
            ? ({ ok: true, inserted: false } as const)
            : ({ ok: false, error: "id-conflict" } as const);
        if (value.node === node || !accepted(value))
          return { ok: false, error: "invalid-event" } as const;
        const last = await tx.latest(value.node);
        if (value.seq !== (last?.seq ?? 0) + 1)
          return { ok: false, error: "sequence-gap" } as const;
        if (last && value.hlc <= last.hlc) return { ok: false, error: "clock-regression" } as const;
        await append(tx, value, false);
        return { ok: true, inserted: true } as const;
      });
    },
    history: () => store.transaction((tx) => tx.history()),
    projections: () => store.transaction((tx) => state(tx)),
    replay() {
      return store.transaction(async (tx) => {
        const rebuilt = await state();
        for (const event of await tx.history()) reduce(rebuilt, event);
        return { rebuilt, matches: isDeepStrictEqual(rebuilt, await state(tx)) };
      });
    },
    fireTimer() {
      return store.transaction(async (tx) => {
        const row = await tx.next("timer", clock());
        if (!row) return false;
        const { event, cause, stream, correlationId } = JSON.parse(row.body);
        await emit(tx, event, stream, component, correlationId, cause);
        await tx.finish("timer", row.key);
        return true;
      });
    },
    async dispatch(deliver: (effect: Effect) => Promise<Json>, visibilityMs = 30000) {
      const job = await store.transaction(async (tx) => {
        const now = clock();
        const row = await tx.next("effect", now);
        if (!row) return;
        await tx.deferEffect(row.key, deadline(now, visibilityMs));
        return JSON.parse(row.body) as Effect;
      });
      if (!job) return { status: "idle" } as const;
      let result: Json;
      try {
        result = await deliver(structuredClone(job));
      } catch {
        return { status: "retry", key: job.key } as const;
      }
      return store.transaction(async (tx) => {
        if (!(await tx.finish("effect", job.key))) return { status: "already-recorded" } as const;
        await emit(
          tx,
          { type: "effect.succeeded", typeVersion: 1, payload: { key: job.key, result } },
          job.stream,
          component,
          job.correlationId,
          job.cause,
        );
        return { status: "recorded", key: job.key } as const;
      });
    },
  };
}
