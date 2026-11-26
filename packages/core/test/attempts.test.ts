// Delivery attempts (ADR-0018, "Effects"): one is recorded before every call to a receiver, per
// logical effect, so a redelivery and a later row for the same effect know what came before.
import { describe, expect, it } from "vitest";
import { type Delivery, type Effect, engine, type Json } from "../src/index.ts";
import { add, coordinator, log, MINI, notes } from "./notes.ts";
import { backends, withStores } from "./stores.ts";

for (const backend of backends)
  describe(`delivery attempts on ${backend}`, () => {
    it("records each attempt before the call and how it ended, and tells the next delivery", () =>
      withStores(backend, async (open) => {
        const store = await open();
        try {
          let now = 100;
          const app = coordinator(store, () => now);
          await app.handle(add("k1", "hello"));
          const head = await app.head();
          const seen: unknown[] = [];
          const failed = await app.dispatch(async (_effect, delivery) => {
            seen.push(delivery);
            // The attempt is durable before the receiver is called.
            expect(await app.attempts("post-writer:1")).toMatchObject([
              { attempt: 1, key: "post-writer:1", startedAt: 100, interrupted: false },
            ]);
            now = 130;
            throw new Error("offline");
          }, 50);
          expect(failed).toEqual({ status: "retry", key: "post-writer:1" });
          expect(await app.attempts("post-writer:1")).toMatchObject([
            { attempt: 1, startedAt: 100, endedAt: 130, outcome: "threw", interrupted: false },
          ]);
          // Attempts are this store's own state: they add nothing to the log.
          expect(await app.head()).toEqual(head);

          now = 200;
          expect(
            await app.dispatch(async (_effect, delivery) => {
              seen.push(delivery);
              return { posted: true };
            }),
          ).toEqual({ status: "recorded", key: "post-writer:1" });
          expect(seen).toMatchObject([
            { effect: "post-writer:1", attempt: 1, startedAt: 100 },
            {
              effect: "post-writer:1",
              attempt: 2,
              startedAt: 200,
              previous: { attempt: 1, endedAt: 130, outcome: "threw", interrupted: false },
            },
          ]);
          expect((seen[0] as { previous?: unknown }).previous).toBeUndefined();
          expect((await app.attempts("post-writer:1")).map((a) => a.outcome)).toEqual([
            "threw",
            "recorded",
          ]);
          expect(await app.attempts("never-delivered")).toEqual([]);
        } finally {
          await store.close();
        }
      }));

    it("counts attempts per logical effect, across the rows that deliver it", () =>
      withStores(backend, async (open) => {
        const store = await open();
        try {
          let now = 100;
          const app = coordinator(store, () => now);
          const comment = { op: "add", text: "comment", effect: "comment:pr-42" } as const;
          await app.handle({ ...add("first", ""), body: comment });
          expect((await app.dispatch(async () => Number.NaN)).status).toBe("invalid-result");
          // The same effect requested again (a retry, a reconciliation): a new row, one history.
          now = 500;
          await app.handle({ ...add("again", ""), body: comment });
          const told: unknown[] = [];
          await app.dispatch(async (effect, delivery) => {
            told.push([effect.key, effect.effect, delivery]);
            return { found: true };
          });
          expect(told).toMatchObject([
            [
              "post-writer:2",
              "comment:pr-42",
              {
                effect: "comment:pr-42",
                attempt: 2,
                previous: { attempt: 1, key: "post-writer:1", outcome: "invalid-result" },
              },
            ],
          ]);
          expect(await app.attempts("comment:pr-42")).toMatchObject([
            { attempt: 1, key: "post-writer:1", startedAt: 100, outcome: "invalid-result" },
            { attempt: 2, key: "post-writer:2", startedAt: 500, outcome: "recorded" },
          ]);
          // The logical effect travels with the row, so a replica's dormant row names it too.
          const rows = (await log(app)).flatMap((c) => c.queue ?? []);
          expect(
            rows.flatMap((q) =>
              q.op === "enqueue" && q.row.kind === "effect" ? [q.row.body] : [],
            ),
          ).toEqual([
            expect.stringContaining('"effect":"comment:pr-42"'),
            expect.stringContaining('"effect":"comment:pr-42"'),
          ]);
        } finally {
          await store.close();
        }
      }));

    it("marks an attempt another engine left unfinished as interrupted, and lets the redelivery wait without counting", () =>
      withStores(backend, async (open) => {
        const store = await open();
        let release: () => void = () => {};
        try {
          let now = 1000;
          const before = coordinator(store, () => now);
          await before.handle(add("k1", "comment"));
          let entered: () => void = () => {};
          const calling = new Promise<void>((resolve) => {
            entered = resolve;
          });
          const hung = new Promise<void>((resolve) => {
            release = resolve;
          });
          // The first process calls the receiver and never comes back (it is killed).
          const lost = before.dispatch(async () => {
            entered();
            await hung;
            return "too late";
          }, 100);
          await calling;

          // A restart: another engine on the store. The row is visible again after 100 ms.
          now = 1200;
          const after = engine(store, "writer", notes, () => now, { identity: MINI });
          const opened = now;
          const ambiguity = 120_000;
          const asked: unknown[] = [];
          const options = {
            // What a `lookup` receiver's driver does: let an interrupted call settle, timed on
            // this process's own clock, before it looks.
            defer: (
              _effect: unknown,
              attempts: readonly { interrupted: boolean }[],
              at: number,
            ) => {
              asked.push([at, attempts.map((a) => a.interrupted)]);
              return attempts.at(-1)?.interrupted ? opened + ambiguity : undefined;
            },
          };
          const deliver = async (_effect: Effect, delivery: Delivery): Promise<Json> =>
            JSON.parse(JSON.stringify(delivery));
          expect(await after.dispatch(deliver, 100, options)).toEqual({
            status: "deferred",
            key: "post-writer:1",
            until: opened + ambiguity,
          });
          // Waiting counts no attempt, and the row is not offered again before its time.
          expect((await after.attempts("post-writer:1")).length).toBe(1);
          now = opened + ambiguity - 1;
          expect(await after.dispatch(deliver, 100, options)).toEqual({ status: "idle" });
          now = opened + ambiguity;
          expect(await after.dispatch(deliver, 100, options)).toEqual({
            status: "recorded",
            key: "post-writer:1",
          });
          expect(asked).toEqual([
            [1200, [true]],
            [opened + ambiguity, [true]],
          ]);
          expect((await after.history()).at(-1)?.payload).toMatchObject({
            result: {
              attempt: 2,
              previous: { attempt: 1, startedAt: 1000, interrupted: true },
            },
          });
          // The first call does come back, after all: its result is not recorded twice.
          release();
          expect(await lost).toEqual({ status: "already-recorded" });
          expect(await after.attempts("post-writer:1")).toMatchObject([
            { attempt: 1, outcome: "superseded" },
            { attempt: 2, outcome: "recorded" },
          ]);
          expect((await after.history()).filter((e) => e.type === "note.result").length).toBe(1);
        } finally {
          release();
          await store.close();
        }
      }));
  });
