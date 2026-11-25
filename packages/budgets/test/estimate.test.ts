import type { LedgerEntry, LedgerOutcomeValue, TemplatePin } from "@agentrail/contracts";
import type { PriceTable } from "@agentrail/harness";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  costEstimator,
  DEFAULT_STAGE_ASSUMPTIONS,
  type EstimateInput,
  type LedgerEntryWithStages,
  PRICE_RANGE_MULTIPLIERS,
} from "../src/index.ts";

const WORKFLOW: TemplatePin = {
  name: "dev.issue-to-pr",
  version: 7,
  digest: "sha256:7e7e000000000000000000000000000000000000000000000000000000000000",
};

const PRICES: PriceTable = {
  "anthropic/claude-haiku-5-5": { inputPerMTok: 1, outputPerMTok: 5 },
  "anthropic/claude-sonnet-5-5": { inputPerMTok: 3, outputPerMTok: 15 },
  "anthropic/claude-opus-5-5": { inputPerMTok: 5, outputPerMTok: 25 },
  "openai/gpt-6.2-*": { inputPerMTok: 2, outputPerMTok: 8 },
};

const STANDARD_STAGES: EstimateInput["stages"] = [
  { id: "triage", kind: "agent", harness: "claude-code", model: "anthropic/claude-haiku-5-5" },
  { id: "implement", kind: "agent", harness: "claude-code", model: "anthropic/claude-opus-5-5" },
  { id: "verify", kind: "gate" },
  { id: "review", kind: "approval" },
  { id: "merge", kind: "effect" },
];

function makeEntry(
  index: number,
  options: {
    workflow?: string;
    taskKind?: string;
    outcome?: LedgerOutcomeValue;
    usd?: number;
    wallClockMs?: number;
    agentActiveMs?: number;
    byStage?: LedgerEntryWithStages["byStage"];
  } = {},
): LedgerEntryWithStages {
  const id = `r_${index}`;
  const entry: LedgerEntryWithStages = {
    id: `le_${index}`,
    version: 10,
    runId: id,
    workItem: { id: `w_${index}`, title: `Task ${index}`, repo: "acme/web" },
    workflow: {
      name: options.workflow ?? WORKFLOW.name,
      version: 7,
      digest: WORKFLOW.digest,
    },
    taskKind: { value: options.taskKind ?? "bugfix", basis: "work_item_class" },
    source: { kind: "harness", harness: "claude-code", models: ["anthropic/claude-opus-5-5"] },
    outcome: {
      value: options.outcome ?? "accepted_untouched",
      basis: options.outcome === "pending" ? "none" : "effect_applied",
      edits: 0,
      decidedBy: options.outcome === "pending" ? "none" : "human",
    },
    gates: [],
    attempts: { agent: 2, gatePasses: 1, retries: 0 },
    cost: { usd: options.usd ?? 1, byModel: [] },
    time: {
      wallClockMs: options.wallClockMs ?? 10 * 60_000,
      ...(options.agentActiveMs === undefined ? {} : { agentActiveMs: options.agentActiveMs }),
    },
    createdAt: "2026-11-20T09:00:00.000Z",
    finishedAt: "2026-11-20T09:10:00.000Z",
    updatedAt: "2026-11-20T09:10:00.000Z",
    provenance: { kind: "coordinator", node: "coord-a" },
    ...(options.byStage === undefined ? {} : { byStage: options.byStage }),
  };
  return entry;
}

describe("costEstimator", () => {
  const estimator = costEstimator({ prices: PRICES });

  describe("history-based estimation", () => {
    it("uses 10th, 50th, and 90th percentiles when >= 5 finished runs match workflow and class", () => {
      // 10 runs with costs 1..10 USD and active minutes 2..20
      const history: LedgerEntry[] = Array.from({ length: 10 }, (_, i) =>
        makeEntry(i + 1, {
          taskKind: "bugfix",
          usd: i + 1,
          agentActiveMs: (i + 1) * 2 * 60_000,
          wallClockMs: 120 * 60_000, // human wait should not skew when agentActiveMs is present
        }),
      );
      // Add noise from another class, another workflow, and pending runs.
      history.push(
        makeEntry(101, { taskKind: "feature", usd: 99, agentActiveMs: 99 * 60_000 }),
        makeEntry(102, { workflow: "other.workflow", taskKind: "bugfix", usd: 99 }),
        makeEntry(103, { taskKind: "bugfix", outcome: "pending", usd: 99 }),
      );

      const est = estimator.estimate({
        workflow: WORKFLOW,
        stages: STANDARD_STAGES,
        workItem: { class: "bugfix" },
        history,
      });

      expect(est.basis).toEqual({ kind: "history", runs: 10, class: "bugfix" });
      // Nearest-rank percentiles over 1..10: p10=1, p50=5, p90=9
      expect(est.usd).toEqual({ low: 1, expected: 5, high: 9 });
      expect(est.minutes).toEqual({ low: 2, expected: 10, high: 18 });

      // Proportional byStage: triage (Haiku: 0.18) vs implement (Opus: 0.90) -> 1:5 ratio of $5
      expect(est.byStage.map((s) => s.stage)).toEqual([
        "triage",
        "implement",
        "verify",
        "review",
        "merge",
      ]);
      const triage = est.byStage[0];
      const implement = est.byStage[1];
      const verify = est.byStage[2];
      const review = est.byStage[3];
      const merge = est.byStage[4];
      expect(triage?.usd).toBeCloseTo(5 * (1 / 6), 5);
      expect(implement?.usd).toBeCloseTo(5 * (5 / 6), 5);
      expect(verify?.usd).toBe(0);
      expect(review?.usd).toBe(0);
      expect(merge?.usd).toBe(0);
      expect(review?.minutes).toBe(0);
    });

    it("matches task class inferred from work item labels", () => {
      const history = Array.from({ length: 5 }, (_, i) =>
        makeEntry(i + 1, { taskKind: "bugfix", usd: i + 1, agentActiveMs: (i + 1) * 60_000 }),
      );

      const est = estimator.estimate({
        workflow: WORKFLOW,
        stages: STANDARD_STAGES,
        workItem: { labels: ["factory", "bug"] },
        history,
      });

      expect(est.basis).toEqual({ kind: "history", runs: 5, class: "bugfix" });
      expect(est.usd).toEqual({ low: 1, expected: 3, high: 5 });
      expect(est.minutes).toEqual({ low: 1, expected: 3, high: 5 });
    });

    it("uses per-stage usage directly when history entries carry byStage records", () => {
      const history: LedgerEntryWithStages[] = [1, 2, 3, 4, 5].map((n) =>
        makeEntry(n, {
          taskKind: "bugfix",
          usd: n * 1.5,
          agentActiveMs: n * 4 * 60_000,
          byStage: [
            { stage: "triage", usd: n * 0.1, activeMs: n * 30_000 },
            { stage: "implement", usd: n * 1.4, activeMs: n * 210_000 },
            { stage: "verify", usd: 0, activeMs: n * 30_000 },
          ],
        }),
      );

      const est = estimator.estimate({
        workflow: WORKFLOW,
        stages: STANDARD_STAGES,
        workItem: { class: "bugfix" },
        history,
      });

      expect(est.basis).toEqual({ kind: "history", runs: 5, class: "bugfix" });
      // Median (3rd of 5) per stage:
      expect(est.byStage).toEqual([
        { stage: "triage", usd: 0.3, minutes: 1.5 },
        { stage: "implement", usd: 4.2, minutes: 10.5 },
        { stage: "verify", usd: 0, minutes: 1.5 },
        { stage: "review", usd: 0, minutes: 0 },
        { stage: "merge", usd: 0, minutes: 0 },
      ]);
    });
  });

  describe("widening across task classes", () => {
    it("widens to all classes in the workflow when class has fewer than 5 runs", () => {
      const history: LedgerEntry[] = [
        makeEntry(1, { taskKind: "docs", usd: 0.5, agentActiveMs: 2 * 60_000 }),
        makeEntry(2, { taskKind: "docs", usd: 0.7, agentActiveMs: 3 * 60_000 }),
        makeEntry(3, { taskKind: "bugfix", usd: 2.0, agentActiveMs: 10 * 60_000 }),
        makeEntry(4, { taskKind: "bugfix", usd: 3.0, agentActiveMs: 12 * 60_000 }),
        makeEntry(5, { taskKind: "feature", usd: 5.0, agentActiveMs: 20 * 60_000 }),
      ];

      const est = estimator.estimate({
        workflow: WORKFLOW,
        stages: STANDARD_STAGES,
        workItem: { class: "docs" },
        history,
      });

      expect(est.basis).toEqual({ kind: "history", runs: 5 });
      expect("class" in est.basis && est.basis.class).toBe(false);
      expect(est.usd).toEqual({ low: 0.5, expected: 2, high: 5 });
      expect(est.minutes).toEqual({ low: 2, expected: 10, high: 20 });
    });

    it("estimates minutes in the budget's unit: active time, never a wall clock full of waits", () => {
      // BUD-02: five runs that recorded only their wall clock (hours of review in it), and none
      // of their active time. The minutes come from the stages' assumptions, as with no history.
      const history = [1, 2, 3, 4, 5].map((n) =>
        makeEntry(n, { taskKind: "bugfix", usd: n, wallClockMs: n * 180 * 60_000 }),
      );
      const withHistory = estimator.estimate({
        workflow: WORKFLOW,
        stages: STANDARD_STAGES,
        workItem: { class: "bugfix" },
        history,
      });
      const assumed = estimator.estimate({
        workflow: WORKFLOW,
        stages: STANDARD_STAGES,
        workItem: { class: "bugfix" },
        history: [],
      });
      expect(withHistory.basis).toEqual({ kind: "history", runs: 5, class: "bugfix" });
      expect(withHistory.usd).toEqual({ low: 1, expected: 3, high: 5 });
      expect(withHistory.minutes).toEqual(assumed.minutes);
      expect(withHistory.minutes.high).toBeLessThan(180);
    });

    it("widens directly when work item has no class or recognized labels", () => {
      const history = [1, 2, 3, 4, 5].map((n) =>
        makeEntry(n, { taskKind: "bugfix", usd: n, wallClockMs: n * 60_000 }),
      );

      const est = estimator.estimate({
        workflow: WORKFLOW,
        stages: STANDARD_STAGES,
        workItem: {},
        history,
      });

      expect(est.basis).toEqual({ kind: "history", runs: 5 });
    });
  });

  describe("list-price fallback", () => {
    it("falls back to list prices times documented per-stage-kind token assumptions with < 5 runs", () => {
      const history = [1, 2, 3, 4].map((n) => makeEntry(n, { taskKind: "bugfix", usd: 10 }));
      // Add pending runs that must not count toward the 5-run threshold.
      history.push(makeEntry(5, { taskKind: "bugfix", outcome: "pending", usd: 10 }));

      const est = estimator.estimate({
        workflow: WORKFLOW,
        stages: STANDARD_STAGES,
        workItem: { class: "bugfix" },
        history,
      });

      expect(est.basis.kind).toBe("prices");
      if (est.basis.kind === "prices") {
        expect(est.basis.note).toContain("4 of 5");
        expect(est.basis.note).toContain(WORKFLOW.name);
      }

      const agent = DEFAULT_STAGE_ASSUMPTIONS.agent;
      expect(agent).toBeDefined();
      const haikuUsd = ((agent?.inputTokens ?? 0) * 1 + (agent?.outputTokens ?? 0) * 5) / 1e6;
      const opusUsd = ((agent?.inputTokens ?? 0) * 5 + (agent?.outputTokens ?? 0) * 25) / 1e6;
      const expectedUsd = haikuUsd + opusUsd;
      const expectedMin = 8 + 8 + 2 + 0 + 0.5;

      expect(est.usd.expected).toBeCloseTo(expectedUsd, 6);
      expect(est.usd.low).toBeCloseTo(expectedUsd * PRICE_RANGE_MULTIPLIERS.low, 6);
      expect(est.usd.high).toBeCloseTo(expectedUsd * PRICE_RANGE_MULTIPLIERS.high, 6);
      expect(est.minutes.expected).toBe(expectedMin);
      expect(est.minutes.low).toBe(expectedMin * PRICE_RANGE_MULTIPLIERS.low);
      expect(est.minutes.high).toBe(expectedMin * PRICE_RANGE_MULTIPLIERS.high);
      expect(est.byStage).toEqual([
        { stage: "triage", usd: haikuUsd, minutes: 8 },
        { stage: "implement", usd: opusUsd, minutes: 8 },
        { stage: "verify", usd: 0, minutes: 2 },
        { stage: "review", usd: 0, minutes: 0 },
        { stage: "merge", usd: 0, minutes: 0.5 },
      ]);
    });

    it("supports bare model names, prefix wildcards, omitted models, and unpriced models", () => {
      const est = estimator.estimate({
        workflow: WORKFLOW,
        stages: [
          { id: "wild", kind: "agent", model: "openai/gpt-6.2-sol" },
          { id: "bare", kind: "agent", model: "claude-haiku-5-5" },
          { id: "unspec", kind: "agent" },
          { id: "unknown", kind: "agent", model: "vendor/nonexistent" },
        ],
        workItem: {},
        history: [],
      });

      expect(est.basis.kind).toBe("prices");
      if (est.basis.kind === "prices") {
        expect(est.basis.note).toContain("vendor/nonexistent");
      }
      // wild matches openai/gpt-6.2-* ($2/$8): 0.15*2 + 0.006*8 = 0.348
      expect(est.byStage[0]?.usd).toBeCloseTo(0.348, 6);
      // bare matches anthropic/claude-haiku-5-5 ($1/$5): 0.15*1 + 0.006*5 = 0.18
      expect(est.byStage[1]?.usd).toBeCloseTo(0.18, 6);
      // unspec uses median price from table
      expect(est.byStage[2]?.usd).toBeGreaterThan(0);
      // unknown explicit model without "*" wildcard prices as 0
      expect(est.byStage[3]?.usd).toBe(0);
    });

    it("handles an empty price table cleanly without NaN or negatives", () => {
      const emptyEst = costEstimator({ prices: {} }).estimate({
        workflow: WORKFLOW,
        stages: STANDARD_STAGES,
        workItem: {},
        history: [],
      });
      expect(emptyEst.usd).toEqual({ low: 0, expected: 0, high: 0 });
      expect(emptyEst.basis.kind).toBe("prices");
      if (emptyEst.basis.kind === "prices") {
        expect(emptyEst.basis.note).toContain("No list prices configured");
      }
    });

    it("matches vendor/prefix* patterns for both qualified and bare stage models", () => {
      const table: PriceTable = {
        "anthropic/claude-sonnet-*": {
          inputPerMTok: 3,
          outputPerMTok: 15,
          cacheReadPerMTok: 0.3,
          cacheWritePerMTok: 3.75,
        },
        "anthropic/claude-*": { inputPerMTok: 1, outputPerMTok: 5 },
        "openai/gpt-*": { inputPerMTok: 2, outputPerMTok: 8 },
      };
      const est = costEstimator({ prices: table }).estimate({
        workflow: WORKFLOW,
        stages: [
          { id: "triage", kind: "agent", model: "claude-haiku-5-5" },
          { id: "implement", kind: "agent", model: "claude-sonnet-5-5" },
          { id: "review_helper", kind: "agent", model: "openai/gpt-6.2-sol" },
        ],
        workItem: {},
        history: [],
      });
      expect(est.basis.kind).toBe("prices");
      // triage (bare) -> anthropic/claude-* ($1/$5): 0.15*1 + 0.006*5 = 0.18
      expect(est.byStage[0]?.usd).toBeCloseTo(0.18, 6);
      // implement (bare) -> longest match anthropic/claude-sonnet-* ($3/$15): 0.15*3 + 0.006*15 = 0.54
      expect(est.byStage[1]?.usd).toBeCloseTo(0.54, 6);
      // review_helper (qualified) -> openai/gpt-* ($2/$8): 0.15*2 + 0.006*8 = 0.348
      expect(est.byStage[2]?.usd).toBeCloseTo(0.348, 6);
      expect(est.usd.expected).toBeCloseTo(0.18 + 0.54 + 0.348, 6);

      // Specific bare wildcard beats catch-all "*" on qualified stage models
      const withCatchAll = costEstimator({
        prices: {
          "*": { inputPerMTok: 99, outputPerMTok: 99 },
          "claude-sonnet-*": { inputPerMTok: 3, outputPerMTok: 15 },
        },
      }).estimate({
        workflow: WORKFLOW,
        stages: [{ id: "implement", kind: "agent", model: "anthropic/claude-sonnet-5-5" }],
        workItem: {},
        history: [],
      });
      expect(withCatchAll.byStage[0]?.usd).toBeCloseTo(0.54, 6);
    });
  });

  describe("property tests", () => {
    const finNonNeg = fc.double({ min: 0, max: 100_000, noNaN: true, noDefaultInfinity: true });
    const stageKindArb = fc.constantFrom(
      "agent",
      "gate",
      "approval",
      "effect",
      "verify_live",
      "spawn",
      "wait",
      "fanout",
      "loop",
      "custom_kind",
    );
    const stageArb = fc.record({
      id: fc.constantFrom("triage", "plan", "implement", "verify", "review", "merge"),
      kind: stageKindArb,
      model: fc.option(
        fc.constantFrom(
          "anthropic/claude-haiku-5-5",
          "anthropic/claude-opus-5-5",
          "openai/gpt-6.2-sol",
          "unknown/model",
        ),
        { nil: undefined },
      ),
    });

    const historyEntryArb = fc
      .record({
        idx: fc.integer({ min: 1, max: 10_000 }),
        workflow: fc.constantFrom(WORKFLOW.name, "other.wf"),
        taskKind: fc.constantFrom("bugfix", "feature", "docs", "unclassified"),
        outcome: fc.constantFrom<LedgerOutcomeValue>(
          "pending",
          "accepted_untouched",
          "accepted_after_edits",
          "rejected",
          "abandoned",
          "reverted",
        ),
        usd: finNonNeg,
        wallClockMs: fc.integer({ min: 0, max: 10_000_000 }),
        agentActiveMs: fc.option(fc.integer({ min: 0, max: 10_000_000 }), { nil: undefined }),
      })
      .map((r) =>
        makeEntry(r.idx, {
          workflow: r.workflow,
          taskKind: r.taskKind,
          outcome: r.outcome,
          usd: r.usd,
          wallClockMs: r.wallClockMs,
          ...(r.agentActiveMs === undefined ? {} : { agentActiveMs: r.agentActiveMs }),
        }),
      );

    it("always returns finite, non-negative, ordered ranges and well-formed byStage rows", () => {
      fc.assert(
        fc.property(
          fc.array(stageArb, { maxLength: 8 }),
          fc.option(fc.constantFrom("bugfix", "feature", "docs", "perf"), { nil: undefined }),
          fc.array(historyEntryArb, { maxLength: 20 }),
          (rawStages, cls, history) => {
            const stages = rawStages.map((s) => ({
              id: s.id,
              kind: s.kind,
              ...(s.model === undefined ? {} : { model: s.model }),
            }));
            const est = estimator.estimate({
              workflow: WORKFLOW,
              stages,
              workItem: cls === undefined ? {} : { class: cls },
              history,
            });

            for (const range of [est.usd, est.minutes]) {
              expect(Number.isFinite(range.low)).toBe(true);
              expect(Number.isFinite(range.expected)).toBe(true);
              expect(Number.isFinite(range.high)).toBe(true);
              expect(range.low).toBeGreaterThanOrEqual(0);
              expect(range.low).toBeLessThanOrEqual(range.expected);
              expect(range.expected).toBeLessThanOrEqual(range.high);
            }

            expect(est.byStage).toHaveLength(stages.length);
            for (let i = 0; i < stages.length; i++) {
              const row = est.byStage[i];
              expect(row?.stage).toBe(stages[i]?.id);
              expect(Number.isFinite(row?.usd)).toBe(true);
              expect(Number.isFinite(row?.minutes)).toBe(true);
              expect(row?.usd).toBeGreaterThanOrEqual(0);
              expect(row?.minutes).toBeGreaterThanOrEqual(0);
            }
          },
        ),
      );
    });
  });
});
