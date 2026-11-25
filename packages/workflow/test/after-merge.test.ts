// After the merge (P1-33): verify_live on the commit that landed, a rollback through a revert pull
// request that goes to review, the 14-day revert watch, and a merge through a merge queue.
import type { FactoryEvent, LedgerEntry } from "@agentrail/contracts";
import { projectLedger } from "@agentrail/ledger";
import { describe, expect, it } from "vitest";
import { createProjection } from "../../server/src/projection.ts";
import type { FactoryDocument, RevertSearch } from "../src/index.ts";
import { compileWith, owner, requester, reviewer, type SetupOptions, setup } from "./fixture.ts";

const ofType = <T extends FactoryEvent["type"]>(events: FactoryEvent[], type: T) =>
  events.filter((e): e is Extract<FactoryEvent, { type: T }> => e.type === type);

const DAY = 86_400_000;
/** The scheduler's default: one look at a subject every 30 s. */
const LOOK = 30_000;
/** The scripted effectors' pull requests: the run's own, and the revert. */
const PR = 100;
const REVERT_PR = 103;

/** dev.issue-to-pr@2: post-merge CI named and mandatory, with the stage's own window and on_fail. */
function strict(stage: { on_fail?: "rollback" | "block"; window?: string } = {}): FactoryDocument {
  return {
    file: ".factory/workflows/dev.issue-to-pr.yaml",
    data: {
      apiVersion: "factory/v1beta1",
      kind: "WorkflowTemplate",
      metadata: { name: "dev.issue-to-pr", version: 2 },
      extends: "dev.issue-to-pr@1",
      spec: {
        gates: {
          post_merge_ci: {
            kind: "builtin.required_checks",
            checks: ["ci"],
            enforcement: "hard_mandatory",
          },
        },
        stages: [{ id: "verify_live", on_fail: "rollback", ...stage }],
      },
    },
  };
}

/** A low-risk run to its merge: submitted, reviewed, approved, and drained. */
async function merged(options: SetupOptions = {}) {
  const t = await setup(options);
  const runId = await t.submit();
  await t.drain();
  expect((await t.decide(runId, "approve", reviewer)).ok).toBe(true);
  await t.drain();
  return { t, runId };
}

const statuses = (events: FactoryEvent[]) =>
  ofType(events, "run.status_changed").map((e) => `${e.payload.to}:${e.payload.reason ?? ""}`);

const ledgerOf = (events: FactoryEvent[], runId: string) =>
  projectLedger(events).find((e) => e.runId === runId) as LedgerEntry;

describe("verify_live", () => {
  it("watches post-merge CI on the merge commit, then succeeds and starts the revert watch", async () => {
    const { t, runId } = await merged();
    const v = await t.view(runId);
    expect(v.status).toBe("succeeded");
    const events = await t.events(runId);
    const merge = ofType(events, "effect.succeeded").find(
      (e) => e.payload.effect === "github.merge_pull_request",
    );
    const mergeSha = merge?.payload.result?.mergeSha as string;
    expect(v.merged).toMatchObject({ sha: mergeSha, changeHash: v.artifacts.change?.hash });
    expect(statuses(events).slice(-2)).toEqual([
      "verifying_live:stage_started",
      "succeeded:completed",
    ]);
    // One live pass over the change that landed, on its merge commit.
    const started = ofType(events, "gate.pass_started").at(-1)?.payload;
    expect(started).toMatchObject({
      stage: { id: "verify_live", attempt: 1 },
      trigger: "post_effect",
      artifactHash: v.artifacts.change?.hash,
      gates: ["post_merge_ci"],
      plan: [
        {
          gate: "post_merge_ci",
          kind: "builtin.required_checks",
          enforcement: "advisory",
          tier: "external",
        },
      ],
    });
    expect(ofType(events, "gate.result_recorded").at(-1)?.payload).toMatchObject({
      gate: "post_merge_ci",
      result: "pass",
      baseSha: mergeSha,
    });
    expect(ofType(events, "gate.pass_completed").at(-1)?.payload.outcome).toBe("satisfied");
    expect(t.observer.calls.filter((c) => c.kind === "live")[0]?.request).toMatchObject({
      gate: "post_merge_ci",
      sha: mergeSha,
      baseRef: "main",
      repo: "acme/app",
    });
    // The window's timer ended with the pass; the revert watch is open for 14 days.
    const timers = ofType(events, "timer.set").map((e) => e.payload);
    const window = timers.find((p) => p.purpose === "verify_live_window");
    expect(ofType(events, "timer.canceled").map((e) => e.payload.timerId)).toContain(
      window?.timerId,
    );
    const watch = timers.find((p) => p.purpose === "revert_watch");
    expect(watch).toMatchObject({ timerId: `${runId}:revert_watch:1` });
    expect(Date.parse(watch?.fireAt as string) - Date.parse(v.merged?.at as string)).toBe(14 * DAY);
    expect(v.timers[watch?.timerId as string]?.open).toBe(true);
    // The server shows the stage as verify_live, done; the ledger counts the merge.
    const projection = createProjection({ owner });
    for (const e of await t.events()) projection.apply(e);
    expect(projection.getRun(runId)?.run.stages.at(-1)).toMatchObject({
      id: "verify_live",
      kind: "verify_live",
      state: "done",
    });
    expect(ledgerOf(await t.events(), runId).outcome).toMatchObject({
      value: "accepted_untouched",
      basis: "effect_applied",
    });
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("rolls back a failed mandatory check: a revert pull request for review, then rolled_back", async () => {
    const { t, runId } = await merged({
      docs: [strict()],
      observer: { live: { post_merge_ci: ["fail"] }, pulls: { [REVERT_PR]: ["open", "merged"] } },
    });
    let v = await t.view(runId);
    expect(v.status).toBe("rolling_back");
    expect(v.current).toMatchObject({ kind: "rollback", stage: { id: "verify_live" } });
    const revert = t.effectors.calls.find((c) => c.effect === "github.revert");
    expect(revert).toMatchObject({
      idempotencyKey: `${runId}:revert:1:github.revert`,
      stage: { id: "revert", attempt: 1 },
      params: { reason: "post_merge_ci failed after the merge.", number: PR },
    });
    expect(revert?.change?.hash).toBe(v.artifacts.change?.hash);
    // The revert pull request is open: a new review, on the forge, like any other.
    expect(t.observer.calls.filter((c) => c.kind === "pull").map((c) => c.subject)).toEqual([
      `acme/app#${REVERT_PR}`,
    ]);
    t.clock.now += LOOK;
    await t.drain();
    v = await t.view(runId);
    expect(v.status).toBe("rolled_back");
    expect(t.effectors.calls.at(-1)?.params.body).toContain("was reverted.");
    const events = await t.events(runId);
    expect(statuses(events).slice(-3)).toEqual([
      "verifying_live:stage_started",
      "rolling_back:verify_live_failed",
      "rolled_back:reverted",
    ]);
    expect(ofType(events, "change.reverted")[0]?.payload).toMatchObject({
      runId,
      detectedBy: "observer",
      reason: "verify_live_failed",
      url: `https://github.example/acme/app/pull/${REVERT_PR}`,
    });
    expect(ofType(events, "stage.completed").at(-1)?.payload).toMatchObject({
      stage: { id: "verify_live" },
      outcome: "failed",
      error: { code: "verify_live_failed" },
    });
    // Rolled back: no revert watch, every timer closed.
    expect(ofType(events, "timer.set").some((e) => e.payload.purpose === "revert_watch")).toBe(
      false,
    );
    expect(Object.values(v.timers).every((x) => !x.open)).toBe(true);
    expect(ledgerOf(await t.events(), runId).outcome).toMatchObject({
      value: "reverted",
      basis: "change_reverted",
      acceptedAs: "accepted_untouched",
    });
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("blocks instead when on_fail says block; retry watches again on a new window", async () => {
    const { t, runId } = await merged({
      docs: [strict({ on_fail: "block" })],
      observer: { live: { post_merge_ci: ["fail", "pass"] } },
    });
    let v = await t.view(runId);
    expect(v.status).toBe("blocked");
    expect(v.current).toMatchObject({
      kind: "blocked",
      reason: "gate_failed",
      gate: "post_merge_ci",
    });
    expect(t.effectors.calls.some((c) => c.effect === "github.revert")).toBe(false);
    // Guidance has no agent to go to after the merge.
    expect(await t.act(runId, { kind: "guide", message: "Try again." }, requester)).toMatchObject({
      ok: false,
      error: { code: "not_applicable" },
    });
    expect((await t.act(runId, { kind: "retry" }, requester)).ok).toBe(true);
    await t.drain();
    v = await t.view(runId);
    expect(v.status).toBe("succeeded");
    const live = ofType(await t.events(runId), "stage.started")
      .filter((e) => e.payload.kind === "verify_live")
      .map((e) => e.payload.stage.attempt);
    expect(live).toEqual([1, 2]);
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("blocks a rollback whose revert pull request is closed without merging", async () => {
    const { t, runId } = await merged({
      docs: [strict()],
      observer: { live: { post_merge_ci: ["fail"] }, pulls: { [REVERT_PR]: ["closed"] } },
    });
    const v = await t.view(runId);
    expect(v.status).toBe("blocked");
    expect(v.reason).toBe("gate_failed");
    const blocked = ofType(await t.events(runId), "run.status_changed").at(-1)?.payload;
    expect(blocked?.detail).toBe(
      `The revert pull request #${REVERT_PR} was closed without merging; post_merge_ci still fails on the merged change.`,
    );
    expect(blocked?.blocked).toEqual({ gate: "post_merge_ci", retriesUsed: 0 });
    // A person ends it: the change stays merged, so the ledger counts it accepted and watches it.
    expect((await t.act(runId, { kind: "cancel", reason: "Fixed forward." }, requester)).ok).toBe(
      true,
    );
    const events = await t.events(runId);
    expect(ofType(events, "timer.set").some((e) => e.payload.purpose === "revert_watch")).toBe(
      true,
    );
    expect(ledgerOf(await t.events(), runId).outcome).toMatchObject({
      value: "accepted_untouched",
      basis: "effect_applied",
    });
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("fails a gate that reports nothing before the window closes", async () => {
    // Mandatory: the window's end rolls back. Advisory (the template's default): recorded, on.
    const strictRun = await merged({
      docs: [strict({ window: "10m" })],
      observer: { live: { post_merge_ci: ["pending"] }, pulls: { [REVERT_PR]: ["open"] } },
    });
    expect((await strictRun.t.view(strictRun.runId)).status).toBe("verifying_live");
    strictRun.t.clock.now += 10 * 60_000;
    await strictRun.t.drain();
    expect((await strictRun.t.view(strictRun.runId)).status).toBe("rolling_back");
    expect(
      ofType(await strictRun.t.events(strictRun.runId), "gate.result_recorded").at(-1)?.payload,
    ).toMatchObject({
      gate: "post_merge_ci",
      result: "fail",
      summary: "No result before the 10m window closed.",
    });
    const advisory = await merged({ observer: { live: { post_merge_ci: ["pending"] } } });
    advisory.t.clock.now += 30 * 60_000;
    await advisory.t.drain();
    expect((await advisory.t.view(advisory.runId)).status).toBe("succeeded");
    expect((await advisory.t.checkLog()).matches).toBe(true);
  });

  it("tries a check it couldn't read again; one it can never read blocks as gate_error", async () => {
    const flaky = await merged({
      docs: [strict()],
      observer: { live: { post_merge_ci: ["unreadable", "pass"] } },
    });
    expect((await flaky.t.view(flaky.runId)).status).toBe("verifying_live");
    flaky.t.clock.now += LOOK;
    await flaky.t.drain();
    expect((await flaky.t.view(flaky.runId)).status).toBe("succeeded");
    // No observer at all: the gate is recorded as an error, which never reverts a merge.
    const blind = await merged({ docs: [strict()], noObserver: true });
    const v = await blind.t.view(blind.runId);
    expect([v.status, v.reason]).toEqual(["blocked", "gate_error"]);
    expect(v.timers).toBeDefined();
    expect(blind.t.effectors.calls.some((c) => c.effect === "github.revert")).toBe(false);
    expect(
      ofType(await blind.t.events(blind.runId), "run.status_changed").at(-1)?.payload.waiting
        ?.owner,
    ).toEqual(owner);
  });

  it("only watches builtin.required_checks and external_check gates, after an effect", async () => {
    const bad = {
      file: ".factory/workflows/live.yaml",
      data: {
        apiVersion: "factory/v1beta1",
        kind: "WorkflowTemplate",
        metadata: { name: "live.only", version: 1 },
        spec: {
          gates: { lint: { kind: "command", run: "npm run lint", enforcement: "hard_mandatory" } },
          stages: [{ id: "watch", kind: "verify_live", gates: ["lint"] }],
        },
      },
    };
    await expect(compileWith([bad])).rejects.toThrow(
      /unsupported-live-gate[\s\S]*verify-live-first/,
    );
  });
});

describe("the revert watch", () => {
  it("finds a revert on the base within 14 days: change.reverted, and the ledger says reverted", async () => {
    const found = {
      sha: "f".repeat(40),
      url: "https://github.example/acme/app/commit/ffff",
      by: { kind: "user" as const, id: "carol" },
    };
    const { t, runId } = await merged({ observer: { reverts: [found] } });
    expect(ledgerOf(await t.events(), runId).outcome.value).toBe("accepted_untouched");
    const v = await t.view(runId);
    t.clock.now += 14 * DAY;
    await t.drain();
    const events = await t.events(runId);
    expect(ofType(events, "timer.fired").map((e) => e.payload.purpose)).toContain("revert_watch");
    expect(ofType(events, "change.reverted")[0]?.payload).toEqual({
      runId,
      revertSha: found.sha,
      by: found.by,
      url: found.url,
      detectedBy: "revert_watch",
    });
    // The run stays succeeded; the ledger's outcome follows the revert.
    expect((await t.view(runId)).status).toBe("succeeded");
    const search = t.observer.calls.find((c) => c.kind === "revert")?.request as RevertSearch;
    expect(search).toMatchObject({
      repo: "acme/app",
      baseRef: "main",
      mergeSha: v.merged?.sha,
      headSha: v.merged?.headSha,
      pullRequest: PR,
      since: Date.parse(v.merged?.at as string),
      until: Date.parse(v.merged?.at as string) + 14 * DAY,
    });
    expect(ledgerOf(await t.events(), runId).outcome).toMatchObject({
      value: "reverted",
      basis: "change_reverted",
      acceptedAs: "accepted_untouched",
    });
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("finds none: nothing is recorded, and the change stays accepted", async () => {
    const { t, runId } = await merged();
    const before = (await t.events(runId)).length;
    t.clock.now += 14 * DAY;
    await t.drain();
    const after = await t.events(runId);
    // Only the timer's own firing.
    expect(after.slice(before).map((e) => e.type)).toEqual(["timer.fired"]);
    expect(t.observer.calls.filter((c) => c.kind === "revert")).toHaveLength(1);
    expect(ledgerOf(await t.events(), runId).outcome.value).toBe("accepted_untouched");
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("searches again later when the forge can't be read", async () => {
    const found = { sha: "e".repeat(40) };
    const { t, runId } = await merged({ observer: { reverts: ["error", found] } });
    t.clock.now += 14 * DAY;
    await t.drain();
    let events = await t.events(runId);
    expect(ofType(events, "change.reverted")).toHaveLength(0);
    const retry = ofType(events, "timer.set").at(-1)?.payload;
    expect(retry).toMatchObject({ timerId: `${runId}:revert_watch:2`, purpose: "revert_watch" });
    t.clock.now += 3_600_000;
    await t.drain();
    events = await t.events(runId);
    expect(ofType(events, "change.reverted")[0]?.payload).toMatchObject({
      revertSha: found.sha,
      detectedBy: "revert_watch",
    });
    // The second search still covered the watch's own window.
    const until = t.observer.calls
      .filter((c) => c.kind === "revert")
      .map((c) => (c.request as RevertSearch).until);
    expect(until).toHaveLength(2);
    expect(new Set(until).size).toBe(1);
    expect((await t.checkLog()).matches).toBe(true);
  });
});

describe("a merge through the merge queue", () => {
  const queued = { "github.merge_pull_request": ["queued" as const] };

  it("waits until the queue merges it at the approved head, then goes on", async () => {
    const { t, runId } = await merged({
      effects: queued,
      observer: { pulls: { [PR]: ["queued", "merged"] } },
    });
    let v = await t.view(runId);
    expect(v.status).toBe("applying");
    expect(v.current).toMatchObject({
      kind: "effect",
      stage: { id: "merge" },
      queued: { number: PR },
    });
    expect(v.merged).toBeUndefined();
    // Not landed: the ledger has no entry yet, and the run is still active.
    expect(ledgerOf(await t.events(), runId)).toBeUndefined();
    t.clock.now += LOOK;
    await t.drain();
    v = await t.view(runId);
    expect(v.status).toBe("succeeded");
    const events = await t.events(runId);
    const resolved = ofType(events, "change.resolved")[0]?.payload;
    expect(resolved).toMatchObject({
      runId,
      resolution: "merged",
      headSha: v.artifacts.change?.git?.commit,
      artifactHash: v.artifacts.change?.hash,
      observedVia: "poll",
    });
    expect(v.merged?.sha).toBe(resolved?.mergeSha);
    // verify_live watched the queue's merge commit.
    expect(ofType(events, "gate.result_recorded").at(-1)?.payload.baseSha).toBe(resolved?.mergeSha);
    // The queue's deadline ended with the wait.
    const queueTimer = `${runId}:queue:1`;
    expect(ofType(events, "timer.set").map((e) => e.payload.timerId)).toContain(queueTimer);
    expect(ofType(events, "timer.canceled").map((e) => e.payload.timerId)).toContain(queueTimer);
    expect(ledgerOf(await t.events(), runId).outcome).toMatchObject({
      value: "accepted_untouched",
      basis: "change_merged",
    });
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("blocks when the pull request leaves the queue unmerged; a retry queues it again", async () => {
    const { t, runId } = await merged({
      effects: queued,
      observer: { pulls: { [PR]: ["dropped", "dropped", "merged"] } },
    });
    // Out of the queue once: maybe a merge in progress, so not yet.
    expect((await t.view(runId)).status).toBe("applying");
    t.clock.now += LOOK;
    await t.drain();
    let v = await t.view(runId);
    expect([v.status, v.reason]).toEqual(["blocked", "policy_denied"]);
    const blocked = ofType(await t.events(runId), "run.status_changed").at(-1)?.payload;
    expect(blocked?.detail).toContain(`Pull request #${PR} left the merge queue without merging`);
    expect(blocked?.waiting?.owner).toEqual(owner);
    expect(ofType(await t.events(runId), "change.resolved")).toHaveLength(0);
    expect((await t.act(runId, { kind: "retry" }, requester)).ok).toBe(true);
    await t.drain();
    v = await t.view(runId);
    expect(v.status).toBe("succeeded");
    const merges = t.effectors.calls
      .filter((c) => c.effect === "github.merge_pull_request")
      .map((c) => c.stage.attempt);
    expect(merges).toEqual([1, 2]);
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("blocks when the pull request is closed in the queue", async () => {
    const { t, runId } = await merged({
      effects: queued,
      observer: { pulls: { [PR]: ["closed"] } },
    });
    const v = await t.view(runId);
    expect([v.status, v.reason]).toEqual(["blocked", "policy_denied"]);
    expect(ofType(await t.events(runId), "change.resolved")[0]?.payload.resolution).toBe("closed");
    expect(ledgerOf(await t.events(), runId)?.outcome).toMatchObject({
      value: "rejected",
      basis: "change_closed",
    });
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("blocks a merge at a head nobody approved", async () => {
    const { t, runId } = await merged({
      effects: queued,
      observer: { pulls: { [PR]: ["merged_elsewhere"] } },
    });
    const v = await t.view(runId);
    expect([v.status, v.reason]).toEqual(["blocked", "policy_denied"]);
    const detail = ofType(await t.events(runId), "run.status_changed").at(-1)?.payload.detail;
    expect(detail).toMatch(/merged at [a-f0-9]{12}, not the approved head [a-f0-9]{12}\./);
    // The ledger sees a merge of a version no gate pass saw.
    const resolved = ofType(await t.events(runId), "change.resolved")[0]?.payload;
    expect(resolved?.artifactHash).toBeUndefined();
    expect(ledgerOf(await t.events(), runId)?.outcome.value).toBe("accepted_after_edits");
  });

  it("blocks a merge the queue keeps past its deadline", async () => {
    const { t, runId } = await merged({
      effects: queued,
      observer: { pulls: { [PR]: ["queued"] } },
    });
    t.clock.now += DAY;
    await t.drain();
    const v = await t.view(runId);
    expect([v.status, v.reason]).toEqual(["blocked", "policy_denied"]);
    expect(ofType(await t.events(runId), "run.status_changed").at(-1)?.payload.detail).toBe(
      "The pull request is still in the merge queue after 24 h.",
    );
    expect((await t.checkLog()).matches).toBe(true);
  });
});
