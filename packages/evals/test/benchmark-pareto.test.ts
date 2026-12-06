import { API_VERSION, type BenchmarkSuite } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import {
  appendCaseToBenchmarkSuite,
  computeParetoFrontier,
  runBenchmarkSuite,
} from "../src/index.ts";

const SUITE: BenchmarkSuite = {
  apiVersion: API_VERSION,
  kind: "BenchmarkSuite",
  metadata: { name: "issue-to-pr-pareto", description: "Compare static models vs tiered router" },
  spec: {
    workflow: "dev.issue-to-pr",
    repetitions: 3,
    variants: [
      { id: "mini", label: "Mini", model: "openai/gpt-4.1-mini" },
      { id: "tiered_router", label: "Tiered Router", router: "coding-tier" },
      { id: "sonnet", label: "Sonnet", baseline: true, model: "anthropic/claude-sonnet-4-5" },
      { id: "opus", label: "Opus", model: "anthropic/claude-opus-4-5" },
      { id: "dominated", label: "Expensive Weak", model: "openai/gpt-4.1" },
    ],
    cases: [
      {
        id: "auth-fix",
        title: "Auth token refresh",
        split: "test",
        expected_gates: { tests: "pass" },
      },
      {
        id: "race-bug",
        title: "Fix worker lease race",
        split: "test",
        expected_gates: { tests: "pass" },
      },
      {
        id: "docs-cli",
        title: "Update CLI docs",
        split: "holdout",
        expected_gates: { tests: "pass" },
      },
    ],
  },
};

describe("Benchmark Suite & Pareto Frontier engine", () => {
  it("computes non-dominated Pareto frontiers and concrete recommendations deterministically", async () => {
    const profile: Record<string, { passCases: number; cost: number; latency: number }> = {
      mini: { passCases: 1, cost: 0.4, latency: 8_000 },
      tiered_router: { passCases: 3, cost: 1.1, latency: 14_000 },
      sonnet: { passCases: 2, cost: 2.0, latency: 20_000 },
      opus: { passCases: 3, cost: 4.5, latency: 35_000 },
      dominated: { passCases: 2, cost: 3.8, latency: 30_000 },
    };

    const report = await runBenchmarkSuite({
      suite: SUITE,
      now: "2026-12-06T00:00:00.000Z",
      execute: ({ variant, benchCase }) => {
        const p = profile[variant.id]!;
        const caseIdx = SUITE.spec.cases!.findIndex((c) => c.id === benchCase.id);
        const passes = caseIdx < p.passCases;
        return {
          gateResults: { tests: passes ? "pass" : "fail" },
          costUsd: p.cost,
          latencyMs: p.latency,
          humanReviewMs: 60_000,
        };
      },
    });

    // mini (0.33 @ $0.40) and tiered_router (1.00 @ $1.10) dominate sonnet, opus, and dominated!
    expect(report.frontiers.costVsQuality).toEqual(["mini", "tiered_router"]);
    expect(report.frontiers.latencyVsQuality).toEqual(["mini", "tiered_router"]);
    expect(report.recommendations.bestQuality).toBe("tiered_router");
    expect(report.recommendations.bestValue).toBe("tiered_router");
    expect(report.recommendations.fastestPassing).toBe("tiered_router");
    expect(report.variants.find((v) => v.id === "dominated")?.paretoCostQuality).toBe(false);
    expect(report.variants.find((v) => v.id === "tiered_router")?.paretoCostQuality).toBe(true);
    expect(report.reportDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
  });

  it("integrates external evaluators such as AgentRail Evaluations cleanly", async () => {
    const report = await runBenchmarkSuite({
      suite: SUITE,
      now: "2026-12-06T00:00:00.000Z",
      execute: () => ({ gateResults: { tests: "pass" }, costUsd: 1.0, latencyMs: 10_000 }),
      evaluators: [
        {
          provider: "agentrail_evaluations",
          id: "browser_e2e",
          evaluate: ({ variant }) => (variant.id === "tiered_router" ? 1.0 : 0.6),
        },
      ],
    });
    expect(report.evaluatorsUsed).toContain("agentrail_evaluations");
    const routerCase = report.variants.find((v) => v.id === "tiered_router")?.cases[0];
    expect(routerCase?.externalScores?.browser_e2e).toBe(1);
  });

  it("computes multi-point Pareto curves accurately", () => {
    const frontier = computeParetoFrontier(
      [
        { id: "cheap", qualityScore: 0.6, medianCostUsd: 0.5, medianLatencyMs: 10 },
        { id: "balanced", qualityScore: 0.85, medianCostUsd: 1.5, medianLatencyMs: 20 },
        { id: "frontier", qualityScore: 0.96, medianCostUsd: 4.0, medianLatencyMs: 40 },
        { id: "worse", qualityScore: 0.8, medianCostUsd: 2.0, medianLatencyMs: 25 },
      ],
      "cost_vs_quality",
    );
    expect(frontier).toEqual(["cheap", "balanced", "frontier"]);
  });

  it("appends real runs as pinned benchmark cases and rejects duplicates", () => {
    const added = appendCaseToBenchmarkSuite(SUITE, {
      title: "Fix SSE reconnect race",
      sourceRunId: "r_1234",
      riskTier: "medium",
      expectedGates: { unit_tests: "pass", secret_scan: "pass" },
    });
    expect(added.ok).toBe(true);
    if (added.ok) {
      expect(added.caseSpec.id).toBe("fix-sse-reconnect-race");
      expect(added.suite.spec.cases).toHaveLength(4);
      const dup = appendCaseToBenchmarkSuite(added.suite, {
        id: "fix-sse-reconnect-race",
        title: "Duplicate",
        expectedGates: { unit_tests: "pass" },
      });
      expect(dup.ok).toBe(false);
    }
  });
});
