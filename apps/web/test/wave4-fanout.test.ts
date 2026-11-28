/**
 * Wave 4 (P2-43), the fanout view, and Wave 3's carried item: a fanout branch's events and
 * artifacts (`stage.branch`) are the branch's, never the run's current artifacts, plan, sandbox or
 * transcript. Also: the Wave 4 demo runs are valid v1beta1.
 */
import { validate } from "@agentrail/contracts";
import { createElement } from "react";
import { describe, expect, it } from "vitest";
import { splitBranchArtifacts, stageRunsOf, toRunDetail } from "../src/data/contract-map.ts";
import { createDemoBackend } from "../src/data/demo/backend.ts";
import { demoRuns, type Log, OWNER, phase2Runs, REQUESTER } from "../src/data/demo/scenarios.ts";
import { FANOUT_RUN, wave4Runs } from "../src/data/demo/wave4.ts";
import { createFixtureClient } from "../src/data/fixture-client.ts";
import { planVersions } from "../src/model/decisions.ts";
import { attemptKey, attemptTranscripts } from "../src/model/transcript.ts";
import { FanoutTab } from "../src/screens/run/FanoutTab.tsx";
import { manualScheduler, NOW } from "./helpers.ts";
import { renderWithin, textOf } from "./wave4-render.ts";

const backend = () => {
  const log: Log = { next: 1 };
  return createDemoBackend({
    now: () => NOW,
    log,
    runs: [...demoRuns(NOW, log), ...phase2Runs(NOW, log), ...wave4Runs(NOW, log)],
  });
};

const expectValid = (kind: Parameters<typeof validate>[0], doc: unknown) => {
  const r = validate(kind, doc);
  if (!r.ok) throw new Error(`${kind}: ${JSON.stringify(r.errors.slice(0, 3))}`);
};

describe("the Wave 4 demo runs", () => {
  it("are valid v1beta1: summaries, events, work items and Inbox rows", () => {
    const b = backend();
    const ids = wave4Runs(NOW, { next: 1 }).map((r) => r.run.id);
    expect(ids).toEqual(["r_a21", "r_a22", "r_a23", "r_a24", "r_a25", "r_a26", "r_a27"]);
    for (const id of ids) {
      const d = b.detail(id, OWNER);
      if (!d) throw new Error(`no ${id}`);
      expectValid("RunSummary", d.run);
      for (const e of d.events) expectValid("Event", e);
      if (d.workItem) expectValid("WorkItem", d.workItem);
    }
    for (const viewer of [OWNER, REQUESTER])
      for (const i of b.inbox(viewer)) expectValid("InboxItem", i);
  });

  it("a run waiting on its dependencies isn't an Inbox row: it needs nobody", () => {
    const rows = backend().inbox(OWNER);
    expect(rows.some((i) => i.run.id === "r_a26" || i.run.id === "r_a27")).toBe(false);
    // The run refused at admission is: an admin can start it over budget
    expect(rows.some((i) => i.run.id === "r_a23")).toBe(true);
  });
});

describe("Wave 3's carried item: branch events kept out of a run's current artifacts", () => {
  const detail = () => {
    const d = backend().detail(FANOUT_RUN, OWNER);
    if (!d) throw new Error("no fanout run");
    return d;
  };

  it("splits a branch's artifacts from the run's own", () => {
    const d = detail();
    const { own, branches } = splitBranchArtifacts(d.artifacts ?? []);
    expect(own.map((a) => a.name)).toEqual(["triage"]);
    expect(branches.map((a) => `${a.stage.branch}:${a.name}`)).toEqual([
      "b1:spec",
      "b1:change",
      "b2:change",
    ]);
    const run = toRunDetail(d);
    expect(run.artifactViews?.map((a) => a.name)).toEqual(["triage"]);
    expect(run.branchArtifacts).toHaveLength(3);
  });

  it("a branch's spec is never the run's plan", () => {
    const run = toRunDetail(detail());
    // Before the fix, b1's text/spec was the run's current plan, with "Read the plan" on it
    expect(planVersions(run).current).toBeUndefined();
    expect(planVersions(run).all).toEqual([]);
  });

  it("each branch's attempt is its own: none overwrites another's state or spend", () => {
    const runs = stageRunsOf(detail().events);
    const impl = runs.filter((r) => r.stageId === "implement");
    expect(impl.map((r) => `${r.branch}:${r.state}`)).toEqual([
      "b1:succeeded",
      "b2:succeeded",
      "b3:running",
    ]);
    expect(impl.map((r) => r.costUsd)).toEqual([0.82, 0.97, undefined]);
    expect(impl.map((r) => r.worker)).toEqual(["mini-1", "mini-2", "laptop-avery"]);
    expect(new Set(impl.map(attemptKey)).size).toBe(3);
  });

  it("the run's sandbox is never a branch's", () => {
    const run = toRunDetail(detail());
    expect(run.sandbox?.lease).toBe("lease_a21_triage_1");
    expect(run.sandbox?.lease).not.toMatch(/_b\d$/);
  });

  it("each branch keeps its own transcript", () => {
    const run = toRunDetail(detail());
    const rows = attemptTranscripts(run.stageTranscripts ?? [], run.stageRuns);
    const branchRows = rows.filter((r) => r.branch);
    expect(branchRows.map((r) => `${r.branch}:${r.hash ? "has" : "none"}`)).toEqual([
      "b1:has",
      "b2:has",
      "b3:none",
    ]);
  });

  it("maps a fanout without a score as branches, not a perf search", () => {
    const run = toRunDetail(detail());
    expect(run.fanout).toMatchObject({ kind: "branches", stageId: "implement", share: "none" });
    expect(run.fanout?.candidates.map((c) => c.status)).toEqual(["passed", "passed", "running"]);
  });

  it("the Fanout tab shows each branch with what it produced, as candidates", async () => {
    const client = createFixtureClient({ team: true, scheduler: manualScheduler() });
    const run = await client.getRun(FANOUT_RUN);
    if (!run) throw new Error("no fanout run in the team demo");
    const html = await renderWithin(client, () => createElement(FanoutTab, { run }));
    expect(html).toContain('data-fanout-kind="branches"');
    for (const b of ["b1", "b2", "b3"]) expect(html).toContain(`data-branch="${b}"`);
    expect(html).toContain("data-branch-artifacts");
    expect(textOf(html)).toContain("refs/heads/factory/r_a21/b1");
    expect(textOf(html)).toContain("A branch's work is a candidate");
    // The perf search's demo-only controls aren't offered on a real fanout
    expect(textOf(html)).not.toContain("Stop search");
  });
});
