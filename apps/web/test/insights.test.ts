import type { LedgerEntry, LedgerOutcomeValue } from "@agentrail/contracts";
import { validate } from "@agentrail/contracts";
import * as ledgerPackage from "@agentrail/ledger";
import { describe, expect, it } from "vitest";
import { generateFixtures } from "../src/data/fixtures.ts";
import {
  insights,
  insightsView,
  ledgerNow,
  OUTCOME_LABEL,
  pctChange,
  series,
  toMinutes,
  weeklyTotals,
  weeksCovered,
  weekWindows,
} from "../src/model/insights.ts";
import { exampleLedger } from "./contract-fixtures.ts";

const NOW = Date.parse("2026-11-24T12:00:00.000Z");
const DAY = 24 * 3600_000;
const iso = (ms: number) => new Date(ms).toISOString();

/** A ledger entry finishing `daysAgo` days before NOW, valid against the schema. */
function entry(
  n: number,
  daysAgo: number,
  value: LedgerOutcomeValue,
  over: {
    usd?: number;
    kind?: string;
    decidedBy?: "human" | "auto" | "none";
    latencyMin?: number;
  } = {},
): LedgerEntry {
  const at = iso(NOW - daysAgo * DAY);
  return {
    id: `le_t${n}`,
    version: 3,
    runId: `r_t${n}`,
    workItem: { id: `w_t${n}`, title: `Task ${n}` },
    workflow: { name: "verify.pull-request", version: 1, digest: `sha256:${"a".repeat(64)}` },
    taskKind: { value: over.kind ?? "bugfix", basis: "label" },
    source: { kind: "bot", login: "claude-code" },
    verifyOnly: true,
    outcome: {
      value,
      basis:
        value === "pending" ? "none" : value === "rejected" ? "change_closed" : "change_merged",
      edits: value === "accepted_after_edits" ? 1 : 0,
      decidedBy: value === "pending" ? "none" : (over.decidedBy ?? "human"),
    },
    gates: [],
    attempts: { agent: 0, gatePasses: 1, retries: 0 },
    cost: { usd: over.usd ?? 0.1, byModel: [] },
    time: {
      wallClockMs: 3_600_000,
      ...(over.latencyMin === undefined ? {} : { approvalLatencyMs: over.latencyMin * 60_000 }),
    },
    createdAt: iso(NOW - daysAgo * DAY - 3_600_000),
    finishedAt: at,
    updatedAt: at,
    provenance: { kind: "coordinator", node: "demo" },
  };
}

describe("the Insights model uses @agentrail/ledger's functions", () => {
  it("re-exports the ledger's own insights(), not a copy", () => {
    expect(insights).toBe(ledgerPackage.insights);
  });

  it("speaks the ledger's outcome names (P1-04 mapping), one label each", () => {
    // merged_untouched → accepted_untouched, closed → rejected, no_op → abandoned, + pending.
    expect(Object.keys(OUTCOME_LABEL).sort()).toEqual(
      [
        "abandoned",
        "accepted_after_edits",
        "accepted_untouched",
        "pending",
        "rejected",
        "reverted",
      ].sort(),
    );
  });

  it("converts milliseconds to minutes only for display", () => {
    expect(toMinutes(90 * 60_000)).toBe(90);
    expect(toMinutes(null)).toBeNull();
  });
});

describe("weeks", () => {
  it("are seven-day windows ending at now, oldest first, labelled from this week back", () => {
    const w = weekWindows(NOW, 3);
    expect(w.map((x) => x.label)).toEqual(["2 wk ago", "1 wk ago", "this week"]);
    expect(w.at(-1)).toEqual({ label: "this week", from: iso(NOW - 7 * DAY), to: iso(NOW) });
    expect(w[0]?.to).toBe(w[1]?.from);
  });

  it("cover back to the oldest entry, capped", () => {
    expect(weeksCovered([entry(1, 1, "pending")], NOW)).toBe(1);
    expect(weeksCovered([entry(1, 1, "pending"), entry(2, 20, "rejected")], NOW)).toBe(3);
    expect(weeksCovered([entry(1, 100, "rejected")], NOW, 8)).toBe(8);
    expect(weeksCovered([], NOW)).toBe(1);
  });

  it("leave a week with no entries as a gap, not a zero", () => {
    const totals = weeklyTotals([entry(1, 1, "accepted_untouched")], weekWindows(NOW, 2));
    expect(totals[0]).toBeNull();
    expect(totals[1]?.runs).toBe(1);
    expect(series(totals, (k) => k.runs)).toEqual([null, 1]);
  });

  it("end just after the newest entry when the clock is behind it", () => {
    const entries = [entry(1, -1, "pending")];
    expect(ledgerNow(entries, NOW)).toBe(NOW + DAY + 1);
    expect(ledgerNow([entry(1, 2, "pending")], NOW)).toBe(NOW);
    expect(ledgerNow([], NOW)).toBe(NOW);
  });
});

describe("insightsView", () => {
  const entries = [
    entry(1, 1, "accepted_untouched", { usd: 0.2, latencyMin: 30 }),
    entry(2, 2, "accepted_after_edits", { usd: 0.4, latencyMin: 90 }),
    entry(3, 3, "rejected", { usd: 0.6, kind: "deps" }),
    entry(4, 4, "pending", { usd: 0.3 }),
    entry(5, 9, "reverted", { usd: 1, kind: "deps", latencyMin: 10 }),
    entry(6, 10, "accepted_untouched", { usd: 0.5, decidedBy: "auto" }),
  ];

  it("is the ledger's numbers for this week, the whole span and each week", () => {
    const view = insightsView(entries, NOW);
    expect(view.windows).toHaveLength(2);
    const thisWeek = ledgerPackage.insights(entries, {
      from: iso(NOW - 7 * DAY),
      to: iso(NOW),
    }).totals;
    expect(view.current).toEqual(thisWeek);
    expect(view.weekly.at(-1)).toEqual(thisWeek);
    expect(view.span).toEqual(
      ledgerPackage.insights(entries, { from: iso(NOW - 14 * DAY), to: iso(NOW) }),
    );
    // This week: two accepted, one rejected, one pending; all spend decided ÷ accepted.
    expect(view.current.outcomes).toMatchObject({
      accepted_untouched: 1,
      accepted_after_edits: 1,
      rejected: 1,
      pending: 1,
    });
    expect(view.current.costPerAcceptedUsd).toBeCloseTo((0.2 + 0.4 + 0.6) / 2);
    expect(view.current.costUsd).toBeCloseTo(1.5);
    // Latency in ms, p50 by nearest rank over people's decisions.
    expect(view.current.time.approvalLatencyMs.p50).toBe(30 * 60_000);
    // Last week: one reverted, one auto-approved.
    expect(view.weekly[0]?.outcomes.reverted).toBe(1);
    expect(view.weekly[0]?.autonomyPercent).toBe(50);
    expect(view.span.byKind.map((k) => k.taskKind)).toEqual(["bugfix", "deps"]);
  });

  it("percent change compares the last two weeks", () => {
    expect(pctChange([2, 3])).toBe(50);
    expect(pctChange([null, 3])).toBeUndefined();
    expect(pctChange([0, 3])).toBeUndefined();
  });
});

describe("the fixture ledger", () => {
  const fixtures = generateFixtures({ now: NOW });

  it("is valid LedgerEntry documents, sorted by id, as GET ledger serves them", () => {
    expect(fixtures.ledger.length).toBeGreaterThan(100);
    for (const e of fixtures.ledger) {
      const r = validate("LedgerEntry", e);
      expect(r.ok ? [] : r.errors, e.id).toEqual([]);
    }
    const ids = fixtures.ledger.map((e) => e.id);
    expect(ids).toEqual([...ids].sort());
  });

  it("spans eight weeks ending at the fixtures' now, with fingerprints and flaky tests", () => {
    expect(weeksCovered(fixtures.ledger, NOW)).toBe(8);
    const view = insightsView(fixtures.ledger, NOW);
    expect(view.weekly.every((w) => w !== null)).toBe(true);
    expect(view.span.topFingerprints.length).toBeGreaterThan(0);
    expect(view.span.flakyTests.length).toBeGreaterThan(0);
    expect(view.current.autonomyPercent).not.toBeNull();
  });

  it("the example ledger file is valid too (the HTTP client tests serve it)", () => {
    for (const e of exampleLedger) expect(validate("LedgerEntry", e).ok, e.id).toBe(true);
  });
});
