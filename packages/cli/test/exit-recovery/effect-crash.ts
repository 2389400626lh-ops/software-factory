import { expect } from "vitest";
import type { Checkpoint } from "./checkpoints.ts";
import type { Recovery, Run } from "./scenario.ts";

export const crashPoints = ["before call", "in flight", "before receipt", "after receipt"] as const;
type CrashPoint = (typeof crashPoints)[number];
type Receiver = { count(): number; loseReply(): { committed: Promise<void>; drop(): void } };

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
