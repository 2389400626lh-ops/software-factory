import { readFileSync } from "node:fs";
import type { LedgerEntry } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { insights, parseJsonl, percentile, summarize } from "../src/index.ts";
import { repoRoot } from "./support.ts";

/**
 * The six example entries (examples/ledger/ledger.jsonl), by hand:
 *
 * | id      | kind     | outcome              | decided by | cost | wall clock | active  | approval latency |
 * | le_8f2c | bugfix   | accepted_untouched   | human      | 2.10 | 10951000   | 840000  | 9900000          |
 * | le_c0p1 | bugfix   | accepted_after_edits | human      | 0    | 3480000    | —       | 2760000          |
 * | le_doc1 | docs     | pending              | none       | 0    | 270000     | —       | —                |
 * | le_rej1 | refactor | rejected             | human      | 1.42 | 630000     | 610000  | 90000            |
 * | le_ren1 | deps     | accepted_untouched   | none (bot) | 0    | 360000     | —       | 90000            |
 * | le_rev1 | perf     | reverted             | human      | 3.05 | 2400000    | 1420000 | 1500000          |
 */
const entries = parseJsonl(readFileSync(`${repoRoot}examples/ledger/ledger.jsonl`, "utf8")).entries;

describe("Insights over the example ledger", () => {
  const all = insights(entries);

  it("counts outcomes, acceptance and reverts", () => {
    expect(all.totals).toMatchObject({
      taskKind: "*",
      runs: 6,
      pending: 1,
      outcomes: {
        pending: 1,
        accepted_untouched: 2,
        accepted_after_edits: 1,
        rejected: 1,
        abandoned: 0,
        reverted: 1,
      },
      landed: 4,
      acceptance: { untouched: 50, afterEdits: 25, reverted: 25 },
      acceptanceRate: 80, // 4 landed of 5 decided
      revertRate: 25, // 1 of 4 landed
    });
  });

  it("prices accepted work with everything spent on decided runs", () => {
    // 2.10 + 1.42 + 3.05 = 6.57 over 3 accepted (the revert does not count as accepted).
    expect(all.totals.costUsd).toBe(6.57);
    expect(all.totals.costPerAcceptedUsd).toBe(2.19);
    expect(all.totals.autonomyPercent).toBe(0); // 4 human decisions, none auto
  });

  it("gives nearest-rank medians and p90s over decided runs", () => {
    expect(all.totals.time).toEqual({
      // 360000, 630000, 2400000, 3480000, 10951000
      wallClockMs: { count: 5, p50: 2400000, p90: 10951000 },
      // 610000, 840000, 1420000
      agentActiveMs: { count: 3, p50: 840000, p90: 1420000 },
      // human decisions only: 90000, 1500000, 2760000, 9900000
      approvalLatencyMs: { count: 4, p50: 1500000, p90: 9900000 },
      humanReviewMs: null,
    });
  });

  it("breaks the numbers down per kind of task", () => {
    expect(all.byKind.map((k) => k.taskKind)).toEqual([
      "bugfix",
      "deps",
      "docs",
      "perf",
      "refactor",
    ]);
    const kind = (name: string) => all.byKind.find((k) => k.taskKind === name);
    expect(kind("bugfix")).toMatchObject({
      runs: 2,
      acceptance: { untouched: 50, afterEdits: 50, reverted: 0 },
      costPerAcceptedUsd: 1.05,
      revertRate: 0,
    });
    expect(kind("docs")).toMatchObject({
      runs: 1,
      pending: 1,
      acceptance: null,
      acceptanceRate: null,
      costPerAcceptedUsd: null,
    });
    expect(kind("perf")).toMatchObject({
      acceptance: { untouched: 0, afterEdits: 0, reverted: 100 },
      revertRate: 100,
      costPerAcceptedUsd: null,
    });
    expect(kind("deps")?.autonomyPercent).toBeNull(); // a bot merged: nobody decided
  });

  it("lists failure fingerprints and flaky tests", () => {
    expect(all.topFingerprints).toEqual([
      {
        gate: "tests",
        fingerprint: "tests:billing/invoice.test.ts:rounds_half_up",
        count: 1,
        runs: 1,
        taskKinds: ["bugfix"],
        lastSeen: "2026-11-20T15:01:00.000Z",
      },
      {
        gate: "tests",
        fingerprint: "tests:export.test.ts:handles_null_customer",
        count: 1,
        runs: 1,
        taskKinds: ["bugfix"],
        lastSeen: "2026-11-23T12:02:46.000Z",
      },
    ]);
    expect(all.flakyTests).toEqual([
      {
        gate: "tests",
        test: "web/e2e/checkout.spec.ts",
        runs: 1,
        lastSeen: "2026-11-20T15:01:00.000Z",
      },
    ]);
  });

  it("filters by a time window on when entries finished", () => {
    const late = insights(entries, { from: "2026-11-21T00:00:00Z" });
    expect(late.totals.runs).toBe(3); // le_8f2c, le_rej1, le_rev1
    expect(late.window).toEqual({ from: "2026-11-21T00:00:00Z" });
    const early = insights(entries, { to: "2026-11-21T00:00:00Z" });
    expect(early.totals.runs).toBe(3);
    expect(
      insights(entries, { from: "2026-11-21T00:00:00Z", to: "2026-11-21T00:00:00Z" }).totals.runs,
    ).toBe(0);
  });
});

describe("Insights on small hand-made sets", () => {
  const entry = (patch: Partial<LedgerEntry> & Pick<LedgerEntry, "outcome">): LedgerEntry => ({
    ...(entries[0] as LedgerEntry),
    gates: [],
    ...patch,
  });

  it("are empty, not zero, with no entries", () => {
    expect(summarize("*", [])).toMatchObject({
      runs: 0,
      acceptance: null,
      acceptanceRate: null,
      revertRate: null,
      costUsd: 0,
      costPerAcceptedUsd: null,
      autonomyPercent: null,
      time: { wallClockMs: { count: 0, p50: null, p90: null }, humanReviewMs: null },
    });
  });

  it("leave pending spend out of cost per accepted outcome, and sum measured review time", () => {
    const rows = [
      entry({
        outcome: {
          value: "accepted_untouched",
          basis: "change_merged",
          edits: 0,
          decidedBy: "auto",
        },
        cost: { usd: 1, byModel: [] },
        time: { wallClockMs: 10, humanReviewMs: 120000 },
      }),
      entry({
        outcome: { value: "abandoned", basis: "run_status", edits: 0, decidedBy: "none" },
        cost: { usd: 2, byModel: [] },
        time: { wallClockMs: 20 },
      }),
      entry({
        outcome: { value: "pending", basis: "none", edits: 0, decidedBy: "none" },
        cost: { usd: 4, byModel: [] },
        time: { wallClockMs: 30, humanReviewMs: 60000 },
      }),
    ];
    const s = summarize("x", rows);
    expect(s.costUsd).toBe(7);
    expect(s.costPerAcceptedUsd).toBe(3); // (1 + 2) / 1
    expect(s.autonomyPercent).toBe(100);
    expect(s.acceptanceRate).toBe(50);
    expect(s.time.humanReviewMs).toBe(180000);
    expect(s.time.wallClockMs).toEqual({ count: 2, p50: 10, p90: 20 });
  });

  it("use the web app's percentile definition", () => {
    expect(percentile([], 50)).toBeNull();
    expect(percentile([5], 90)).toBe(5);
    expect(percentile([4, 1, 3, 2], 50)).toBe(2);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90)).toBe(9);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], 90)).toBe(10);
  });
});
