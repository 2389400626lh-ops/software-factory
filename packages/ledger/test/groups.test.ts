/**
 * Insights by group (P2-44): every entry counts once per group it names, the groups' totals add
 * up, entries that name no group are counted apart, and the result doesn't depend on the order
 * entries come in or on a duplicate copy of one.
 *
 * The entries are synthetic: built with the findings tests' `makeEntry`, following
 * schemas/v1beta1/ledger-entry.schema.json.
 */
import type { LedgerEntry, LedgerOutcomeValue } from "@agentrail/contracts";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { insightsByGroup, mergeEntries, summarize } from "../src/index.ts";
import { makeEntry } from "./findings-ledgers.ts";

const DAY = 86_400_000;
const BASE = Date.parse("2026-11-18T09:00:00.000Z");
const at = (d: number): string => new Date(BASE + d * DAY).toISOString();

const OUTCOMES: LedgerOutcomeValue[] = [
  "accepted_untouched",
  "accepted_after_edits",
  "rejected",
  "abandoned",
  "reverted",
  "pending",
];
const GROUPS = ["platform", "payments", "web", "ops"];

function entry(
  n: number,
  spec: { day: number; outcome: LedgerOutcomeValue; usd: number; groups?: string[] | undefined },
): LedgerEntry {
  const base = makeEntry({
    n: String(n),
    at: at(spec.day),
    outcome: spec.outcome,
    byModel: [{ model: "m", usd: spec.usd }],
  });
  return spec.groups === undefined ? base : { ...base, groups: spec.groups };
}

const entryArb = fc
  .record({
    n: fc.integer({ min: 1, max: 30 }),
    day: fc.integer({ min: 0, max: 6 }),
    outcome: fc.constantFrom(...OUTCOMES),
    usd: fc
      .double({ min: 0, max: 20, noNaN: true, noDefaultInfinity: true })
      .map((x) => Math.round(x * 100) / 100),
    groups: fc.option(fc.uniqueArray(fc.constantFrom(...GROUPS), { maxLength: 3 }), {
      nil: undefined,
    }),
  })
  .map((spec) => entry(spec.n, spec));

const entriesArb = fc.array(entryArb, { maxLength: 25 });

/** The entries the function counts: one per id (the winning copy), with groups de-duplicated. */
const unique = (entries: readonly LedgerEntry[]) => mergeEntries(entries);
const groupsOf = (e: LedgerEntry) => [...new Set(e.groups ?? [])];

describe("insightsByGroup", () => {
  it("counts a run once in each group it names, and the runs without a group apart", () => {
    const entries = [
      entry(1, { day: 1, outcome: "accepted_untouched", usd: 2, groups: ["platform", "web"] }),
      entry(2, { day: 2, outcome: "rejected", usd: 3, groups: ["web"] }),
      entry(3, { day: 3, outcome: "accepted_after_edits", usd: 5 }),
    ];
    const result = insightsByGroup(entries);
    expect(result.groups.map((g) => g.group)).toEqual(["platform", "web"]);
    const [platform, web] = result.groups;
    expect(platform?.insights.runs).toBe(1);
    expect(web?.insights.runs).toBe(2);
    expect(web?.insights.costUsd).toBe(5);
    expect(result.ungrouped).toBe(1);
  });

  it("never counts a group twice for one run, even when the entry names it twice", () => {
    const entries = [
      entry(1, { day: 1, outcome: "accepted_untouched", usd: 1, groups: ["web", "web"] }),
    ];
    const result = insightsByGroup(entries);
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0]?.insights.runs).toBe(1);
  });

  it("is the Insights v0 numbers of each group's entries (summarize)", () => {
    const entries = [
      entry(1, { day: 1, outcome: "accepted_untouched", usd: 2, groups: ["ops"] }),
      entry(2, { day: 2, outcome: "reverted", usd: 4, groups: ["ops"] }),
    ];
    const [ops] = insightsByGroup(entries).groups;
    expect(ops?.insights).toEqual(summarize("ops", entries));
  });

  it("with no entries with groups (solo mode), there are no groups and every run is ungrouped", () => {
    const entries = [entry(1, { day: 1, outcome: "accepted_untouched", usd: 1 })];
    expect(insightsByGroup(entries)).toMatchObject({ groups: [], ungrouped: 1 });
  });

  it("applies the window like insights: from inclusive, to exclusive, on the finish time", () => {
    const entries = [
      entry(1, { day: 1, outcome: "accepted_untouched", usd: 1, groups: ["ops"] }),
      entry(2, { day: 3, outcome: "accepted_untouched", usd: 1, groups: ["ops"] }),
    ];
    const result = insightsByGroup(entries, { from: at(1), to: at(3) });
    expect(result.groups[0]?.insights.runs).toBe(1);
    expect(result.window).toEqual({ from: at(1), to: at(3) });
  });

  it("counts a duplicate copy of one run once", () => {
    const e = entry(1, { day: 1, outcome: "accepted_untouched", usd: 1, groups: ["ops"] });
    expect(insightsByGroup([e, e])).toEqual(insightsByGroup([e]));
  });

  it("sorts its groups by id", () => {
    const entries = [
      entry(1, { day: 1, outcome: "pending", usd: 0, groups: ["web", "ops", "platform"] }),
    ];
    expect(insightsByGroup(entries).groups.map((g) => g.group)).toEqual(["ops", "platform", "web"]);
  });

  describe("properties", () => {
    it("each run counts once per group it names: a group's runs are the runs that name it", () => {
      fc.assert(
        fc.property(entriesArb, (entries) => {
          const result = insightsByGroup(entries);
          for (const { group, insights } of result.groups) {
            const named = unique(entries).filter((e) => groupsOf(e).includes(group));
            expect(insights.runs).toBe(named.length);
          }
        }),
      );
    });

    it("the groups' runs add up to the memberships, and the ungrouped runs are the rest", () => {
      fc.assert(
        fc.property(entriesArb, (entries) => {
          const result = insightsByGroup(entries);
          const runs = unique(entries);
          const memberships = runs.reduce((s, e) => s + groupsOf(e).length, 0);
          const sum = result.groups.reduce((s, g) => s + g.insights.runs, 0);
          expect(sum).toBe(memberships);
          expect(result.ungrouped).toBe(runs.filter((e) => groupsOf(e).length === 0).length);
        }),
      );
    });

    it("the groups' spend adds up to each run's spend times its memberships", () => {
      fc.assert(
        fc.property(entriesArb, (entries) => {
          const result = insightsByGroup(entries);
          const expected = unique(entries).reduce((s, e) => s + e.cost.usd * groupsOf(e).length, 0);
          const total = result.groups.reduce((s, g) => s + g.insights.costUsd, 0);
          expect(total).toBeCloseTo(expected, 4);
        }),
      );
    });

    it("the outcomes of each group add up to its runs", () => {
      fc.assert(
        fc.property(entriesArb, (entries) => {
          for (const { insights } of insightsByGroup(entries).groups) {
            const outcomes = Object.values(insights.outcomes).reduce((s, n) => s + n, 0);
            expect(outcomes).toBe(insights.runs);
          }
        }),
      );
    });

    it("does not depend on the order the entries come in", () => {
      fc.assert(
        fc.property(
          entriesArb,
          fc.array(fc.nat(), { minLength: 1, maxLength: 30 }),
          (entries, keys) => {
            const shuffled = [...entries]
              .map((e, i) => ({ e, k: keys[i % keys.length] ?? 0, i }))
              .sort((a, b) => a.k - b.k || a.i - b.i)
              .map((x) => x.e);
            expect(insightsByGroup(shuffled)).toEqual(insightsByGroup(entries));
          },
        ),
      );
    });

    it("a second copy of every entry changes nothing", () => {
      fc.assert(
        fc.property(entriesArb, (entries) => {
          expect(insightsByGroup([...entries, ...entries])).toEqual(insightsByGroup(entries));
        }),
      );
    });
  });
});
