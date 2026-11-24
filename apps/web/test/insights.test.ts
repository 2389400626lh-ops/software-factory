import { describe, expect, it } from "vitest";
import {
  acceptance,
  approvalLatency,
  autonomyPercent,
  costPerAccepted,
  costPerAcceptedByKind,
  type LedgerOutcome,
  percentile,
  weekly,
} from "../src/model/insights.ts";

const row = (over: Partial<LedgerOutcome>): LedgerOutcome => ({
  runId: "x",
  template: "dev.issue-to-pr",
  taskKind: "bugfix",
  week: 1,
  costUsd: 1,
  outcome: "merged_untouched",
  approvedBy: "human",
  approvalLatencyMin: 10,
  reviewMinutes: 5,
  ...over,
});

describe("insights", () => {
  it("cost per accepted outcome includes the spend on work that didn't land", () => {
    const rows = [
      row({ costUsd: 2 }),
      row({ costUsd: 4, outcome: "closed" }),
      row({ costUsd: 3, outcome: "merged_after_edits" }),
    ];
    expect(costPerAccepted(rows)).toBe(4.5);
    expect(costPerAccepted([row({ outcome: "closed" })])).toBeNull();
  });

  it("splits by task kind", () => {
    const rows = [row({ taskKind: "deps", costUsd: 1 }), row({ taskKind: "bugfix", costUsd: 3 })];
    expect(costPerAcceptedByKind(rows)).toEqual([
      { kind: "bugfix", value: 3, runs: 1 },
      { kind: "deps", value: 1, runs: 1 },
    ]);
  });

  it("autonomy is the share of decisions auto mode made", () => {
    expect(
      autonomyPercent([row({ approvedBy: "auto" }), row({}), row({}), row({ approvedBy: "none" })]),
    ).toBeCloseTo(100 / 3);
    expect(autonomyPercent([])).toBeNull();
  });

  it("approval latency uses human decisions only", () => {
    const rows = [10, 20, 30, 40, 100].map((m) => row({ approvalLatencyMin: m }));
    expect(approvalLatency([...rows, row({ approvedBy: "auto", approvalLatencyMin: 0 })])).toEqual({
      p50: 30,
      p90: 100,
    });
    expect(percentile([], 50)).toBeNull();
  });

  it("acceptance rates add up over landed work", () => {
    const a = acceptance([
      row({}),
      row({ outcome: "merged_after_edits" }),
      row({ outcome: "reverted" }),
      row({ outcome: "closed" }),
    ]);
    expect(a && a.untouched + a.afterEdits + a.reverted).toBeCloseTo(100);
  });

  it("weekly leaves empty weeks as gaps", () => {
    expect(weekly([row({ week: 1 })], [1, 2], (r) => r.length)).toEqual([1, null]);
  });
});
