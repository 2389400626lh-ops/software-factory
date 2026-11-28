import type { HarnessEvent } from "@agentrail/harness";
import { expect, it } from "vitest";
import type { LiveGuidance } from "../src/contract.ts";
import { createSessionEventRing, createWorkerSession } from "../src/worker-session.ts";

const event = (seq: number): HarnessEvent => ({ type: "turn.started", seq, turn: 1 });

it("retains the last 1,000 events, streams new events and ends on lease closure", () => {
  const ring = createSessionEventRing(() => 0);
  const lease = { runId: "run", stage: { id: "work", attempt: 1 }, leaseId: "lease" };
  ring.append(
    lease,
    Array.from({ length: 1_005 }, (_, i) => event(i)),
  );
  const live: number[] = [];
  let ended = 0;
  const sub = ring.subscribe(
    "lease",
    (e) => live.push(e.seq),
    () => {
      ended++;
    },
  );
  expect(sub.tail).toHaveLength(1_000);
  expect(sub.tail[0]).toMatchObject({ ...lease, seq: 6, at: "1970-01-01T00:00:00.000Z" });
  ring.append(lease, [event(1_005)]);
  expect(live).toEqual([1_006]);
  ring.end("lease");
  ring.end("lease");
  expect(ended).toBe(1);
  expect(
    ring.subscribe(
      "lease",
      () => {},
      () => {},
    ).tail,
  ).toEqual([]);
});

it("sends batches at 64 and one second and drops events under backpressure", async () => {
  let timer: (() => void) | undefined;
  let resolveBatch: (() => void) | undefined;
  const batches: number[][] = [];
  const session = createWorkerSession({
    sendEvents(events) {
      batches.push(events.map((e) => e.seq));
      return new Promise<void>((resolve) => {
        resolveBatch = resolve;
      });
    },
    timers: {
      set(fn, ms) {
        expect(ms).toBe(1_000);
        timer = fn;
        return fn;
      },
      clear() {
        timer = undefined;
      },
    },
  });
  for (let i = 0; i < 65; i++) session.onEvent(event(i));
  expect(batches).toEqual([Array.from({ length: 64 }, (_, i) => i)]);
  resolveBatch?.();
  await Promise.resolve();
  await Promise.resolve();
  session.onEvent(event(65));
  timer?.();
  expect(batches[1]).toEqual([65]);
  resolveBatch?.();
  await session.finish();
});

it("delivers each guidance once and retries its outcome when the acknowledgement is lost", async () => {
  let recorded = 0;
  const seen: string[] = [];
  const session = createWorkerSession({
    async sendGuidance(delivered) {
      expect(delivered).toEqual([{ id: "g1", outcome: "interrupted" }]);
      recorded++;
      return recorded > 1;
    },
  });
  const guidance: LiveGuidance = {
    id: "g1",
    from: { kind: "user", id: "p" },
    at: "2026-11-27T00:00:00Z",
    message: "Recheck the output",
    mode: "interrupt",
  };
  session.receive([guidance]);
  session.onGuidance((g) => {
    seen.push(g.id);
    session.delivered({ id: g.id, outcome: "interrupted" });
  });
  await Promise.resolve();
  await Promise.resolve();
  session.receive([guidance]);
  await session.finish();
  expect(seen).toEqual(["g1"]);
  expect(recorded).toBe(2);
});

it("retains only the newest events that fit the 16 MiB lease limit", () => {
  const ring = createSessionEventRing(() => 0);
  const lease = { runId: "run", stage: { id: "work", attempt: 1 }, leaseId: "lease" };
  const text = "é".repeat(512 * 1024);
  for (let seq = 1; seq <= 1_000; seq++) {
    ring.append(lease, [{ type: "raw", rawType: "fixture", payload: { text }, turn: 1, seq }]);
  }
  const { tail } = ring.subscribe(
    "lease",
    () => {},
    () => {},
  );
  expect(tail).toHaveLength(15);
  expect(tail[0]?.seq).toBe(986);
  expect(tail.at(-1)?.seq).toBe(1_000);
}, 15_000);
