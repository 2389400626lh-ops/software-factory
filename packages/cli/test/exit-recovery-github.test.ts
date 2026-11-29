import { afterEach, describe, expect, it } from "vitest";
import { armEffectCrash, crashPoints } from "./exit-recovery/effect-crash.ts";
import { type ForgeEffect, forgeEffects } from "./exit-recovery/forge.ts";
import { type Recovery, recovery, WORKFLOW } from "./exit-recovery/scenario.ts";

let r: Recovery | undefined;
afterEach(async () => {
  await r?.close();
  r = undefined;
});

const effects = ["open_pull_request", "comment", "mark_ready", "merge_pull_request"] as const;

describe("GitHub effect recovery", () => {
  for (const point of crashPoints) {
    it(`recovers PR creation, comment, ready and merge after a coordinator crash ${point}`, async () => {
      const provider = forgeEffects();
      const trial = await recovery(provider);
      r = trial;
      const arm = (effect: ForgeEffect) =>
        armEffectCrash(`github.${effect}`, point, {
          count: () => provider.count(effect),
          loseReply: () => provider.hold(effect, "after commit"),
        });
      let cut = arm("open_pull_request");
      const cuts = [cut];
      const run = await trial.start(cut.checkpoint);
      await cut.crash(trial, run);
      for (const effect of effects.slice(1)) {
        cut = arm(effect);
        cuts.push(cut);
        await trial.restart({ checkpoint: cut.checkpoint });
        if (effect === "merge_pull_request") await trial.approve(run);
        await cut.crash(trial, run);
      }
      await trial.restart();
      await trial.finish(run);
      await trial.assertGitHub(run);
      await trial.crash();
      for (const cut of cuts) await cut.recovered(trial, run);
    }, 120_000);
  }

  for (const effect of ["open_pull_request", "comment"] satisfies ForgeEffect[]) {
    it(`recovers ${effect} committed during the restart ambiguity window`, async () => {
      const provider = forgeEffects();
      r = await recovery(provider, { manualClock: true });
      const target = `github.${effect}` as const;
      const late = provider.hold(effect, "before commit");
      const run = await r.start();
      await late.entered;
      await r.crash();
      expect(provider.count(effect)).toBe(0);
      const first = await r.journal(run, target);
      expect(first.attempts).toHaveLength(1);
      expect(first.finishes).toBe(0);

      await r.restart({ observe: target });
      await r.advanceAmbiguity(119_000);
      expect(await r.waitForDue(target, 119_000)).toMatchObject({ attempted: false });
      expect(provider.count(effect)).toBe(0);
      await late.release();
      expect(provider.count(effect)).toBe(1);
      await r.advanceAmbiguity(120_000);
      await r.finish(run);
      await r.assertGitHub(run);
      await r.crash();
      expect((await r.journal(run, target)).attempts).toHaveLength(2);
    }, 90_000);
  }

  it("redelivers a committed merge with no monotonic ambiguity wait", async () => {
    const provider = forgeEffects();
    r = await recovery(provider, { manualClock: true });
    const lost = provider.hold("merge_pull_request", "after commit");
    const run = await r.start();
    await r.approve(run);
    await lost.committed;
    await r.crash();
    lost.drop();
    await r.restart();
    await r.finish(run);
    await r.assertGitHub(run);
    await r.crash();
    expect((await r.journal(run, "github.merge_pull_request")).attempts).toHaveLength(2);
  }, 90_000);

  it("durably blocks an unresolvable comment and looks it up on a person's retry", async () => {
    const provider = forgeEffects();
    r = await recovery(provider);
    const lost = provider.hold("comment", "after commit");
    const run = await r.start();
    await lost.committed;
    await r.crash();
    lost.drop();
    provider.refuseCommentLookup(403);
    await r.restart();
    const blocked = await r.blocked(run);
    expect(provider.count("comment")).toBe(1);
    await r.crash();
    await r.restart();
    expect(await r.blocked(run)).toBe(blocked);
    provider.refuseCommentLookup();
    await r.act(run.id, { kind: "retry", effect: blocked });
    await r.finish(run);
    await r.assertGitHub(run);
  }, 90_000);

  it("blocks a comment after three failed lookups and keeps the same key on retry", async () => {
    const provider = forgeEffects();
    r = await recovery(provider, { steppedWall: true });
    const lost = provider.hold("comment", "after commit");
    const run = await r.start();
    await lost.committed;
    await r.crash();
    lost.drop();
    provider.refuseCommentLookup(503);
    await r.restart();
    for (const expected of [1, 2]) {
      const detail = await r.wait(
        run.id,
        (d) =>
          d.events.filter(
            (e) => e.type === "effect.failed" && e.payload.idempotencyKey.includes(":comment:"),
          ).length === expected,
        `failed lookup ${expected}`,
      );
      expect(detail.run.status).not.toBe("blocked");
      await r.advanceWall(121_000);
    }
    const blocked = await r.blocked(run);
    const detail = await r.h.detail(run.id);
    expect(
      detail.events.flatMap((e) =>
        e.type === "effect.failed" && e.payload.idempotencyKey === blocked
          ? [e.payload.retryable]
          : [],
      ),
    ).toEqual([true, true, false]);
    expect(provider.count("comment")).toBe(1);
    provider.refuseCommentLookup();
    await r.act(run.id, { kind: "retry", effect: blocked });
    await r.advanceWall(121_000);
    const done = await r.finish(run);
    expect(
      done.events.filter(
        (e) => e.type === "effect.succeeded" && e.payload.idempotencyKey === blocked,
      ),
    ).toHaveLength(1);
    await r.assertGitHub(run);
  }, 90_000);

  it("finds the closed unmerged pull request after losing the create reply", async () => {
    const provider = forgeEffects();
    const workflow = WORKFLOW.slice(0, WORKFLOW.indexOf("    - { id: comment"));
    r = await recovery(provider, { files: { "workflows/acme.yaml": workflow } });
    const lost = provider.hold("open_pull_request", "after commit");
    const run = await r.start();
    await lost.committed;
    await r.crash();
    lost.drop();
    const original = r.h.pullsOf(run.id)[0];
    if (!original) throw Error("The provider never opened the original pull request");
    expect(original.merged).toBe(false);
    provider.closePull(original.number);
    await r.restart();
    const done = await r.wait(
      run.id,
      (d) => d.run.status === "succeeded",
      "the closed PR recovered",
    );
    expect(provider.count("open_pull_request")).toBe(1);
    expect(
      done.events.find(
        (e) => e.type === "effect.succeeded" && e.payload.effect === "github.open_pull_request",
      )?.payload,
    ).toMatchObject({
      result: { number: original.number },
    });
  }, 90_000);

  for (const fault of ["killed", "cut off"] as const) {
    it(`recovers the approved GitHub workflow after a worker is ${fault}`, async () => {
      r = await recovery(forgeEffects());
      const run = await r.start(undefined, fault);
      const done = await r.finish(run);
      await r.assertGitHub(run);
      await r.assertWorkerRecovery(run, done, fault);
    }, 90_000);
  }
});
