/**
 * A fanout's branches in the ledger (P2-37): one row per branch beside the run's entry, and a
 * sibling's change never counted as an edit of the change that was kept.
 */
import { type EventEnvelope, validate } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import {
  branchEntriesOf,
  entriesOf,
  initialLedgerState,
  type LedgerState,
  reduceLedger,
} from "../src/index.ts";
import { gitSha, hash, makeLog, startRun } from "./support.ts";

const RUN = "r_fan1";

function fanoutRun() {
  const { emit, events } = makeLog();
  const { runStream } = startRun(emit, { run: RUN });
  const fanout = { id: "generate", attempt: 1 };
  emit("stage.started", runStream, { runId: RUN, stage: fanout, kind: "fanout" });
  emit("fanout.started", runStream, {
    runId: RUN,
    stage: fanout,
    share: "none",
    branches: ["b1", "b2", "b3"].map((b) => ({ branch: b, gitBranch: `factory/${RUN}/${b}` })),
  });
  const speedups: Record<string, number> = { b1: 1.21, b2: 1.34 };
  for (const [i, b] of ["b1", "b2", "b3"].entries()) {
    const stage = { id: "generate", attempt: 1, branch: b };
    const change = hash(`c${i + 1}`);
    emit("stage.started", runStream, {
      runId: RUN,
      stage,
      kind: "agent",
      harness: "claude-code",
      model: "anthropic/claude-sonnet-5-5",
    });
    emit("artifact.recorded", runStream, {
      manifest: {
        hash: change,
        name: "change",
        type: "git/change",
        schemaVersion: 1,
        producedBy: { runId: RUN, stage },
        derivedFrom: [],
        sizeBytes: 0,
        sensitivity: "normal",
        git: { repo: "acme/web", commit: gitSha(i + 1), branch: `factory/${RUN}/${b}` },
        createdAt: "2026-11-02T09:00:00.000Z",
      },
    });
    emit("stage.completed", runStream, {
      runId: RUN,
      stage,
      outcome: "succeeded",
      usage: { costUsd: 0.5 + i, activeMs: 60_000 },
    });
    const passId = `${RUN}:generate.${b}:1:pass1`;
    const ok = b !== "b3";
    emit("gate.pass_started", runStream, {
      runId: RUN,
      stage,
      passId,
      trigger: "submit",
      artifactHash: change,
      gates: ["tests"],
    });
    emit("gate.pass_completed", runStream, {
      runId: RUN,
      stage,
      passId,
      artifactHash: change,
      outcome: ok ? "satisfied" : "failed",
      ...(ok ? {} : { stoppedAt: "tests" }),
    });
    emit("fanout.branch_completed", runStream, {
      runId: RUN,
      stage,
      branch: b,
      outcome: ok ? "candidate" : "disqualified",
      artifactHash: change,
      ...(ok ? { metrics: { "quick_bench.speedup": speedups[b] } } : { disqualifiedBy: "tests" }),
    });
  }
  emit("fanout.selected", runStream, {
    runId: RUN,
    stage: fanout,
    strategy: "best_by",
    objectives: ["quick_bench.speedup"],
    kept: [{ branch: "b2", artifactHash: hash("c2") }],
    dropped: [
      { branch: "b1", reason: "not_selected" },
      { branch: "b3", reason: "disqualified" },
    ],
  });
  // The kept branch's change, the run's now, merged as it is.
  emit("change.resolved", runStream, {
    runId: RUN,
    resolution: "merged",
    headSha: gitSha(2),
    artifactHash: hash("c2"),
    observedVia: "poll",
  });
  emit("run.status_changed", runStream, { runId: RUN, from: "applying", to: "succeeded" });
  return events;
}

const fold = (events: EventEnvelope[]): LedgerState =>
  events.reduce(reduceLedger, initialLedgerState());

describe("fanout branches in the ledger", () => {
  it("are valid catalog events", () => {
    for (const e of fanoutRun()) {
      const r = validate("Event", e);
      expect(r.ok ? [] : r.errors).toEqual([]);
    }
  });

  it("keep one row per branch: its cost, outcome and what selection made of it", () => {
    const state = fold(fanoutRun());
    expect(branchEntriesOf(state)).toEqual([
      {
        runId: RUN,
        stage: "generate",
        attempt: 1,
        branch: "b1",
        outcome: "candidate",
        selection: "not_selected",
        strategy: "best_by",
        agentAttempts: 1,
        usd: 0.5,
        activeMs: 60_000,
        artifactHash: hash("c1"),
        metrics: { "quick_bench.speedup": 1.21 },
      },
      {
        runId: RUN,
        stage: "generate",
        attempt: 1,
        branch: "b2",
        outcome: "candidate",
        selection: "kept",
        strategy: "best_by",
        agentAttempts: 1,
        usd: 1.5,
        activeMs: 60_000,
        artifactHash: hash("c2"),
        metrics: { "quick_bench.speedup": 1.34 },
      },
      {
        runId: RUN,
        stage: "generate",
        attempt: 1,
        branch: "b3",
        outcome: "disqualified",
        selection: "disqualified",
        strategy: "best_by",
        agentAttempts: 1,
        usd: 2.5,
        activeMs: 60_000,
        artifactHash: hash("c3"),
        disqualifiedBy: "tests",
      },
    ]);
  });

  it("count every branch's spend in the run's entry, and no sibling's change as an edit", () => {
    const [entry] = entriesOf(fold(fanoutRun()));
    expect(entry?.cost.usd).toBe(4.5);
    expect(entry?.byStage).toEqual([{ stage: "generate", usd: 4.5, activeMs: 180_000 }]);
    expect(entry?.attempts).toMatchObject({ agent: 3, gatePasses: 3 });
    // b1 passed first and b2 was kept and merged: still untouched, not an edit after b1.
    expect(entry?.outcome).toMatchObject({ value: "accepted_untouched", edits: 0 });
  });

  it("leave a run without a fanout as it was", () => {
    const { emit, events } = makeLog();
    startRun(emit, { run: "r_plain" });
    expect(fold(events).runs.r_plain?.fanouts).toBeUndefined();
    expect(branchEntriesOf(fold(events))).toEqual([]);
  });
});
