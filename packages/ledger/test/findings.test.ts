/**
 * The findings report (P2-11): golden Markdown and JSON, the runs behind each finding, thresholds
 * at their boundaries, the empty report and deterministic order.
 *
 * Golden files are in test/findings-golden/. Regenerate them with `UPDATE_GOLDEN=1 bun run test`,
 * then read the diff.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { LedgerEntry } from "@agentrail/contracts";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  entryTime,
  exportJsonl,
  type FindingsReport,
  mineFindings,
  parseJsonl,
  peakInSpan,
  projectLedger,
  renderFindingsJson,
  renderFindingsMarkdown,
  topFingerprints,
} from "../src/index.ts";
import { type EntrySpec, makeEntry, tests, WEEK, weekLedger } from "./findings-ledgers.ts";
import { interleave, scenario, streamsOf } from "./scenarios.ts";
import { repoRoot } from "./support.ts";

const golden = join(import.meta.dirname, "findings-golden");
const update = process.env.UPDATE_GOLDEN === "1";

function check(name: string, actual: string) {
  const file = join(golden, name);
  if (update) {
    writeFileSync(file, actual);
    return;
  }
  expect(existsSync(file), `missing golden file ${file}; run with UPDATE_GOLDEN=1`).toBe(true);
  expect(actual).toBe(normalized(name, readFileSync(file, "utf8")));
}

/**
 * A golden file as the renderer writes it. Biome formats the JSON ones (it puts short arrays on
 * one line), so they are compared by content and key order: re-serialized as the renderer does.
 */
const normalized = (name: string, text: string): string =>
  name.endsWith(".json") ? `${JSON.stringify(JSON.parse(text), null, 2)}\n` : text;

const example = parseJsonl(readFileSync(`${repoRoot}examples/ledger/ledger.jsonl`, "utf8")).entries;
/** The week before 2026-11-25, which holds every example entry. */
const EXAMPLE_WEEK = { from: "2026-11-18T00:00:00.000Z", to: "2026-11-25T00:00:00.000Z" };
/** Thresholds low enough that the six example entries trip every kind they can. */
const SENSITIVE = {
  repeatedFailure: { count: 1 },
  flakyTest: { runs: 1 },
  editedBeforeMerge: { runs: 1, percent: 1 },
  costPerAccepted: { usd: 1, minRuns: 1 },
  judgeDisagreement: { runs: 1 },
  reverted: { runs: 1 },
};

const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

/** Checks every run a finding lists against the entries it was mined from. */
function expectRunsBehind(report: FindingsReport, entries: readonly LedgerEntry[]) {
  const byRun = new Map(entries.map((e) => [e.runId, e]));
  for (const f of report.findings) {
    expect(f.runs.length, f.id).toBeGreaterThan(0);
    expect(new Set(f.runs.map((r) => r.runId)).size, f.id).toBe(f.runs.length);
    for (const r of f.runs) {
      const entry = byRun.get(r.runId);
      expect(entry, `${f.id}: ${r.runId}`).toBeDefined();
      const e = entry as LedgerEntry;
      expect(r.entryId).toBe(e.id);
      expect(r.at).toBe(entryTime(e));
      expect(r.outcome).toBe(e.outcome.value);
      expect(Date.parse(r.at)).toBeGreaterThanOrEqual(Date.parse(report.window.from));
      expect(Date.parse(r.at)).toBeLessThan(Date.parse(report.window.to));
      if (f.subject.fingerprint !== undefined)
        expect(
          e.gates.some(
            (g) =>
              g.gate === f.subject.gate &&
              g.fingerprints.some((x) => x.fingerprint === f.subject.fingerprint),
          ),
        ).toBe(true);
      if (f.subject.taskKind !== undefined) expect(e.taskKind.value).toBe(f.subject.taskKind);
    }
    const ats = f.runs.map((r) => Date.parse(r.at));
    expect([...ats].sort((a, b) => a - b)).toEqual(ats);
    expect(f.firstSeen).toBe(f.runs[0]?.at);
    expect(f.lastSeen).toBe(f.runs[f.runs.length - 1]?.at);
  }
}

describe("golden reports", () => {
  it("the example ledger, default thresholds: only the revert trips", () => {
    const report = mineFindings(example, EXAMPLE_WEEK);
    expect(report.entries).toBe(6);
    expect(report.findings.map((f) => f.id)).toEqual(["reverted/acme%2Fweb/perf"]);
    check("example.md", renderFindingsMarkdown(report));
    check("example.json", renderFindingsJson(report));
  });

  it("the example ledger, sensitive thresholds", () => {
    const report = mineFindings(example, EXAMPLE_WEEK, SENSITIVE);
    expect(report.findings.map((f) => f.kind)).toEqual([
      "repeated_failure",
      "repeated_failure",
      "flaky_test",
      "edited_before_merge",
      "costly_outcomes", // opus: $5.11 for one accepted run (the revert isn't accepted)
      "costly_outcomes", // gpt-6.2-sol: $1.42 with none accepted; haiku's $0.04 stays under $1
      "judge_disagreement",
      "reverted",
    ]);
    check("example-sensitive.md", renderFindingsMarkdown(report));
    check("example-sensitive.json", renderFindingsJson(report));
  });

  it("a generated week trips each kind once and misses each near threshold", () => {
    const entries = weekLedger();
    // The generated entries are well-formed ledger entries.
    const parsed = parseJsonl(exportJsonl(entries));
    expect(parsed.problems).toEqual([]);
    expect(parsed.entries).toHaveLength(entries.length);

    const report = mineFindings(parsed.entries, WEEK);
    expect(report.entries).toBe(entries.length - 1);
    expect(report.findings.map((f) => f.id)).toEqual([
      "repeated_failure/tests/tests%3Aapi.test.ts%3Atimes_out",
      "flaky_test/tests/e2e%2Fcheckout.spec.ts",
      "edited_before_merge/docs",
      "costly_outcomes/openai%2Fgpt-6.2-sol",
      "judge_disagreement/ai_review",
      "reverted/acme%2Fapi/perf",
    ]);
    check("week.md", renderFindingsMarkdown(report));
    check("week.json", renderFindingsJson(report));
  });
});

describe("each finding lists the runs behind it", () => {
  it("in every golden report", () => {
    expectRunsBehind(mineFindings(example, EXAMPLE_WEEK), example);
    expectRunsBehind(mineFindings(example, EXAMPLE_WEEK, SENSITIVE), example);
    expectRunsBehind(mineFindings(weekLedger(), WEEK), weekLedger());
  });

  it("names exactly the runs that carry the signal", () => {
    const report = mineFindings(weekLedger(), WEEK);
    const runs = (id: string) =>
      report.findings.find((f) => f.id.startsWith(id))?.runs.map((r) => r.runId);
    expect(runs("repeated_failure")).toEqual(["r_a1", "r_a2", "r_a3", "r_a4"]);
    expect(runs("flaky_test")).toEqual(["r_f1", "r_f2", "r_f3"]);
    expect(runs("edited_before_merge")).toEqual(["r_d1", "r_d2", "r_d3"]);
    expect(runs("costly_outcomes")).toEqual(["r_c1", "r_c2", "r_c3"]);
    // a1, a2, j1 failed and were accepted; a3 passed and was rejected.
    expect(runs("judge_disagreement")).toEqual(["r_a1", "r_a2", "r_a3", "r_j1"]);
    expect(runs("reverted")).toEqual(["r_r1", "r_r2"]);
  });

  it("lists every run in JSON and at most 20 in Markdown", () => {
    const entries = Array.from({ length: 25 }, (_, i) =>
      makeEntry({
        n: `m${String(i).padStart(2, "0")}`,
        at: iso(Date.parse(WEEK.from) + i * 3_600_000),
        outcome: "reverted",
      }),
    );
    const report = mineFindings(entries, WEEK);
    expect(report.findings[0]?.runs).toHaveLength(25);
    const md = renderFindingsMarkdown(report);
    expect(md).toContain("`r_m19`");
    expect(md).not.toContain("`r_m20`");
    expect(md).toContain("and 5 more (the JSON report lists them all)");
  });
});

describe("the repeated-failure threshold: five times in seven days", () => {
  const start = Date.parse("2026-11-01T00:00:00.000Z");
  const window = { from: iso(start), to: iso(start + 30 * DAY) };
  const fp = "tests:a.test.ts:flaky_clock";
  /** One run per offset, each carrying the fingerprint once. */
  const ledger = (offsets: number[]) =>
    offsets.map((ms, i) =>
      makeEntry({ n: `t${i}`, at: iso(start + ms), gates: [tests([[fp, 1]])] }),
    );
  const trips = (offsets: number[]) =>
    mineFindings(ledger(offsets), window).findings.some((f) => f.kind === "repeated_failure");

  it("trips at five, not four", () => {
    expect(trips([0, DAY, 2 * DAY, 3 * DAY])).toBe(false);
    expect(trips([0, DAY, 2 * DAY, 3 * DAY, 4 * DAY])).toBe(true);
  });

  it("trips when the five fall within seven days, not when they span exactly seven", () => {
    expect(trips([0, DAY, 2 * DAY, 3 * DAY, 7 * DAY - 1])).toBe(true);
    expect(trips([0, DAY, 2 * DAY, 3 * DAY, 7 * DAY])).toBe(false);
  });

  it("counts a fingerprint's occurrences, not just the runs carrying it", () => {
    const entries = [
      makeEntry({ n: "x1", at: iso(start), gates: [tests([[fp, 3]])] }),
      makeEntry({ n: "x2", at: iso(start + DAY), gates: [tests([[fp, 1]])] }),
    ];
    expect(mineFindings(entries, window).findings).toEqual([]);
    entries.push(makeEntry({ n: "x3", at: iso(start + 2 * DAY), gates: [tests([[fp, 1]])] }));
    const [f] = mineFindings(entries, window).findings;
    expect(f).toMatchObject({ count: 5, measures: { occurrences: 5, runs: 3 } });
  });

  it("includes the window's start and excludes its end", () => {
    const offsets = [0, DAY, 2 * DAY, 3 * DAY, 4 * DAY];
    const entries = ledger(offsets);
    const at = (from: number, to: number) =>
      mineFindings(entries, { from: iso(start + from), to: iso(start + to) }).findings.length;
    expect(at(0, 4 * DAY + 1)).toBe(1);
    expect(at(0, 4 * DAY)).toBe(0);
    expect(at(1, 5 * DAY)).toBe(0);
  });

  it("takes other thresholds", () => {
    const offsets = [0, 2 * DAY, 4 * DAY];
    const entries = ledger(offsets);
    const report = (count: number, withinDays: number) =>
      mineFindings(entries, window, { repeatedFailure: { count, withinDays } }).findings.length;
    expect(report(3, 7)).toBe(1);
    expect(report(3, 4)).toBe(0);
    expect(report(2, 4)).toBe(1);
  });

  it("peakInSpan is the largest sum in any half-open span", () => {
    const at = (...ms: number[]) => ms.map((m) => ({ ms: m, count: 1 }));
    expect(peakInSpan([], 10)).toBe(0);
    expect(peakInSpan(at(0, 5, 10), 10)).toBe(2);
    expect(peakInSpan(at(0, 5, 9), 10)).toBe(3);
    expect(peakInSpan(at(10, 0, 5), 10)).toBe(2);
    expect(peakInSpan(at(0, 0, 0), 0)).toBe(0);
  });
});

describe("the other thresholds at their boundaries", () => {
  const at = (h: number) => iso(Date.parse(WEEK.from) + h * 3_600_000);
  const kinds = (entries: LedgerEntry[]) => mineFindings(entries, WEEK).findings.map((f) => f.kind);

  it("edited before merge needs both the count and the share", () => {
    const edited = [1, 2, 3].map((i) =>
      makeEntry({ n: `e${i}`, at: at(i), outcome: "accepted_after_edits" }),
    );
    const clean = (k: number) =>
      Array.from({ length: k }, (_, i) => makeEntry({ n: `u${i}`, at: at(10 + i) }));
    expect(kinds([...edited, ...clean(3)])).toEqual(["edited_before_merge"]); // 3 of 6: 50%
    expect(kinds([...edited, ...clean(4)])).toEqual([]); // 3 of 7: under 50%
    expect(kinds([...edited.slice(0, 2)])).toEqual([]); // 2 runs: under 3
  });

  it("cost per accepted run needs the decided runs and the price", () => {
    const run = (n: string, usd: number, outcome: "accepted_untouched" | "rejected" | "pending") =>
      makeEntry({ n, at: at(n.length), outcome, byModel: [{ model: "m/x", usd }] });
    // $15 over 3 accepted: $5 each, exactly the threshold.
    expect(
      kinds([
        run("a", 5, "accepted_untouched"),
        run("bb", 5, "accepted_untouched"),
        run("ccc", 5, "accepted_untouched"),
      ]),
    ).toEqual(["costly_outcomes"]);
    expect(
      kinds([
        run("a", 5, "accepted_untouched"),
        run("bb", 5, "accepted_untouched"),
        run("ccc", 4.99, "accepted_untouched"),
      ]),
    ).toEqual([]);
    // Pending runs are not decided, so they don't count toward the three.
    expect(
      kinds([run("a", 9, "rejected"), run("bb", 9, "rejected"), run("ccc", 9, "pending")]),
    ).toEqual([]);
  });

  it("a judge passed over by a bot's merge or proven right by a revert is not overruled", () => {
    const judged = (n: string, result: "pass" | "fail", extra: Partial<EntrySpec>) =>
      makeEntry({
        n,
        at: at(n.length),
        gates: [{ ...tests([]), gate: "ai_review", kind: "llm_judge", result }],
        ...extra,
      });
    const entries = [
      judged("a", "fail", { decidedBy: "none" }),
      judged("bb", "fail", { outcome: "reverted" }),
      judged("ccc", "pass", { outcome: "rejected", decidedBy: "auto" }),
      judged("dddd", "fail", {}),
      judged("eeeee", "pass", { outcome: "rejected" }),
    ];
    const judges = (list: LedgerEntry[]) => kinds(list).filter((k) => k === "judge_disagreement");
    expect(judges(entries)).toEqual([]);
    expect(judges([...entries, judged("ffffff", "fail", {})])).toEqual(["judge_disagreement"]);
  });
});

describe("an empty report", () => {
  it("an empty ledger gives one line", () => {
    const md = renderFindingsMarkdown(mineFindings([], EXAMPLE_WEEK));
    expect(md).toBe(
      "No findings: the ledger has no entries from 2026-11-18T00:00:00.000Z to 2026-11-25T00:00:00.000Z.\n",
    );
    expect(md.trimEnd().split("\n")).toHaveLength(1);
  });

  it("entries with nothing tripped also give one line", () => {
    const report = mineFindings(
      example.filter((e) => e.outcome.value !== "reverted"),
      EXAMPLE_WEEK,
    );
    expect(renderFindingsMarkdown(report)).toBe(
      "No findings in 5 ledger entries from 2026-11-18T00:00:00.000Z to 2026-11-25T00:00:00.000Z.\n",
    );
  });

  it("entries outside the window count as none", () => {
    const report = mineFindings(example, {
      from: "2026-12-01T00:00:00.000Z",
      to: "2026-12-08T00:00:00.000Z",
    });
    expect(report).toMatchObject({ entries: 0, findings: [] });
  });
});

describe("repeated entries", () => {
  const window = { from: "2026-11-01T00:00:00.000Z", to: "2026-12-01T00:00:00.000Z" };
  const report = (entries: readonly LedgerEntry[]) =>
    renderFindingsJson(mineFindings(entries, window, SENSITIVE));

  it("a file holding the same export twice gives the report of one copy", () => {
    const once = exportJsonl([...weekLedger(), ...example]);
    const twice = parseJsonl(once + once);
    expect(twice.problems).toEqual([]);
    expect(twice.entries).toHaveLength(2 * parseJsonl(once).entries.length);
    const one = parseJsonl(once).entries;
    expect(report(twice.entries)).toBe(report(one));
    expect(renderFindingsMarkdown(mineFindings(twice.entries, window, SENSITIVE))).toBe(
      renderFindingsMarkdown(mineFindings(one, window, SENSITIVE)),
    );
    expect(mineFindings(twice.entries, window).findings).toEqual(
      mineFindings(one, window).findings,
    );
  });

  it("counts the winning version of an entry, not every version", () => {
    const newer = example.map((e) => ({
      ...e,
      version: e.version + 1,
      // Ten times the price, by model.
      cost: {
        ...e.cost,
        usd: e.cost.usd * 10,
        byModel: e.cost.byModel.map((m) => ({ ...m, usd: m.usd * 10 })),
      },
    }));
    expect(report([...example, ...newer])).toBe(report(newer));
    expect(report([...newer, ...example])).toBe(report(newer));
    expect(report(newer)).not.toBe(report(example));
  });
});

describe("deterministic order", () => {
  it("the same report whatever order the entries come in", () => {
    const entries = [...weekLedger(), ...example];
    const window = { from: "2026-11-01T00:00:00.000Z", to: "2026-12-01T00:00:00.000Z" };
    const expected = renderFindingsJson(mineFindings(entries, window, SENSITIVE));
    fc.assert(
      fc.property(fc.shuffledSubarray(entries, { minLength: entries.length }), (shuffled) => {
        expect(renderFindingsJson(mineFindings(shuffled, window, SENSITIVE))).toBe(expected);
      }),
      { numRuns: 50 },
    );
  });

  it("agrees with Insights on ledgers folded from generated runs", () => {
    const window = { from: "2026-01-01T00:00:00.000Z", to: "2027-01-01T00:00:00.000Z" };
    fc.assert(
      fc.property(scenario, ({ runs, picks }) => {
        const entries = projectLedger(interleave(streamsOf(runs), picks));
        const report = mineFindings(entries, window, SENSITIVE);
        expectRunsBehind(report, entries);
        // With a threshold of one in a window wider than the runs, every fingerprint is a finding,
        // and its occurrences are what Insights counts.
        const top = topFingerprints(entries, 1000);
        const repeated = report.findings.filter((f) => f.kind === "repeated_failure");
        expect(
          repeated
            .map((f) => [
              f.subject.gate,
              f.subject.fingerprint,
              f.measures.occurrences,
              f.runs.length,
            ])
            .sort(),
        ).toEqual(top.map((t) => [t.gate, t.fingerprint, t.count, t.runs]).sort());
        const reverted = entries.filter((e) => e.outcome.value === "reverted").length;
        expect(
          report.findings.filter((f) => f.kind === "reverted").reduce((s, f) => s + f.count, 0),
        ).toBe(reverted);
      }),
      { numRuns: 100 },
    );
  });
});

describe("Markdown escaping", () => {
  it("keeps backticks, line breaks and angle brackets inside their code and links", () => {
    const fp = "tests:a`b\nc";
    const entries = [1, 2, 3, 4, 5].map((i) => ({
      ...makeEntry({
        n: `k${i}`,
        at: iso(Date.parse(WEEK.from) + i * 1000),
        gates: [tests([[fp, 1]])],
      }),
      workItem: { id: `w_k${i}`, url: `https://example.test/a>b <c>/${i}` },
    }));
    const md = renderFindingsMarkdown(mineFindings(entries, WEEK));
    expect(md).toContain("fingerprint `` tests:a`b c ``");
    expect(md).toContain("<https://example.test/a%3Eb%20%3Cc%3E/1>");
  });
});
