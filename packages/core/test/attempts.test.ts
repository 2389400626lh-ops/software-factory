// Delivery attempts (ADR-0018, "Effects"): one is recorded in the log before every call to a
// receiver, and a redelivery that must let an earlier call settle waits on this process's own
// monotonic clock.
import type { EventStore } from "@agentrail/store";
import { describe, expect, it } from "vitest";
import type { Delivered, EffectAttempt } from "../src/index.ts";
import { add, coordinator, log, type Note, replica, sync, withPair } from "./notes.ts";
import { backends, withStores } from "./stores.ts";

const TIMEOUT = 30_000;
const AMBIGUITY = 120_000;
const waiting = (key: string, text: string, effect?: string) => ({
  ...add(key, text),
  body: { op: "add", text, wait: AMBIGUITY, ...(effect ? { effect } : {}) } as Note,
});
/** Every pending queue row as the store holds it, `due` included. */
const rows = (store: EventStore) => store.transaction(async (tx) => (await tx.pending?.()) ?? []);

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

    it(
      "holds a new row of an effect from an earlier row's attempt: a transport error before the write is visible gets one post",
      () =>
        withStores(backend, async (open) => {
          const store = await open();
          try {
            let now = 1_000_000;
            let mono = 0;
            const app = coordinator(store, () => now, { monotonic: () => mono });
            const pass = (ms: number) => {
              now += ms;
              mono += ms;
            };
            // A provider that takes a post and answers with a transport error. The post shows
            // up 45 s later. The receiver looks for it before posting, as a lookup effector does.
            const posts: { text: string; visibleAt: number }[] = [];
            const calls: Delivered[] = [];
            const post = async (effect: Delivered) => {
              calls.push(effect);
              const text = String(effect.request);
              if (posts.some((p) => p.text === text && p.visibleAt <= mono)) return { found: true };
              posts.push({ text, visibleAt: mono + 45_000 });
              return { failed: "timeout" };
            };
            await app.handle(waiting("k1", "comment", "comment-1"));
            // The receiver returned, so the row is settled: the failure is the domain's to act on.
            expect(await app.dispatch(post, 10)).toEqual({
              status: "recorded",
              key: "post-writer:1",
            });
            // The domain asks for the same effect again 30 s later: a new row, never attempted.
            pass(30_000);
            await app.handle(waiting("k2", "comment", "comment-1"));
            expect(await app.dispatch(post, 10)).toEqual({ status: "idle" });
            pass(89_999);
            expect(await app.dispatch(post, 10)).toEqual({ status: "idle" });
            expect(await app.attempts("post-writer:3")).toEqual([]);
            expect(posts).toHaveLength(1);
            // Two minutes after the first row's attempt, to the millisecond, the new row looks:
            // the post is visible by now, and it is given the attempt it waited out.
            pass(1);
            expect(await app.dispatch(post, 10)).toEqual({
              status: "recorded",
              key: "post-writer:3",
            });
            expect(posts).toHaveLength(1);
            expect(calls.at(-1)).toMatchObject({
              key: "post-writer:3",
              effectKey: "comment-1",
              attempt: { n: 1 },
              previous: { n: 1, incarnation: app.incarnation, at: 1_000_000 },
            });

            // A third row, and a restart before it is taken: the earlier rows' attempts were
            // another process's, so it waits from this process's start.
            pass(1_000);
            await app.handle(waiting("k3", "comment", "comment-1"));
            let restarted = 7;
            const after = coordinator(store, () => now, { monotonic: () => restarted });
            expect(await after.dispatch(post, 10)).toEqual({ status: "idle" });
            restarted = 7 + AMBIGUITY - 1;
            expect(await after.dispatch(post, 10)).toEqual({ status: "idle" });
            restarted = 7 + AMBIGUITY;
            expect((await after.dispatch(post, 10)).status).toBe("recorded");
            expect(calls.at(-1)).toMatchObject({
              attempt: { n: 1, incarnation: after.incarnation },
              previous: { n: 1, incarnation: app.incarnation },
            });
            // Another effect's first row never waits, whatever was attempted before it.
            await after.handle(waiting("k4", "other", "comment-2"));
            expect((await after.dispatch(post, 10)).status).toBe("recorded");
            expect(posts.map((p) => p.text)).toEqual(["comment", "other"]);
          } finally {
            await store.close();
          }
        }),
      TIMEOUT,
    );

    it(
      "takes the row behind more held rows than a statement takes parameters, and each held row once its wait has passed",
      () =>
        withStores(backend, async (open) => {
          // SQLite binds 32,766 parameters to a statement; naming the held rows in the query
          // stopped dispatch there. Postgres takes 65,535 and a round trip per row, so it gets
          // enough rows to cross several of dispatch's pages.
          const count = backend === "sqlite" ? 32_800 : 600;
          const store = await open();
          try {
            const now = 1_000_000;
            let mono = 0;
            const app = coordinator(store, () => now, { monotonic: () => mono });
            expect(await app.head()).toBeDefined();
            // Lookups an earlier process attempted and left pending, written straight to the
            // store: as many commands would take minutes. Each waits from this process's start.
            await store.transaction(async (tx) => {
              const earlier: EffectAttempt = { n: 1, incarnation: "earlier", at: 1 };
              for (let i = 0; i < count; i++) {
                const key = `lookup-${i}`;
                const effect = { cause: "writer:1", stream: "board", key, request: key };
                const body = JSON.stringify({ ...effect, redeliverAfterMs: AMBIGUITY });
                await tx.enqueue({ kind: "effect", key, due: 0, body });
                await tx.put("attempt", key, JSON.stringify([earlier]));
              }
            });
            await app.handle(add("k1", "behind them all"));
            await app.handle(add("k2", "and one more"));
            const taken: string[] = [];
            const deliver = async (effect: Delivered) => {
              taken.push(effect.key);
              return null;
            };
            // The first pass holds every lookup, and the second passes them over as held.
            expect(await app.dispatch(deliver)).toEqual({
              status: "recorded",
              key: "post-writer:1",
            });
            expect(await app.dispatch(deliver)).toEqual({
              status: "recorded",
              key: "post-writer:2",
            });
            expect(await app.dispatch(deliver)).toEqual({ status: "idle" });
            mono = AMBIGUITY - 1;
            expect(await app.dispatch(deliver)).toEqual({ status: "idle" });
            expect(await app.attempts("lookup-0")).toHaveLength(1);
            // The wait over, they go in queue order, each with the attempt it waited out.
            mono = AMBIGUITY;
            expect(await app.dispatch(deliver)).toEqual({ status: "recorded", key: "lookup-0" });
            expect(await app.dispatch(deliver)).toEqual({ status: "recorded", key: "lookup-1" });
            expect(taken).toEqual(["post-writer:1", "post-writer:2", "lookup-0", "lookup-1"]);
            expect((await app.attempts("lookup-1")).map((a) => a.incarnation)).toEqual([
              "earlier",
              app.incarnation,
            ]);
            const left = (await rows(store)).filter((row) => row.kind === "effect");
            expect(left.length).toBe(count - 2);
          } finally {
            await store.close();
          }
        }),
      120_000,
    );

    it(
      "a hold changes no row: the queue a replica holds is still the coordinator's, due times included",
      () =>
        withPair(backend, async (storeA, storeB) => {
          let now = 1_000;
          let mono = 0;
          const app = coordinator(storeA, () => now, { monotonic: () => mono });
          const copy = await replica(storeB, () => now);
          await app.handle(waiting("k1", "comment"));
          await app.handle(add("k2", "notify"));
          const fail = async (effect: Delivered) => {
            if (effect.key === "post-writer:1") throw new Error("timed out");
            return null;
          };
          expect(await app.dispatch(fail, 10)).toEqual({ status: "retry", key: "post-writer:1" });
          await sync(app, copy);
          const before = await rows(storeA);
          expect(await rows(storeB)).toEqual(before);
          // The redelivery is held, twice, and the row behind it is taken past it.
          now += 60_000;
          mono += 60_000;
          expect((await app.dispatch(fail, 10)).status).toBe("recorded");
          expect(await app.dispatch(fail, 10)).toEqual({ status: "idle" });
          const held = (await rows(storeA)).find((row) => row.key === "post-writer:1");
          expect(held).toEqual(before.find((row) => row.key === "post-writer:1"));
          await sync(app, copy);
          expect(await rows(storeB)).toEqual(await rows(storeA));
          // The same holds after the redelivery itself.
          now += 60_000;
          mono += 60_000;
          expect(await app.dispatch(fail, 10)).toEqual({ status: "retry", key: "post-writer:1" });
          await sync(app, copy);
          expect(await rows(storeB)).toEqual(await rows(storeA));
          expect(await copy.attempts("post-writer:1")).toEqual(await app.attempts("post-writer:1"));

          // The rows of one effect are kept by its key on both, from the rows' own bodies.
          await app.handle(waiting("k3", "again", "comment-9"));
          await app.handle(waiting("k4", "again", "comment-9"));
          await sync(app, copy);
          const linked = (store: EventStore) =>
            store.transaction((tx) => tx.get("effect", "comment-9"));
          expect(JSON.parse((await linked(storeA)) ?? "[]")).toHaveLength(2);
          expect(await linked(storeB)).toEqual(await linked(storeA));
        }),
      TIMEOUT,
    );
  });
