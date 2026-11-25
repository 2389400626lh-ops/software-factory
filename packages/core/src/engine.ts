import { isDeepStrictEqual } from "node:util";
import { type Actor, type EventEnvelope, type EventId, formatEventId } from "@agentrail/contracts";
import type { EventStore, StoreTransaction } from "@agentrail/store";
import { tick } from "./clock.ts";
import type { Command, Domain, Effect, Fact, Fence, Json, Views } from "./domain.ts";
import { validEnvelope } from "./envelope.ts";
import { encode } from "./json.ts";
import { deadline, leases, permits } from "./leases.ts";
import { projectionStore } from "./projections.ts";

const component: Actor = { kind: "system", component: "coordinator" };
export function engine<C extends Json, S extends Views>(
  store: EventStore,
  node: string,
  domain: Domain<C, S>,
  clock = Date.now,
  { coordinatorNode = node, maxPeerSkewMs = 300_000 } = {},
) {
  formatEventId(node, 1);
  if (!Number.isSafeInteger(maxPeerSkewMs) || maxPeerSkewMs < 0)
    throw new RangeError("invalid maximum peer skew");
  const projections = projectionStore(store, domain.projections);
  const { transaction, state } = projections;
  async function append(tx: StoreTransaction, e: EventEnvelope, local: boolean) {
    await tx.append(e);
    await projections.apply(tx, e);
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
      const preview = await makeEvent(tx, event, e.stream, component, e.correlationId, e.id);
      if (!validEnvelope(preview) || !accepted(preview)) throw new TypeError("Invalid timer event");
      await tx.enqueue({ kind: "timer", key, due, body: encode({ ...origin, event }) });
    }
    for (const key of intents?.cancelTimers ?? []) await tx.finish("timer", key);
  }
  function accepted(e: EventEnvelope) {
    // A domain that records effect outcomes itself owns every event type, these included.
    if (domain.completed || (e.type !== "effect.succeeded" && e.type !== "effect.result_invalid"))
      return domain.accepts(e);
    const payload = e.payload;
    return (
      e.typeVersion === 1 &&
      !!e.causationId &&
      typeof payload === "object" &&
      payload !== null &&
      "key" in payload &&
      typeof payload.key === "string" &&
      (e.type === "effect.result_invalid" || "result" in payload)
    );
  }
  async function makeEvent(
    tx: StoreTransaction,
    fact: Fact,
    stream: string,
    actor: Actor,
    correlationId?: string,
    cause?: EventId,
    // A decision's events carry the time the decision was made, not a later reading.
    now = clock(),
  ) {
    const seq = ((await tx.latest(node))?.seq ?? 0) + 1;
    const { causationId: own, ...body } = fact;
    const causationId = own ?? cause;
    const event: EventEnvelope = {
      ...body,
      stream,
      actor,
      seq,
      node,
      id: formatEventId(node, seq),
      hlc: tick(node, now, await tx.get("clock", "hlc")),
      occurredAt: new Date(now).toISOString(),
      ...(causationId === undefined ? {} : { causationId }),
      ...(correlationId === undefined ? {} : { correlationId }),
    };
    return JSON.parse(encode(event)) as EventEnvelope;
  }
  async function emit(tx: StoreTransaction, event: EventEnvelope) {
    if (!validEnvelope(event) || !accepted(event))
      throw new TypeError("Domain emitted invalid event");
    await append(tx, event, true);
    return event.id;
  }

  function handle(command: Command<C>, worker: boolean, token?: Fence) {
    const cmd: Command<C> = JSON.parse(encode(command));
    const fence = token && { ...token };
    return transaction(async (tx) => {
      const now = clock();
      if (worker && (!fence || !(await permits(tx, cmd.stream, fence, now))))
        return { ok: false, error: "stale-fence" } as const;
      if (worker && !domain.workerCommand?.(cmd))
        return { ok: false, error: "worker-command-denied" } as const;
      const raw = await tx.get("receipt", cmd.key);
      if (raw !== undefined) {
        const receipt = JSON.parse(raw) as { command: unknown; ids: EventId[] };
        if (!isDeepStrictEqual(receipt.command, cmd))
          return { ok: false, error: "key-conflict" } as const;
        return { ok: true, ids: receipt.ids } as const;
      }
      const ids = await decideAndAppend(tx, cmd, now);
      await tx.put("receipt", cmd.key, JSON.stringify({ command: cmd, ids }));
      return { ok: true, ids } as const;
    });
  }
  /** Decides a command against the stream's current rows and appends its events at `now`. */
  async function decideAndAppend(
    tx: StoreTransaction,
    cmd: Command<C>,
    now: number,
    cause?: EventId,
  ) {
    const ids: EventId[] = [];
    for (const fact of domain.decide(cmd, await state(tx, cmd.stream), now))
      ids.push(
        await emit(
          tx,
          await makeEvent(tx, fact, cmd.stream, cmd.actor, cmd.correlationId, cause, now),
        ),
      );
    return ids;
  }
  return {
    leases: leases(store, clock),
    handle: (command: Command<C>, fence?: Fence) => handle(command, fence !== undefined, fence),
    handleWorker: (command: Command<C>, fence: Fence) => handle(command, true, fence),
    async ingest(input: unknown, sender: string) {
      let value: unknown;
      try {
        value = JSON.parse(encode(input));
      } catch {
        return { ok: false, error: "invalid-event" } as const;
      }
      if (!validEnvelope(value)) return { ok: false, error: "invalid-event" } as const;
      if (sender !== value.node) return { ok: false, error: "invalid-event" } as const;
      return transaction(async (tx) => {
        const existing = await tx.event(value.id);
        if (existing)
          return isDeepStrictEqual(existing, value)
            ? ({ ok: true, inserted: false } as const)
            : ({ ok: false, error: "id-conflict" } as const);
        if (
          value.node === node ||
          !accepted(value) ||
          (sender !== coordinatorNode &&
            (value.actor.kind === "user" || !domain.acceptsPeer?.(value))) ||
          Number(value.hlc.slice(0, 16)) > clock() + maxPeerSkewMs ||
          value.hlc.startsWith("8640000000000000-")
        )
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
    projections: (stream: string) => transaction((tx) => state(tx, stream)),
    replay: () => transaction(projections.replay),
    fireTimer() {
      return transaction(async (tx) => {
        const now = clock();
        const row = await tx.next("timer", now);
        if (!row) return false;
        const { event, cause, stream, correlationId } = JSON.parse(row.body);
        const fact = await makeEvent(tx, event, stream, component, correlationId, cause, now);
        if (!validEnvelope(fact) || !accepted(fact)) {
          await tx.failTimer(row.key);
          return true;
        }
        await append(tx, fact, true);
        await tx.finish("timer", row.key);
        const reaction = domain.fired?.(fact);
        if (reaction) await decideAndAppend(tx, JSON.parse(encode(reaction)), now, fact.id);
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
      if (domain.completed) {
        let valid: Json | undefined;
        try {
          valid = JSON.parse(encode(result));
        } catch {
          valid = undefined;
        }
        const reaction = domain.completed(structuredClone(job), valid);
        return transaction(async (tx) => {
          if (!(await tx.finish("effect", job.key))) return { status: "already-recorded" } as const;
          if (reaction) await decideAndAppend(tx, JSON.parse(encode(reaction)), clock(), job.cause);
          return {
            status: valid === undefined ? "invalid-result" : "recorded",
            key: job.key,
          } as const;
        });
      }
      let completion: Fact;
      try {
        completion = {
          type: "effect.succeeded",
          typeVersion: 1,
          payload: { key: job.key, result: JSON.parse(encode(result)) },
        };
      } catch {
        completion = { type: "effect.result_invalid", typeVersion: 1, payload: { key: job.key } };
      }
      return transaction(async (tx) => {
        if (!(await tx.finish("effect", job.key))) return { status: "already-recorded" } as const;
        await emit(
          tx,
          await makeEvent(tx, completion, job.stream, component, job.correlationId, job.cause),
        );
        return {
          status: completion.type === "effect.succeeded" ? "recorded" : "invalid-result",
          key: job.key,
        } as const;
      });
    },
  };
}
