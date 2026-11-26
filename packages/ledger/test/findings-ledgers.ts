/**
 * Generated ledgers for the findings tests. Not a test file.
 *
 * Synthetic: these entries are made up to trip (or just miss) each findings threshold. They follow
 * schemas/v1beta1/ledger-entry.schema.json, and the tests check that by round-tripping them
 * through `exportJsonl` and `parseJsonl`.
 */

import type { LedgerEntry, LedgerGate, LedgerOutcomeValue } from "@agentrail/contracts";

export type EntrySpec = {
  /** A short run suffix: the run id is `r_<n>`, the entry id `le_<n>`. */
  readonly n: string;
  readonly at: string;
  readonly taskKind?: string;
  readonly outcome?: LedgerOutcomeValue;
  readonly decidedBy?: "human" | "auto" | "none";
  readonly edits?: number;
  readonly gates?: LedgerGate[];
  readonly byModel?: { model: string; usd: number }[];
  readonly byStage?: { stage: string; usd: number }[];
  readonly repo?: string;
};

export const tests = (
  fingerprints: [string, number][],
  extra: Partial<LedgerGate> = {},
): LedgerGate => ({
  gate: "tests",
  kind: "command",
  enforcement: "hard_mandatory",
  result: "pass",
  executions: fingerprints.length + 1,
  failures: fingerprints.reduce((s, [, c]) => s + c, 0),
  fingerprints: fingerprints.map(([fingerprint, count]) => ({ fingerprint, count })),
  flaky: false,
  ...extra,
});

export const judge = (result: "pass" | "fail"): LedgerGate => ({
  gate: "ai_review",
  kind: "llm_judge",
  enforcement: "advisory",
  result,
  executions: 1,
  failures: result === "fail" ? 1 : 0,
  fingerprints: [],
  flaky: false,
});

/** One well-formed entry. */
export function makeEntry(spec: EntrySpec): LedgerEntry {
  const value = spec.outcome ?? "accepted_untouched";
  const created = new Date(Date.parse(spec.at) - 600_000).toISOString();
  const byModel = (spec.byModel ?? []).map((m) => ({ ...m }));
  const usd = Math.round(byModel.reduce((s, m) => s + m.usd, 0) * 1e6) / 1e6;
  const pending = value === "pending";
  const repo = spec.repo ?? "acme/web";
  return {
    id: `le_${spec.n}`,
    version: 1,
    runId: `r_${spec.n}`,
    workItem: {
      id: `w_${spec.n}`,
      repo,
      url: `https://github.com/${repo}/issues/${spec.n}`,
    },
    workflow: {
      name: "dev.issue-to-pr",
      version: 1,
      digest: `sha256:${"ab".repeat(32)}`,
    },
    taskKind: { value: spec.taskKind ?? "bugfix", basis: "work_item_class" },
    source: { kind: "harness", harness: "claude-code", models: byModel.map((m) => m.model).sort() },
    outcome: pending
      ? { value, basis: "none", edits: spec.edits ?? 0, decidedBy: "none" }
      : {
          value,
          basis: "approval",
          eventId: `n1:${spec.n.length}`,
          determinedAt: spec.at,
          edits: spec.edits ?? (value === "accepted_after_edits" ? 1 : 0),
          decidedBy: spec.decidedBy ?? "human",
          ...(value === "reverted" ? { acceptedAs: "accepted_untouched" as const } : {}),
        },
    gates: spec.gates ?? [tests([])],
    attempts: { agent: 1, gatePasses: 1, retries: 0 },
    cost: { usd, byModel },
    ...(spec.byStage === undefined ? {} : { byStage: spec.byStage.map((s) => ({ ...s })) }),
    time: { wallClockMs: 600_000 },
    createdAt: created,
    ...(pending ? {} : { finishedAt: spec.at }),
    updatedAt: spec.at,
    provenance: { kind: "coordinator", node: "n1" },
  };
}

const day = (d: number, h = 9): string => new Date(Date.UTC(2026, 10, 18 + d, h)).toISOString();

/**
 * A week (2026-11-18 to 2026-11-25) in which every kind of finding trips once, and one of each
 * just misses:
 *
 * - `tests:api.test.ts:times_out` fails 6 times in 4 runs (trips); `lint:unused_import` 4 times
 *   (misses);
 * - `e2e/checkout.spec.ts` is flaky in 3 runs (trips), `e2e/search.spec.ts` in 2 (misses);
 * - `docs` accepts 4 runs, 3 after edits (trips); `bugfix` has 2 after edits (misses);
 * - `openai/gpt-6.2-sol` spends $13.5 on 3 decided runs with none accepted (trips); the
 *   `implement` stage $9 for 3 accepted (misses at $3 each);
 * - people overrule the judge `ai_review` in 4 runs: three failed and accepted, one passed and
 *   rejected (trips);
 * - two `perf` changes in acme/api are reverted (trips).
 */
export function weekLedger(): LedgerEntry[] {
  const fp = "tests:api.test.ts:times_out";
  return [
    makeEntry({ n: "a1", at: day(0), gates: [tests([[fp, 2]]), judge("fail")] }),
    makeEntry({
      n: "a2",
      at: day(1),
      gates: [
        tests([
          [fp, 1],
          ["lint:unused_import", 2],
        ]),
        judge("fail"),
      ],
    }),
    makeEntry({
      n: "a3",
      at: day(2),
      gates: [tests([[fp, 2]]), judge("pass")],
      outcome: "rejected",
    }),
    makeEntry({
      n: "a4",
      at: day(3),
      outcome: "pending",
      gates: [
        tests([
          [fp, 1],
          ["lint:unused_import", 2],
        ]),
      ],
    }),
    makeEntry({
      n: "f1",
      at: day(1, 12),
      gates: [
        tests([], { flaky: true, flakyTests: ["e2e/checkout.spec.ts", "e2e/search.spec.ts"] }),
      ],
    }),
    makeEntry({
      n: "f2",
      at: day(2, 12),
      gates: [
        tests([], { flaky: true, flakyTests: ["e2e/checkout.spec.ts", "e2e/search.spec.ts"] }),
      ],
    }),
    makeEntry({
      n: "f3",
      at: day(4, 12),
      gates: [tests([], { flaky: true, flakyTests: ["e2e/checkout.spec.ts"] })],
    }),
    makeEntry({
      n: "d1",
      at: day(1, 15),
      taskKind: "docs",
      outcome: "accepted_after_edits",
      edits: 2,
    }),
    makeEntry({ n: "d2", at: day(2, 15), taskKind: "docs", outcome: "accepted_after_edits" }),
    makeEntry({
      n: "d3",
      at: day(3, 15),
      taskKind: "docs",
      outcome: "accepted_after_edits",
      edits: 3,
    }),
    makeEntry({ n: "d4", at: day(4, 15), taskKind: "docs" }),
    makeEntry({ n: "b1", at: day(5, 15), outcome: "accepted_after_edits" }),
    makeEntry({ n: "b2", at: day(5, 16), outcome: "accepted_after_edits" }),
    makeEntry({
      n: "c1",
      at: day(2, 18),
      taskKind: "refactor",
      outcome: "rejected",
      byModel: [{ model: "openai/gpt-6.2-sol", usd: 4.5 }],
    }),
    makeEntry({
      n: "c2",
      at: day(3, 18),
      taskKind: "refactor",
      outcome: "abandoned",
      decidedBy: "none",
      byModel: [{ model: "openai/gpt-6.2-sol", usd: 4.5 }],
    }),
    makeEntry({
      n: "c3",
      at: day(4, 18),
      taskKind: "refactor",
      outcome: "rejected",
      byModel: [{ model: "openai/gpt-6.2-sol", usd: 4.5 }],
    }),
    ...[1, 2, 3].map((i) =>
      makeEntry({
        n: `s${i}`,
        at: day(i, 20),
        taskKind: "feature",
        byModel: [{ model: "anthropic/claude-sonnet-5-5", usd: 3 }],
        byStage: [{ stage: "implement", usd: 3 }],
      }),
    ),
    makeEntry({ n: "j1", at: day(5, 10), gates: [judge("fail")] }),
    makeEntry({ n: "r1", at: day(5, 11), taskKind: "perf", outcome: "reverted", repo: "acme/api" }),
    makeEntry({ n: "r2", at: day(6, 11), taskKind: "perf", outcome: "reverted", repo: "acme/api" }),
    // Outside the window: it must not count.
    makeEntry({ n: "old", at: day(-1), gates: [tests([[fp, 9]])] }),
  ];
}

export const WEEK = { from: day(0, 0), to: day(7, 0) };
