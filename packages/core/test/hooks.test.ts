// The hooks a workflow domain needs (P1-18): decision-time stamps, a fact's own causation,
// effect outcomes decided as commands, reactions to timers, cancelled timers and lease release.
import type { EventEnvelope } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { type Command, type Domain, engine, type Json } from "../src/index.ts";
import { backends, withStores } from "./stores.ts";

type Body =
  | { op: "start"; n: number }
  | { op: "done"; key: string; result: Json | null }
  | { op: "ring"; timer: string }
  | { op: "stop" };
type Views = { log: string[]; last: string | null };
const user = { kind: "user", id: "test-user" } as const;
const system = { kind: "system", component: "test" } as const;

function cmd(key: string, body: Body): Command<Body> {
  return { key, stream: "s", actor: user, body };
}

const hooks: Domain<Body, Views> = {
  projections: {
    log: { initial: [], reduce: (log, e) => [...log, `${e.type}@${e.occurredAt}`] },
    last: { initial: null, reduce: (_, e) => e.id },
  },
  decide(c, state, now) {
    const b = c.body;
    const cause = state.last === null ? {} : { causationId: state.last as `${string}:${number}` };
    if (b.op === "start")
      return [
        { type: "t.started", typeVersion: 1, payload: { n: b.n, now }, ...cause },
        { type: "t.second", typeVersion: 1, payload: null },
      ];
    if (b.op === "done") return [{ type: "t.result", typeVersion: 1, payload: b.result }];
    if (b.op === "ring") return [{ type: "t.rang", typeVersion: 1, payload: b.timer }];
    return [{ type: "t.stopped", typeVersion: 1, payload: null }];
  },
  intents(e) {
    if (e.type === "t.started")
      return {
        effects: [{ key: `fx-${e.id}`, request: null }],
        timers: [
          {
            key: `alarm-${e.id}`,
            due: 500,
            event: { type: "t.alarm", typeVersion: 1, payload: "alarm" },
          },
          {
            key: `later-${e.id}`,
            due: 900,
            event: { type: "t.alarm", typeVersion: 1, payload: "later" },
          },
        ],
      };
    if (e.type === "t.stopped") return { cancelTimers: ["later-a:1"] };
    return {};
  },
  completed: (effect, result) => ({
    key: `done:${effect.key}`,
    stream: effect.stream,
    actor: system,
    body: { op: "done", key: effect.key, result: result ?? null },
  }),
  fired: (e) =>
    e.type === "t.alarm"
      ? {
          key: `ring:${e.id}`,
          stream: e.stream,
          actor: system,
          body: { op: "ring", timer: String(e.payload) },
        }
      : undefined,
  accepts: (e: EventEnvelope) => e.typeVersion === 1 && e.type.startsWith("t."),
};

for (const backend of backends)
  describe(`domain hooks on ${backend}`, () => {
    it("stamps a decision's events with the decision's time and the fact's own causation", () =>
      withStores(backend, async (open) => {
        const db = await open();
        try {
          let now = 100;
          // Every read advances the clock: a second reading would differ.
          const app = engine(db, "a", hooks, () => now++);
          await app.handle(cmd("one", { op: "start", n: 1 }));
          await app.handle(cmd("two", { op: "start", n: 2 }));
          const events = await app.history();
          const [first, second, third] = events;
          expect(first?.occurredAt).toBe(second?.occurredAt);
          expect(first?.payload).toEqual({ n: 1, now: Date.parse(first?.occurredAt ?? "") });
          expect(first?.causationId).toBeUndefined();
          expect(third?.causationId).toBe("a:2");
          expect(second?.causationId).toBeUndefined();
        } finally {
          await db.close();
        }
      }));

    it("decides effect outcomes as commands instead of writing effect.succeeded", () =>
      withStores(backend, async (open) => {
        const db = await open();
        try {
          const app = engine(db, "a", hooks, () => 100);
          await app.handle(cmd("one", { op: "start", n: 1 }));
          expect(await app.dispatch(async () => ({ merged: true }))).toEqual({
            status: "recorded",
            key: "fx-a:1",
          });
          await app.handle(cmd("two", { op: "start", n: 2 }));
          expect((await app.dispatch(async () => Number.NaN)).status).toBe("invalid-result");
          const types = (await app.history()).map((e) => [e.type, e.payload, e.causationId]);
          expect(types).toContainEqual(["t.result", { merged: true }, "a:1"]);
          expect(types).toContainEqual(["t.result", null, "a:4"]);
          expect(types.some(([t]) => String(t).startsWith("effect."))).toBe(false);
          expect((await app.replay()).matches).toBe(true);
        } finally {
          await db.close();
        }
      }));

    it("reacts to a timer in its transaction and never fires a cancelled one", () =>
      withStores(backend, async (open) => {
        const db = await open();
        try {
          let now = 100;
          const app = engine(db, "a", hooks, () => now);
          await app.handle(cmd("one", { op: "start", n: 1 }));
          await app.handle(cmd("stop", { op: "stop" }));
          now = 1000;
          expect(await app.fireTimer()).toBe(true);
          expect(await app.fireTimer()).toBe(false);
          const events = await app.history();
          const rang = events.find((e) => e.type === "t.rang");
          const alarm = events.find((e) => e.type === "t.alarm");
          expect(rang?.payload).toBe("alarm");
          expect(rang?.causationId).toBe(alarm?.id);
          expect(rang?.occurredAt).toBe(alarm?.occurredAt);
          expect(events.filter((e) => e.type === "t.alarm")).toHaveLength(1);
        } finally {
          await db.close();
        }
      }));

    it("releases a lease so the stream can be claimed again at once", () =>
      withStores(backend, async (open) => {
        const db = await open();
        try {
          const app = engine(db, "a", hooks, () => 100);
          const first = await app.leases.claim("s", "w1", 60_000);
          if (!first.ok) throw Error("claim failed");
          expect((await app.leases.claim("s", "w2", 60_000)).ok).toBe(false);
          expect(await app.leases.release(first.lease)).toEqual({ ok: true });
          expect(await app.leases.release(first.lease)).toEqual({
            ok: false,
            error: "stale-fence",
          });
          const second = await app.leases.claim("s", "w2", 60_000);
          expect(second.ok && second.lease.epoch).toBe(first.lease.epoch + 1);
          expect((await app.leases.renew(first.lease, 10)).ok).toBe(false);
        } finally {
          await db.close();
        }
      }));
  });
