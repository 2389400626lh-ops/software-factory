import { describe, expect, it, vi } from "vitest";
import { FULL_CAPABILITIES } from "../src/data/client.ts";
import { createFixtureClient } from "../src/data/fixture-client.ts";
import { VERIFY_RUN_ID } from "../src/data/fixtures.ts";
import { bindingOf } from "../src/model/approval.ts";
import { manualScheduler, NOW } from "./helpers.ts";

const setup = () => {
  const scheduler = manualScheduler();
  const client = createFixtureClient({ now: NOW, scheduler });
  return { client, scheduler };
};

describe("fixture client", () => {
  it("serves the named scenarios", async () => {
    const { client } = setup();
    const runs = await client.listRuns();
    for (const id of ["r_8f2c", "r_d41a", "r_471b", "r_sre1", "r_perf", "r_meta"]) {
      expect(runs.some((r) => r.id === id)).toBe(true);
    }
    const perf = await client.getRun("r_perf");
    expect(perf?.fanout?.candidates.some((c) => c.status === "disqualified")).toBe(true);
    expect(perf?.fanout?.blackboard.length).toBeGreaterThan(0);
  });

  it("returns copies, so a screen can't change the store by accident", async () => {
    const { client } = setup();
    const a = await client.getRun("r_8f2c");
    if (a) a.title = "changed";
    expect((await client.getRun("r_8f2c"))?.title).toBe("#482 Fix null check in invoice export");
  });

  it("approves a low-risk run in one call and notifies subscribers", async () => {
    const { client } = setup();
    const listener = vi.fn();
    client.subscribeRun("r_8f2c", listener);
    const run = await client.getRun("r_8f2c");
    const r = await client.decide({
      runId: "r_8f2c",
      decision: "approve",
      artifactHash: run?.artifact?.hash ?? "",
    });
    expect(r.ok).toBe(true);
    expect(listener).toHaveBeenCalled();
    expect((await client.getRun("r_8f2c"))?.state).toBe("approved");
    expect((await client.listInbox()).some((i) => i.runId === "r_8f2c")).toBe(false);
  });

  it("re-checks friction on the server side: medium needs the diff opened", async () => {
    const { client } = setup();
    const run = await client.getRun("r_meta");
    const hash = run?.artifact?.hash ?? "";
    const first = await client.decide({ runId: "r_meta", decision: "approve", artifactHash: hash });
    expect(first.ok).toBe(false);
    if (!first.ok) expect(first.blockers?.map((b) => b.code)).toEqual(["diff_not_opened"]);
    await client.recordDiffViewed("r_meta", hash);
    expect(
      (await client.decide({ runId: "r_meta", decision: "approve", artifactHash: hash })).ok,
    ).toBe(true);
  });

  it("refuses the requester, even when they act through the client", async () => {
    const { client } = setup();
    client.setActingAs("u_marco");
    const run = await client.getRun("r_8f2c");
    const r = await client.decide({
      runId: "r_8f2c",
      decision: "approve",
      artifactHash: run?.artifact?.hash ?? "",
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/requested/);
  });

  it("high risk: one approval with a reason leaves the run waiting for a second person", async () => {
    const { client } = setup();
    const run = await client.getRun("r_d41a");
    const hash = run?.artifact?.hash ?? "";
    await client.recordDiffViewed("r_d41a", hash);
    expect(
      (await client.decide({ runId: "r_d41a", decision: "approve", artifactHash: hash })).ok,
    ).toBe(false);
    expect(
      (
        await client.decide({
          runId: "r_d41a",
          decision: "approve",
          artifactHash: hash,
          reason: "Cost checked with finance",
        })
      ).ok,
    ).toBe(true);
    expect((await client.getRun("r_d41a"))?.state).toBe("awaiting_approval");
    client.setActingAs("u_jun");
    await client.recordDiffViewed("r_d41a", hash);
    expect(
      (
        await client.decide({
          runId: "r_d41a",
          decision: "approve",
          artifactHash: hash,
          reason: "Second look: fine",
        })
      ).ok,
    ).toBe(true);
    expect((await client.getRun("r_d41a"))?.state).toBe("approved");
  });

  it("a new version makes an approval stale and brings the item back with an interdiff", async () => {
    const { client, scheduler } = setup();
    const run = await client.getRun("r_8f2c");
    await client.decide({
      runId: "r_8f2c",
      decision: "approve",
      artifactHash: run?.artifact?.hash ?? "",
    });
    // Approved, so the effector would pick it up: push a new version before it does
    client.simulateNewVersion("r_8f2c");
    scheduler.advance(10_000);
    const inbox = await client.listInbox();
    const stale = inbox.find((i) => i.id === "stale:r_8f2c");
    expect(stale?.assigneeIds).toEqual(["u_avery"]);
    expect(stale?.interdiff?.fromHash).toBe(run?.artifact?.hash);
  });

  it("a clean rebase with the same patch-id carries the approval over; gates still re-run", async () => {
    const { client, scheduler } = setup();
    const run = await client.getRun("r_8f2c");
    const hash = run?.artifact?.hash ?? "";
    await client.decide({ runId: "r_8f2c", decision: "approve", artifactHash: hash });
    client.simulateRebase("r_8f2c", true);
    const rebased = await client.getRun("r_8f2c");
    expect(rebased?.artifact?.hash).not.toBe(hash);
    expect(rebased?.artifact?.patchId).toBe(run?.artifact?.patchId);
    expect(rebased?.artifact?.carriedFrom).toEqual([hash]);
    const mine = rebased?.approvals.find((a) => a.approverId === "u_avery");
    expect(mine && rebased?.artifact && bindingOf(mine, rebased.artifact)).toBe("carried_over");
    expect(
      rebased?.evidence.filter(
        (e) => e.artifactHash === rebased.artifact?.hash && e.result === "pending",
      ).length,
    ).toBeGreaterThan(0);
    scheduler.advance(10_000);
    expect((await client.listInbox()).some((i) => i.id === "stale:r_8f2c")).toBe(false);
  });

  it("a rebase that needed conflict resolution strikes the approval out, same patch-id or not", async () => {
    const { client, scheduler } = setup();
    const run = await client.getRun("r_8f2c");
    const hash = run?.artifact?.hash ?? "";
    await client.decide({ runId: "r_8f2c", decision: "approve", artifactHash: hash });
    client.simulateRebase("r_8f2c", false);
    const rebased = await client.getRun("r_8f2c");
    expect(rebased?.artifact?.patchId).toBe(run?.artifact?.patchId);
    expect(rebased?.artifact?.carriedFrom).toBeUndefined();
    scheduler.advance(10_000);
    expect((await client.listInbox()).find((i) => i.id === "stale:r_8f2c")?.assigneeIds).toEqual([
      "u_avery",
    ]);
  });

  it("serves a verify-only run: gates with flaky and cached flags, no agent, no approval", async () => {
    const { client } = setup();
    const summary = (await client.listRuns()).find((r) => r.id === VERIFY_RUN_ID);
    expect(summary?.verifyOnly).toBe(true);
    expect(summary?.stages.map((s) => s.kind)).toEqual(["gate"]);
    const run = await client.getRun(VERIFY_RUN_ID);
    expect(run?.policy).toBeUndefined();
    expect(run?.sandbox).toBeUndefined();
    expect(run?.trace).toBeUndefined();
    expect(run?.evidence.some((e) => e.flaky)).toBe(true);
    expect(run?.evidence.some((e) => e.cached)).toBe(true);
    expect(run?.evidence.some((e) => e.reproduce)).toBe(true);
    expect(run?.diffStat).toEqual({ files: 3, added: 111, removed: 20 });
    expect((await client.listInbox()).some((i) => i.runId === VERIFY_RUN_ID)).toBe(false);
  });

  it("can do everything, and says its data is demo data", () => {
    const { client } = setup();
    expect(client.source).toBe("fixtures");
    expect(client.capabilities).toBe(FULL_CAPABILITIES);
    expect(client.connection()).toBe("live");
  });

  it("guards bulk approve the same way as the UI", async () => {
    const { client } = setup();
    const runs = await client.listRuns();
    const pick = (id: string) => {
      const r = runs.find((x) => x.id === id);
      return { runId: id, artifactHash: r?.artifactHash ?? "" };
    };
    const bulkable = runs.filter(
      (r) =>
        r.state === "awaiting_approval" &&
        r.risk === "low" &&
        r.gates.advisoryFindings === 0 &&
        r.requesterId !== "u_avery",
    );
    expect(bulkable.length).toBeGreaterThanOrEqual(2);
    // Mixed with r_8f2c, which has an advisory finding: refused as a whole
    const mixed = await client.bulkApprove([...bulkable.map((r) => pick(r.id)), pick("r_8f2c")]);
    expect(mixed.ok).toBe(false);
    const ok = await client.bulkApprove(bulkable.map((r) => pick(r.id)));
    expect(ok.ok && ok.value.approved.length).toBe(bulkable.length);
  });

  it("plays the live script through subscribers", async () => {
    const { client, scheduler } = setup();
    const events: string[] = [];
    client.subscribe((e) => events.push(e.type));
    const stop = client.startLive();
    scheduler.advance(13_000);
    stop();
    expect(events).toContain("fanout.candidate_updated");
    expect(events).toContain("blackboard.noted");
    const b5 = (await client.getRun("r_perf"))?.fanout?.candidates.find((c) => c.id === "b5");
    expect(b5?.status).toBe("passed");
  });

  it("answers a question and resumes the run", async () => {
    const { client } = setup();
    expect((await client.act("r_pm01", { kind: "answer", text: "No, only active ones" })).ok).toBe(
      true,
    );
    expect((await client.getRun("r_pm01"))?.state).toBe("running");
  });

  it("only lets soft_mandatory gates be waived, with a reason, by someone other than the requester", async () => {
    const { client } = setup();
    // avery requested r_477c
    expect(
      (
        await client.act("r_477c", {
          kind: "waive",
          gate: "fail_to_pass",
          reason: "The bug is in config, not code",
        })
      ).ok,
    ).toBe(false);
    client.setActingAs("u_priya");
    expect(
      (await client.act("r_477c", { kind: "waive", gate: "tests", reason: "long enough reason" }))
        .ok,
    ).toBe(false);
    expect(
      (await client.act("r_477c", { kind: "waive", gate: "fail_to_pass", reason: "short" })).ok,
    ).toBe(false);
    expect(
      (
        await client.act("r_477c", {
          kind: "waive",
          gate: "fail_to_pass",
          reason: "The bug is in config, not code",
        })
      ).ok,
    ).toBe(true);
  });
});
