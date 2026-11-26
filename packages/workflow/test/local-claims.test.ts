/**
 * The one-process path's claims run beside the scheduler's rounds (P2-R1a M7): preparing an
 * attempt's request (here a repository lookup that hangs) holds neither the round that granted
 * it nor the next one, so timers, effects and the lease sweep keep their pace. The claim is
 * in-flight work: `drain` waits for it, and only one runs at a time.
 */
import { expect, it } from "vitest";
import { setup } from "./fixture.ts";

const within = <T>(work: Promise<T>, ms = 2000) =>
  Promise.race([
    work.then(() => "done" as const),
    new Promise<"stuck">((resolve) => setTimeout(() => resolve("stuck"), ms)),
  ]);

it("prepares a local claim's request in the background, without holding the rounds", async () => {
  let release!: () => void;
  const lookup = new Promise<void>((resolve) => {
    release = resolve;
  });
  let looked = 0;
  const t = await setup({
    scheduler: {
      resolveRepo: async (slug) => {
        looked += 1;
        await lookup;
        return {
          ok: true,
          value: {
            cloneUrl: `https://github.example/${slug}.git`,
            baseRef: "main",
            baseSha: "a".repeat(40),
          },
        };
      },
    },
  });
  const runId = await t.submit();
  // The round grants the attempt's lease and returns while the lookup hangs.
  expect(await within(t.scheduler.tick())).toBe("done");
  expect(looked).toBe(1);
  expect((await t.view(runId)).current).toMatchObject({ kind: "agent", phase: "leased" });
  // Later rounds run too (a timer due now fires), and start no second claim meanwhile.
  t.clock.now += 1_000;
  expect(await within(t.scheduler.tick())).toBe("done");
  expect(await within(t.scheduler.tick())).toBe("done");
  expect(looked).toBe(1);
  expect(t.scheduler.inFlight()).toBeGreaterThan(0);
  // Once the lookup answers, the attempt runs and the run goes on.
  release();
  await t.drain();
  const v = await t.view(runId);
  expect(v.current.kind).not.toBe("agent");
  expect(t.executor.requests.length).toBeGreaterThan(0);
});
