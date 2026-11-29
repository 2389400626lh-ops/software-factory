import { afterEach, describe, expect, it } from "vitest";
import { armEffectCrash, crashPoints, redeliverLate } from "./exit-recovery/effect-crash.ts";
import { type ForgeEffect, forgeEffects } from "./exit-recovery/forge.ts";
import { type IssueRun, type Recovery, recovery, WORKFLOW } from "./exit-recovery/scenario.ts";

let r: Recovery | undefined;
afterEach(async () => {
  await r?.close();
  r = undefined;
});

const reply = "Covered the input case and added a regression test.";
const reviewWorkflow = WORKFLOW.replace(/^.*id: comment.*\n/m, "");

const targetOf = (effect: ForgeEffect) => (effect === "revert" ? "github.revert" : effect);
type Point = (typeof crashPoints)[number];

function arm(provider: ReturnType<typeof forgeEffects>, effect: ForgeEffect, point: Point) {
  return armEffectCrash(targetOf(effect), point, {
    count: () => provider.count(effect),
    loseReply: () => provider.hold(effect, "after commit"),
  });
}

async function requestChanges(r: Recovery, run: IssueRun) {
  const approval = await r.approval(run);
  await r.act(run.id, {
    kind: "decide",
    approvalId: approval.approvalId,
    bindsTo: approval.bindsTo,
    decision: "request_changes",
    comment: "Cover the input case with a regression test.",
  });
}

async function waitForReply(r: Recovery, run: IssueRun) {
  await r.wait(
    run.id,
    (d) =>
      d.events.some(
        (e) =>
          e.type === "effect.succeeded" && e.payload.idempotencyKey.includes(":review-response-"),
      ),
    "the review-response comment recorded",
  );
  const pull = r.h.pullsOf(run.id)[0];
  if (!pull) throw Error("Missing pull request for the review");
  expect(r.h.forge.comments.get(pull.number)?.filter((c) => c.body.includes(reply))).toHaveLength(
    1,
  );
}

async function requestRevert(r: Recovery, run: IssueRun) {
  await r.act(run.id, { kind: "revert", reason: "The synthetic change must be reverted." });
}

async function waitForRevert(r: Recovery, run: IssueRun) {
  await r.wait(
    run.id,
    (d) =>
      d.events.some((e) => e.type === "effect.succeeded" && e.payload.effect === "github.revert"),
    "the revert PR recorded",
  );
}

function waitForStatus(r: Recovery, run: IssueRun) {
  return r.h.until(
    async () =>
      (r?.h.forge.comments.get(run.issue) ?? []).filter((c) =>
        c.body.includes("<!-- factory:status"),
      ),
    (comments) => comments.length === 1 && comments[0]?.body.includes("was merged") === true,
    "the one issue-status comment updated after merge",
    30_000,
  );
}

describe("GitHub status comments, review responses and reverts", () => {
  for (const point of crashPoints) {
    it(`recovers the issue status create, edit and revert after a coordinator crash ${point}`, async () => {
      const provider = forgeEffects();
      const trial = await recovery(provider);
      r = trial;
      const create = arm(provider, "issue_status", point);
      const run = await trial.start(create.checkpoint);
      await create.crash(trial, run);

      const edit = arm(provider, "issue_status_edit", point);
      await trial.restart({ checkpoint: edit.checkpoint });
      await trial.approve(run);
      await edit.crash(trial, run);

      const revert = arm(provider, "revert", point);
      await trial.restart({ checkpoint: revert.checkpoint });
      await trial.finish(run);
      await waitForStatus(trial, run);
      await requestRevert(trial, run);
      await revert.crash(trial, run);

      await trial.restart();
      await trial.finish(run);
      await trial.assertGitHub(run);
      await waitForStatus(trial, run);
      await waitForRevert(trial, run);
      expect(provider.revertPulls).toHaveLength(1);
      await trial.crash();
      for (const fault of [create, edit, revert]) await fault.recovered(trial, run);
    }, 120_000);

    it(`recovers the review-response comment after a coordinator crash ${point}`, async () => {
      const provider = forgeEffects();
      const trial = await recovery(provider, {
        reviewReply: reply,
        files: { "workflows/acme.yaml": reviewWorkflow },
      });
      r = trial;
      const response = arm(provider, "review_response", point);
      const run = await trial.start(response.checkpoint);
      await requestChanges(trial, run);
      await response.crash(trial, run);
      await trial.restart();
      await waitForReply(trial, run);
      await trial.approve(run, 2);
      await trial.wait(run.id, (d) => d.run.status === "succeeded", "the revised run to finish");
      await trial.crash();
      await response.recovered(trial, run);
      expect(trial.h.pullsOf(run.id)).toHaveLength(1);
      expect(provider.count("merge_pull_request")).toBe(1);
    }, 90_000);
  }

  it("recovers github.revert committed during the restart ambiguity window", async () => {
    const provider = forgeEffects();
    const trial = await recovery(provider, { manualClock: true });
    r = trial;
    const run = await trial.start();
    await trial.finish(run);
    const late = provider.hold("revert", "before commit");
    await requestRevert(trial, run);
    await redeliverLate(trial, run, "github.revert", late, () => provider.count("revert"));
    await waitForRevert(trial, run);
    expect(provider.revertPulls).toHaveLength(1);
    await trial.crash();
    expect((await trial.journal(run, "github.revert")).attempts).toHaveLength(2);
  }, 90_000);

  for (const fault of ["killed", "cut off"] as const) {
    it(`posts the status and review response and opens the revert after a worker is ${fault}`, async () => {
      const provider = forgeEffects();
      const trial = await recovery(provider, {
        reviewReply: reply,
        files: { "workflows/acme.yaml": reviewWorkflow },
      });
      r = trial;
      const run = await trial.start(undefined, fault);
      await trial.approval(run);
      trial.assertWorkerRecovery(run, await trial.h.detail(run.id), fault);
      await requestChanges(trial, run);
      await waitForReply(trial, run);
      await trial.approve(run, 2);
      await trial.wait(run.id, (d) => d.run.status === "succeeded", "the revised run to finish");
      await waitForStatus(trial, run);
      await requestRevert(trial, run);
      await waitForRevert(trial, run);
      expect(provider.revertPulls).toHaveLength(1);
      expect(provider.count("issue_status")).toBe(1);
      expect(provider.count("issue_status_edit")).toBe(1);
      expect(provider.count("review_response")).toBe(1);
      expect(provider.count("merge_pull_request")).toBe(1);
    }, 90_000);
  }
});
