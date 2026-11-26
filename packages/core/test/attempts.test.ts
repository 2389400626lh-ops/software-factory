// Delivery attempts (ADR-0018, "Effects"): one is recorded in the log before every call to a
// receiver, and a redelivery that must let an earlier call settle waits on this process's own
// monotonic clock.
import { describe, expect, it } from "vitest";
import type { Delivered, EffectAttempt } from "../src/index.ts";
import { add, coordinator, log, type Note, replica, sync, withPair } from "./notes.ts";
import { backends, withStores } from "./stores.ts";

const TIMEOUT = 30_000;
const AMBIGUITY = 120_000;
const waiting = (key: string, text: string) => ({
  ...add(key, text),
  body: { op: "add", text, wait: AMBIGUITY } as Note,
});

for (const backend of backends)
  describe(`delivery attempts on ${backend}`, () => {
    it(
      "records attempt n before deliver runs, passes it with the previous one, and carries it in the log",
      () =>
        withPair(backend, async (storeA, storeB) => {
          let now = 100;
          const app = coordinator(storeA, () => now);
          const copy = await replica(storeB, () => now);
          await app.handle(add("k1", "hello"));
          const key = "post-writer:1";
          const first: EffectAttempt = { n: 1, incarnation: app.incarnation, at: 100 };
          const seen: Delivered[] = [];
          const failed = await app.dispatch(async (effect) => {
            seen.push(effect);
            // The attempt is durable, and in the log, before the receiver is called.
            expect(await app.attempts(key)).toEqual([first]);
            expect((await log(app)).at(-1)?.queue).toEqual([
              { op: "attempt", kind: "effect", key, attempt: first, due: 150 },
            ]);
            throw new Error("offline");
          }, 50);
          expect(failed).toEqual({ status: "retry", key });
          // Not before its visibility timeout.
          now = 149;
          expect(await app.dispatch(async () => null, 50)).toEqual({ status: "idle" });
          now = 150;
          const second: EffectAttempt = { n: 2, incarnation: app.incarnation, at: 150 };
          expect(
            await app.dispatch(async (effect) => {
              seen.push(effect);
              return { posted: true };
            }, 50),
          ).toEqual({ status: "recorded", key });
          expect(seen.map(({ attempt, previous }) => ({ attempt, previous }))).toEqual([
            { attempt: first, previous: undefined },
            { attempt: second, previous: first },
          ]);
          expect(seen[0]).toMatchObject({ key, request: "hello", stream: "board" });
          expect(await app.attempts(key)).toEqual([first, second]);
          expect(await app.attempts("never-taken")).toEqual([]);

          // A replica holds the same attempts, and its row was due when the coordinator's was.
          await sync(app, copy);
          expect(await copy.attempts(key)).toEqual([first, second]);
          expect(copy.incarnation).not.toBe(app.incarnation);
        }),
      TIMEOUT,
    );

    it(
      "holds a redelivery that must wait on the monotonic clock: from its own previous attempt, or from this process's start after a restart, whatever the wall clock says",
      () =>
        withStores(backend, async (open) => {
          const store = await open();
          try {
            let now = 1_000_000;
            let mono = 5_000;
            const before = coordinator(store, () => now, { monotonic: () => mono });
            await before.handle(waiting("k1", "comment"));
            await before.handle(add("k2", "notify"));
            const lookup = "post-writer:1";
            const taken: string[] = [];
            const fail = async (effect: Delivered) => {
              taken.push(`${effect.key}#${effect.attempt.n}`);
              if (effect.key === lookup) throw new Error("timed out");
              return null;
            };
            // A first delivery never waits.
            expect(await before.dispatch(fail, 10)).toEqual({ status: "retry", key: lookup });

            // Days pass on the wall clock and five seconds on the monotonic one. The lookup's
            // redelivery is held, and the row behind it is taken instead: nothing sleeps on it.
            now += 3 * 86_400_000;
            mono += 5_000;
            expect(await before.dispatch(fail, 10)).toEqual({
              status: "recorded",
              key: "post-writer:2",
            });
            expect(await before.dispatch(fail, 10)).toEqual({ status: "idle" });
            expect((await before.attempts(lookup)).length).toBe(1);
            // The whole wait since its own attempt, to the millisecond.
            now += AMBIGUITY;
            mono += AMBIGUITY - 5_001;
            expect(await before.dispatch(fail, 10)).toEqual({ status: "idle" });
            now += AMBIGUITY;
            mono += 1;
            expect(await before.dispatch(fail, 10)).toEqual({ status: "retry", key: lookup });
            expect(taken).toEqual([`${lookup}#1`, "post-writer:2#1", `${lookup}#2`]);

            // A restart: a new incarnation, whose monotonic clock starts over. The previous
            // attempt's wall time is a day old, and that counts for nothing: the wait runs from
            // this process's start.
            now += 86_400_000;
            let restarted = 40;
            const after = coordinator(store, () => now, { monotonic: () => restarted });
            const later: Delivered[] = [];
            const deliver = async (effect: Delivered) => {
              later.push(effect);
              return { found: true };
            };
            expect(await after.dispatch(deliver, 10)).toEqual({ status: "idle" });
            now += AMBIGUITY;
            restarted = 40 + AMBIGUITY - 1;
            expect(await after.dispatch(deliver, 10)).toEqual({ status: "idle" });
            now += AMBIGUITY;
            restarted = 40 + AMBIGUITY;
            expect(await after.dispatch(deliver, 10)).toEqual({ status: "recorded", key: lookup });
            expect(later.at(-1)).toMatchObject({
              key: lookup,
              redeliverAfterMs: AMBIGUITY,
              attempt: { n: 3, incarnation: after.incarnation },
              previous: { n: 2, incarnation: before.incarnation },
            });
            expect(after.incarnation).not.toBe(before.incarnation);
            // Holding a row records no attempt.
            expect((await after.attempts(lookup)).map((a) => a.n)).toEqual([1, 2, 3]);
          } finally {
            await store.close();
          }
        }),
      TIMEOUT,
    );
  });
