import { type EventEnvelope, type LedgerEntry, validate } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import {
  classifyTask,
  entriesOf,
  foldLedger,
  initialLedgerState,
  normalizeKind,
  projectLedger,
  reduceLedger,
} from "../src/index.ts";
import {
  agentStage,
  applyEffect,
  approval,
  exampleEvents,
  gatePass,
  hash,
  makeLog,
  resolve,
  startRun,
  status,
} from "./support.ts";

/** Every built event must be a valid catalog event, or the scenario proves nothing. */
function checked(events: readonly EventEnvelope[]): EventEnvelope[] {
  for (const event of events) {
    const result = validate("Event", event);
    expect(result.ok ? [] : result.errors, `${event.id} ${event.type}`).toEqual([]);
  }
  return [...events];
}

function only(events: readonly EventEnvelope[]): LedgerEntry {
  const entries = projectLedger(checked(events));
  expect(entries).toHaveLength(1);
  const entry = entries[0] as LedgerEntry;
  const result = validate("LedgerEntry", entry);
  expect(result.ok ? [] : result.errors).toEqual([]);
  return entry;
}

const passing = [{ gate: "tests", result: "pass" as const }];
const failing = (fingerprint: string) => [{ gate: "tests", result: "fail" as const, fingerprint }];

/** A verify-only PR: a failing pass, a fix, a satisfied pass. */
function verifiedPr(run = "r_pr1") {
  const log = makeLog();
  const { runStream } = startRun(log.emit, {
    run,
    labels: ["factory:verify", "kind:deps"],
    requester: { kind: "bot", id: "renovate[bot]" },
  });
  gatePass(log.emit, runStream, run, {
    pass: "p1",
    artifact: hash(1),
    gates: failing("tests:lockfile:out_of_date"),
    outcome: "failed",
  });
  gatePass(log.emit, runStream, run, {
    pass: "p2",
    artifact: hash(2),
    gates: passing,
    outcome: "satisfied",
  });
  return { log, runStream, run };
}

describe("the example run (examples/events/run-lifecycle.yaml)", () => {
  const entry = projectLedger(exampleEvents()).find((e) => e.runId === "r_8f2c") as LedgerEntry;

  it("is accepted untouched: the merged hash is the one that first passed", () => {
    expect(entry.outcome).toEqual({
      value: "accepted_untouched",
      basis: "effect_applied",
      eventId: "coord-a:47",
      determinedAt: "2026-11-23T12:02:46.000Z",
      edits: 0,
      decidedBy: "human",
    });
    expect(validate("LedgerEntry", entry).ok).toBe(true);
  });

  it("adds cost by model, joining a resumed attempt to its stage's model", () => {
    // triage 0.04 on haiku; implement attempt 2 (no stage.started of its own) 2.06 on opus.
    expect(entry.cost).toEqual({
      usd: 2.1,
      inputTokens: 417200,
      outputTokens: 10210,
      byModel: [
        { model: "anthropic/claude-haiku-5-5", usd: 0.04, inputTokens: 5200, outputTokens: 410 },
        { model: "anthropic/claude-opus-5-5", usd: 2.06, inputTokens: 412000, outputTokens: 9800 },
      ],
    });
    expect(entry.attempts).toEqual({ agent: 3, gatePasses: 2, retries: 1 });
    expect(entry.source).toEqual({
      kind: "harness",
      harness: "claude-code",
      models: ["anthropic/claude-haiku-5-5", "anthropic/claude-opus-5-5"],
    });
  });

  it("records the failure fingerprint and times", () => {
    const tests = entry.gates.find((g) => g.gate === "tests");
    expect(tests).toMatchObject({
      result: "pass",
      executions: 2,
      failures: 1,
      fingerprints: [{ fingerprint: "tests:export.test.ts:handles_null_customer", count: 1 }],
    });
    // created 09:00:15, merged 12:02:46; approval requested 09:17:38, satisfied 12:02:38.
    expect(entry.time.wallClockMs).toBe((3 * 3600 + 2 * 60 + 31) * 1000);
    expect(entry.time.approvalLatencyMs).toBe((2 * 3600 + 45 * 60) * 1000);
    expect(entry.taskKind).toEqual({ value: "bugfix", basis: "work_item_class" });
  });
});

describe("verify-only outcomes", () => {
  it("are pending while the PR is open, finishing at the last pass", () => {
    const { log } = verifiedPr();
    const entry = only(log.events);
    expect(entry.outcome).toEqual({ value: "pending", basis: "none", edits: 0, decidedBy: "none" });
    expect(entry.verifyOnly).toBe(true);
    expect(entry.finishedAt).toBe(log.events.at(-1)?.occurredAt);
    expect(entry.source).toEqual({ kind: "bot", login: "renovate[bot]" });
    expect(entry.taskKind).toEqual({ value: "deps", basis: "label" });
  });

  it("merged with no push after the passing pass: accepted untouched", () => {
    const { log, runStream, run } = verifiedPr();
    const satisfiedAt = log.at();
    resolve(log.emit, runStream, run, "merged", {
      artifact: hash(2),
      by: { kind: "user", id: "carol" },
      at: satisfiedAt + 600_000,
    });
    const entry = only(log.events);
    expect(entry.outcome).toMatchObject({
      value: "accepted_untouched",
      basis: "change_merged",
      edits: 0,
      decidedBy: "human",
    });
    expect(entry.time.approvalLatencyMs).toBe(600_000);
  });

  it("merged after more pushes: accepted after edits, one per new version", () => {
    const { log, runStream, run } = verifiedPr();
    gatePass(log.emit, runStream, run, {
      pass: "p3",
      artifact: hash(3),
      gates: passing,
      outcome: "satisfied",
    });
    gatePass(log.emit, runStream, run, {
      pass: "p4",
      artifact: hash(4),
      gates: passing,
      outcome: "satisfied",
    });
    resolve(log.emit, runStream, run, "merged", { artifact: hash(4) });
    expect(only(log.events).outcome).toMatchObject({ value: "accepted_after_edits", edits: 2 });
  });

  it("merged at a head no pass saw: an edit", () => {
    const { log, runStream, run } = verifiedPr();
    resolve(log.emit, runStream, run, "merged", { artifact: hash(9) });
    expect(only(log.events).outcome).toMatchObject({ value: "accepted_after_edits", edits: 1 });
  });

  it("a clean rebase that carried approval over is not an edit", () => {
    const { log, runStream, run } = verifiedPr();
    log.emit("approval.carried_over", runStream, {
      runId: run,
      approvalId: "ap_1",
      from: { name: "change", hash: hash(2) },
      to: { name: "change", hash: hash(5) },
      patchId: "abcdef0123456789abcdef0123456789abcdef01",
    });
    gatePass(log.emit, runStream, run, {
      pass: "p3",
      artifact: hash(5),
      gates: passing,
      outcome: "satisfied",
    });
    resolve(log.emit, runStream, run, "merged", { artifact: hash(5) });
    expect(only(log.events).outcome).toMatchObject({ value: "accepted_untouched", edits: 0 });
  });

  it("closed: rejected", () => {
    const { log, runStream, run } = verifiedPr();
    const closed = resolve(log.emit, runStream, run, "closed");
    expect(only(log.events).outcome).toEqual({
      value: "rejected",
      basis: "change_closed",
      eventId: closed.id,
      determinedAt: closed.occurredAt,
      reason: "change_closed",
      edits: 0,
      decidedBy: "human",
    });
  });

  it("closed then reopened and merged: the latest resolution wins", () => {
    const { log, runStream, run } = verifiedPr();
    resolve(log.emit, runStream, run, "closed");
    resolve(log.emit, runStream, run, "merged", { artifact: hash(2) });
    expect(only(log.events).outcome.value).toBe("accepted_untouched");
  });

  it("merged by a bot: nobody approved", () => {
    const { log, runStream, run } = verifiedPr();
    resolve(log.emit, runStream, run, "merged", { by: { kind: "bot", id: "automerge[bot]" } });
    expect(only(log.events).outcome).toMatchObject({ decidedBy: "none" });
  });

  it("merged then reverted: reverted, remembering how it was accepted", () => {
    const { log, runStream, run } = verifiedPr();
    resolve(log.emit, runStream, run, "merged", { artifact: hash(2) });
    const reverted = log.emit("change.reverted", runStream, {
      runId: run,
      revertSha: "1234567890123456789012345678901234567890",
      detectedBy: "observer",
    });
    const entry = only(log.events);
    expect(entry.outcome).toMatchObject({
      value: "reverted",
      basis: "change_reverted",
      eventId: reverted.id,
      acceptedAs: "accepted_untouched",
    });
  });

  it("merged although no pass was satisfied: compared with the last verified version", () => {
    const log = makeLog();
    const { runStream } = startRun(log.emit, { run: "r_x" });
    gatePass(log.emit, runStream, "r_x", {
      pass: "p1",
      artifact: hash(1),
      gates: failing("tests:a"),
      outcome: "failed",
    });
    resolve(log.emit, runStream, "r_x", "merged", { artifact: hash(1) });
    expect(only(log.events).outcome).toMatchObject({ value: "accepted_untouched", edits: 0 });
  });
});

describe("agent run outcomes", () => {
  function agentRun(run = "r_a1") {
    const log = makeLog();
    const { runStream } = startRun(log.emit, { run, class: "bug_fix", labels: ["kind:docs"] });
    status(log.emit, runStream, run, "queued", "running");
    agentStage(log.emit, runStream, run, { usd: 0.5, activeMs: 60_000 });
    gatePass(log.emit, runStream, run, {
      pass: "p1",
      artifact: hash(1),
      trigger: "submit",
      stage: "implement",
      gates: passing,
      outcome: "satisfied",
    });
    return { log, runStream, run };
  }

  it("approved and applied by the effector: accepted untouched", () => {
    const { log, runStream, run } = agentRun();
    approval(log.emit, runStream, run, hash(1), "approve");
    applyEffect(log.emit, runStream, run, hash(1));
    status(log.emit, runStream, run, "verifying_live", "succeeded");
    const entry = only(log.events);
    expect(entry.outcome).toMatchObject({
      value: "accepted_untouched",
      basis: "effect_applied",
      decidedBy: "human",
    });
    expect(entry.taskKind).toEqual({ value: "bug_fix", basis: "work_item_class" });
    expect(entry.verifyOnly).toBeUndefined();
    expect(entry.time.agentActiveMs).toBe(60_000);
  });

  it("an approver's edit: accepted after edits", () => {
    const { log, runStream, run } = agentRun();
    approval(log.emit, runStream, run, hash(1), "edit", { edited: hash(2) });
    applyEffect(log.emit, runStream, run, hash(2));
    status(log.emit, runStream, run, "verifying_live", "succeeded");
    // One edit decision, and the applied hash (2) is not the passing one.
    expect(only(log.events).outcome).toMatchObject({ value: "accepted_after_edits", edits: 2 });
  });

  it("auto-approved: decidedBy auto", () => {
    const { log, runStream, run } = agentRun();
    approval(log.emit, runStream, run, hash(1), "auto");
    applyEffect(log.emit, runStream, run, hash(1));
    status(log.emit, runStream, run, "verifying_live", "succeeded");
    expect(only(log.events).outcome.decidedBy).toBe("auto");
  });

  it("rejected by the approver", () => {
    const { log, runStream, run } = agentRun();
    approval(log.emit, runStream, run, hash(1), "reject", {
      requestedAt: log.at() + 1000,
      decidedAt: log.at() + 61_000,
    });
    status(log.emit, runStream, run, "awaiting_approval", "rejected");
    const entry = only(log.events);
    expect(entry.outcome).toMatchObject({
      value: "rejected",
      basis: "approval",
      reason: "approval_rejected",
      decidedBy: "human",
    });
    expect(entry.time.approvalLatencyMs).toBe(60_000);
  });

  it("an approval that expired as rejected: rejected, but nobody decided", () => {
    const { log, runStream, run } = agentRun();
    log.emit("approval.requested", runStream, {
      runId: run,
      stage: { id: "review", attempt: 1 },
      approvalId: "ap_1",
      policy: "code_owner",
      bindsTo: [{ name: "change", hash: hash(1) }],
      quorum: [{ group: "default", required: 1 }],
    });
    log.emit("approval.expired", runStream, {
      runId: run,
      approvalId: "ap_1",
      outcome: "rejected",
    });
    status(log.emit, runStream, run, "awaiting_approval", "rejected");
    expect(only(log.events).outcome).toMatchObject({
      value: "rejected",
      basis: "approval",
      decidedBy: "none",
    });
  });

  it.each(["failed", "canceled", "expired", "no_op"])("ending %s: abandoned", (end) => {
    const { log, runStream, run } = agentRun();
    status(log.emit, runStream, run, "running", end);
    expect(only(log.events).outcome).toMatchObject({
      value: "abandoned",
      basis: "run_status",
      reason: end,
    });
  });

  it("rolled back: reverted", () => {
    const { log, runStream, run } = agentRun();
    approval(log.emit, runStream, run, hash(1), "approve");
    applyEffect(log.emit, runStream, run, hash(1));
    status(log.emit, runStream, run, "rolling_back", "rolled_back");
    expect(only(log.events).outcome).toMatchObject({
      value: "reverted",
      basis: "run_status",
      acceptedAs: "accepted_untouched",
    });
  });

  it("has no entry while still running", () => {
    const { log } = agentRun();
    expect(projectLedger(checked(log.events))).toEqual([]);
  });

  it("adds spend and active time per stage, over every attempt", () => {
    const { log, runStream, run } = agentRun();
    agentStage(log.emit, runStream, run, { stage: "triage", usd: 0.04, activeMs: 5_000 });
    agentStage(log.emit, runStream, run, { attempt: 2, usd: 0.25 });
    status(log.emit, runStream, run, "running", "failed");
    expect(only(log.events).byStage).toEqual([
      { stage: "implement", usd: 0.75, activeMs: 60_000 },
      { stage: "triage", usd: 0.04, activeMs: 5_000 },
    ]);
  });

  it("a merge that only joined the merge queue isn't applied: the queue's merge decides", () => {
    const { log, runStream, run } = agentRun();
    approval(log.emit, runStream, run, hash(1), "approve");
    applyEffect(log.emit, runStream, run, hash(1), { status: "queued", number: 7 });
    // Only queued: nothing has landed yet.
    expect(foldLedger(checked(log.events)).runs[run]?.applied).toBeUndefined();
    status(log.emit, runStream, run, "blocked", "canceled");
    expect(only(log.events).outcome).toMatchObject({ value: "abandoned", reason: "canceled" });
    // The same queue merging it: accepted, from the observed merge.
    const merged = agentRun("r_a2");
    approval(merged.log.emit, merged.runStream, "r_a2", hash(1), "approve");
    applyEffect(merged.log.emit, merged.runStream, "r_a2", hash(1), { status: "queued" });
    resolve(merged.log.emit, merged.runStream, "r_a2", "merged", { artifact: hash(1) });
    status(merged.log.emit, merged.runStream, "r_a2", "verifying_live", "succeeded");
    expect(only(merged.log.events).outcome).toMatchObject({
      value: "accepted_untouched",
      basis: "change_merged",
    });
  });
});

describe("gates", () => {
  it("record flaky tests, waivers and fingerprint counts", () => {
    const { log, runStream, run } = verifiedPr();
    gatePass(log.emit, runStream, run, {
      pass: "p3",
      artifact: hash(3),
      gates: [
        { gate: "tests", result: "pass", flaky: true, tests: ["b.test.ts", "a.test.ts"] },
        { gate: "diff_limits", result: "fail", fingerprint: "diff:too_big" },
      ],
      outcome: "failed",
    });
    log.emit(
      "gate.waived",
      runStream,
      {
        runId: run,
        stage: { id: "verify", attempt: 1 },
        gate: "diff_limits",
        artifactHash: hash(3),
        enforcement: "soft_mandatory",
        previousResult: "fail",
        reason: "Generated lockfile, reviewed by hand.",
      },
      { actor: { kind: "user", id: "alice" } },
    );
    gatePass(log.emit, runStream, run, {
      pass: "p4",
      artifact: hash(4),
      gates: failing("tests:lockfile:out_of_date"),
      outcome: "failed",
    });
    const entry = only(log.events);
    expect(entry.gates).toEqual([
      {
        gate: "diff_limits",
        kind: "builtin.diff_limits",
        enforcement: "hard_mandatory",
        result: "waived",
        executions: 1,
        failures: 1,
        fingerprints: [{ fingerprint: "diff:too_big", count: 1 }],
        flaky: false,
      },
      {
        gate: "tests",
        kind: "command",
        enforcement: "hard_mandatory",
        result: "fail",
        executions: 4,
        failures: 2,
        fingerprints: [{ fingerprint: "tests:lockfile:out_of_date", count: 2 }],
        flaky: true,
        flakyTests: ["a.test.ts", "b.test.ts"],
      },
    ]);
  });
});

describe("the reducer", () => {
  it("returns the same state for events it ignores", () => {
    const state = foldLedger(verifiedPr().log.events);
    const lease = { ...(exampleEvents()[3] as EventEnvelope) };
    expect(lease.type).toBe("lease.granted");
    expect(reduceLedger(state, lease)).toBe(state);
    expect(
      reduceLedger(state, { ...lease, type: "gate.pass_started", payload: { runId: "r_unknown" } }),
    ).toBe(state);
  });

  it("never mutates its input", () => {
    const events = verifiedPr().log.events;
    const before = foldLedger(events.slice(0, 4));
    const snapshot = structuredClone(before);
    foldLedger(events.slice(4), before);
    expect(before).toEqual(snapshot);
  });

  it("ignores a newer typeVersion it does not understand", () => {
    const [first] = verifiedPr().log.events;
    const state = initialLedgerState();
    expect(reduceLedger(state, { ...(first as EventEnvelope), typeVersion: 2 })).toBe(state);
  });

  it("is safe with keys that name Object.prototype members", () => {
    const log = makeLog();
    const { runStream } = startRun(log.emit, { run: "r_p" });
    gatePass(log.emit, runStream, "r_p", {
      pass: "p1",
      artifact: hash(1),
      gates: [{ gate: "constructor", result: "fail", fingerprint: "__proto__" }],
      outcome: "failed",
    });
    status(log.emit, runStream, "r_p", "verifying", "failed");
    const entry = only(log.events);
    expect(entry.gates[0]?.fingerprints).toEqual([{ fingerprint: "__proto__", count: 1 }]);
    expect(JSON.parse(JSON.stringify(foldLedger(log.events)))).toEqual(foldLedger(log.events));
  });

  it("stamps the provenance it is given", () => {
    const { log, runStream, run } = verifiedPr();
    resolve(log.emit, runStream, run, "merged");
    const [entry] = entriesOf(foldLedger(log.events), {
      provenance: {
        kind: "github_action",
        repo: "acme/web",
        workflowRunId: 4242,
        workflowRunAttempt: 1,
      },
    });
    expect(entry?.provenance).toEqual({
      kind: "github_action",
      repo: "acme/web",
      workflowRunId: 4242,
      workflowRunAttempt: 1,
      node: "n1",
    });
    expect(validate("LedgerEntry", entry).ok).toBe(true);
  });
});

describe("task kinds", () => {
  it("prefer the class, then kind: labels, then known labels", () => {
    expect(classifyTask({ class: "docs", labels: ["kind:deps"] })).toEqual({
      value: "docs",
      basis: "work_item_class",
    });
    expect(classifyTask({ labels: ["bug", "kind/Perf"] })).toEqual({
      value: "perf",
      basis: "label",
    });
    expect(classifyTask({ labels: ["Dependencies"] })).toEqual({ value: "deps", basis: "label" });
    expect(classifyTask({ labels: ["factory", "constructor"] })).toEqual({
      value: "unclassified",
      basis: "unclassified",
    });
  });

  it("normalize to a valid kind or nothing", () => {
    expect(normalizeKind("  Bug-Fix ")).toBe("bug_fix");
    expect(normalizeKind("123")).toBeUndefined();
    expect(normalizeKind("!!")).toBeUndefined();
  });
});
