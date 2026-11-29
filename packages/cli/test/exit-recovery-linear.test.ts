import { afterEach, describe, expect, it } from "vitest";
import { armEffectCrash, crashPoints, redeliverLate } from "./exit-recovery/effect-crash.ts";
import { forgeEffects } from "./exit-recovery/forge.ts";
import { configureLinear, type LinearEffect, linearReceiver } from "./exit-recovery/linear.ts";
import { type Recovery, recovery } from "./exit-recovery/scenario.ts";

let r: Recovery | undefined;
let receiver: Awaited<ReturnType<typeof linearReceiver>> | undefined;
afterEach(async () => {
  await r?.close();
  await receiver?.close();
  r = undefined;
  receiver = undefined;
});

const effects = ["linear.comment", "linear.agent_activity"] as const;

function counts(sink: Awaited<ReturnType<typeof linearReceiver>>) {
  for (const effect of effects) expect(sink.count(effect), effect).toBe(1);
}

describe("Linear effect recovery", () => {
  for (const point of crashPoints) {
    it(`recovers both Linear progress effects after a coordinator crash ${point}`, async () => {
      const sink = await linearReceiver();
      receiver = sink;
      const configuration = configureLinear(sink);
      const trial = await recovery(forgeEffects(), configuration);
      r = trial;
      const arm = (effect: LinearEffect) =>
        armEffectCrash(effect, point, {
          count: () => sink.count(effect),
          loseReply: () => sink.hold(effect),
        });
      const comment = arm("linear.comment");
      await trial.initialize({ checkpoint: comment.checkpoint });
      const run = await configuration.start(trial);
      await comment.crash(trial, run);

      const activity = arm("linear.agent_activity");
      await trial.restart({ checkpoint: activity.checkpoint });
      await activity.crash(trial, run);

      await trial.restart();
      await trial.wait(run.id, (d) => d.run.status === "succeeded", "the Linear run to finish");
      counts(sink);
      await trial.crash();
      await comment.recovered(trial, run);
      await activity.recovered(trial, run);
    }, 90_000);
  }

  it("recovers linear.comment committed during the restart ambiguity window", async () => {
    const sink = await linearReceiver();
    receiver = sink;
    const configuration = configureLinear(sink);
    const trial = await recovery(forgeEffects(), { ...configuration, manualClock: true });
    r = trial;
    const late = sink.holdCommentBeforeCommit();
    await trial.initialize();
    const run = await configuration.start(trial);
    await redeliverLate(trial, run, "linear.comment", late, () => sink.count("linear.comment"));
    await trial.wait(run.id, (d) => d.run.status === "succeeded", "the Linear run to finish");
    counts(sink);
    await trial.crash();
    expect((await trial.journal(run, "linear.comment")).attempts).toHaveLength(2);
  }, 90_000);

  for (const fault of ["killed", "cut off"] as const) {
    it(`recovers both Linear progress effects after a worker is ${fault}`, async () => {
      const sink = await linearReceiver();
      receiver = sink;
      const configuration = configureLinear(sink);
      const trial = await recovery(forgeEffects(), configuration);
      r = trial;
      await trial.initialize();
      const run = await configuration.start(trial, fault);
      const done = await trial.wait(
        run.id,
        (d) => d.run.status === "succeeded",
        "the Linear run to finish",
      );
      counts(sink);
      trial.assertWorkerRecovery(run, done, fault);
      const successful = done.events
        .filter((e) => e.type === "effect.succeeded")
        .map((e) => (e.payload as { effect: LinearEffect }).effect);
      expect(successful).toEqual(effects);
    }, 90_000);
  }
});
