import { expect } from "vitest";
import type { Checkpoint } from "./checkpoints.ts";
import type { Recovery, Run } from "./scenario.ts";

export const crashPoints = ["before call", "in flight", "before receipt", "after receipt"] as const;
type CrashPoint = (typeof crashPoints)[number];
type Receiver = { count(): number; loseReply(): { committed: Promise<void>; drop(): void } };

/** Recover a write that reaches its provider before the restarted dispatcher's hold ends. */
export async function redeliverLate(
  trial: Recovery,
  run: Run,
  target: string,
  late: { entered: Promise<void>; release(): void | Promise<void> },
  count: () => number,
) {
  await late.entered;
  await trial.crash();
  const first = await trial.journal(run, target);
  expect(first.attempts).toHaveLength(1);
  expect(first.finishes).toBe(0);

  await trial.restart({ observe: target });
  await trial.advanceAmbiguity(119_000);
  expect(await trial.waitForDue(target, 119_000)).toMatchObject({ attempted: false });
  expect(count()).toBe(0);
  await late.release();
  await trial.h.until(
    async () => count(),
    (writes) => writes === 1,
    "the original call to commit",
    30_000,
  );
  await trial.advanceAmbiguity(120_000);
}

/** The same durable cut is asserted for each adapter driven by the core workflow outbox. */
export function armEffectCrash(target: string, point: CrashPoint, receiver: Receiver) {
  const lost = point === "in flight" ? receiver.loseReply() : undefined;
  const checkpoint: Checkpoint | undefined = point !== "in flight" ? { target, point } : undefined;
  return {
    checkpoint,
    async crash(r: Recovery, run: Run) {
      if (lost) await lost.committed;
      else if (point !== "in flight") await r.waitForCheckpoint(target, point);
      await r.crash();
      lost?.drop();
      expect(receiver.count(), target).toBe(point === "before call" ? 0 : 1);
      const cut = await r.journal(run, target);
      expect(
        cut.attempts.map(({ n }) => n),
        target,
      ).toEqual([1]);
      expect(cut.finishes, target).toBe(point === "after receipt" ? 1 : 0);
      expect(cut.settlements, target).toBe(cut.finishes);
    },
    async recovered(r: Recovery, run: Run) {
      expect(receiver.count(), target).toBe(1);
      const done = await r.journal(run, target);
      expect(
        done.attempts.map(({ n }) => n),
        target,
      ).toEqual(point === "after receipt" ? [1] : [1, 2]);
      expect(new Set(done.attempts.map(({ incarnation }) => incarnation)).size, target).toBe(
        done.attempts.length,
      );
      expect(done.finishes, target).toBe(1);
      expect(done.settlements, target).toBe(1);
    },
  };
}
