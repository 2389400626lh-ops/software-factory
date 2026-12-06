import { describe, expect, it } from "vitest";
import { createFixtureStudio } from "../src/data/fixture-studio.ts";
import {
  buildParetoPlotLayout,
  formatBenchmarkCost,
  formatBenchmarkLatency,
  variantDeltaVsBaseline,
} from "../src/model/benchmarks.ts";
import {
  buildPromoteConfigPatch,
  defaultRouterDraft,
  groupConfigTree,
  serializeRouterDraft,
} from "../src/model/config-studio.ts";

describe("Config Studio pure model & fixture client", () => {
  it("serializes a ModelRouter draft into valid YAML and builds promotion patches", () => {
    const draft = defaultRouterDraft("coding-tier");
    const yaml = serializeRouterDraft(draft);
    expect(yaml).toContain("kind: ModelRouter");
    expect(yaml).toContain("name: coding-tier");
    expect(yaml).toContain("strategy: rules");
    expect(yaml).toContain("anthropic/claude-opus-4-5");

    const promoted = buildPromoteConfigPatch({
      variantId: "opus",
      label: "Claude Opus 4.5",
      model: "anthropic/claude-opus-4-5",
      harness: "claude-code",
    });
    expect(promoted.path).toBe("routers/promoted-opus.yaml");
    expect(promoted.content).toContain("anthropic/claude-opus-4-5");
  });

  it("supports tree grouping, validation, filter/router simulation, atomic apply, and PR proposal", async () => {
    const { configStudio } = createFixtureStudio();
    const tree = await configStudio.tree();
    expect(tree.ok).toBe(true);
    if (!tree.ok) return;
    const grouped = groupConfigTree(tree.value.entries);
    expect(grouped.map((g) => g.category)).toContain("routers");
    expect(grouped.map((g) => g.category)).toContain("benchmarks");

    const sim = await configStudio.testFilter({
      source: "github.issue",
      payload: { labels: ["bug"] },
      workItem: { riskTier: "high", labels: ["bug"] },
      stage: { id: "implement", attempt: 1, retryCount: 0 },
    });
    expect(sim.ok).toBe(true);
    if (sim.ok) {
      expect(sim.value.matches.find((m) => m.id === "github_bugs")?.matched).toBe(true);
      expect(sim.value.routers[0]?.decision?.resolvedModel).toBe("anthropic/claude-opus-4-5");
    }

    const pr = await configStudio.apply({
      mode: "pr",
      branch: "factory/test-router",
      files: [
        { path: "routers/new.yaml", content: serializeRouterDraft(defaultRouterDraft("new")) },
      ],
    });
    expect(pr.ok).toBe(true);
    if (pr.ok) expect(pr.value.pr?.branch).toBe("factory/test-router");
  });
});

describe("Benchmarks Pareto layout & fixture client", () => {
  it("computes Pareto plot coordinates, frontier polyline, baseline deltas, and case addition", async () => {
    const { benchmarks } = createFixtureStudio();
    const detail = await benchmarks.get("issue-to-pr-core");
    expect(detail.ok).toBe(true);
    if (!detail.ok || !detail.value.report) return;
    const report = detail.value.report;

    const costPlot = buildParetoPlotLayout(report, "cost_vs_quality");
    expect(costPlot.points).toHaveLength(5);
    expect(costPlot.frontierPolyline.split(" ").length).toBe(3);

    const latencyPlot = buildParetoPlotLayout(report, "latency_vs_quality");
    expect(latencyPlot.xLabel).toContain("latency");

    const baseline = report.variants.find((v) => v.baseline);
    const routerVariant = report.variants.find((v) => v.id === "tiered_router")!;
    const delta = variantDeltaVsBaseline(routerVariant, baseline);
    expect(delta.qualityPts).toBeGreaterThan(0);
    expect(delta.costPct).toBeLessThan(0);
    expect(formatBenchmarkCost(routerVariant.medianCostUsd)).toBe("$1.18");
    expect(formatBenchmarkLatency(routerVariant.medianLatencyMs)).toBe("16.5s");

    const added = await benchmarks.addCase("issue-to-pr-core", {
      title: "Fix preview cleanup leak",
      sourceRunId: "r_999",
      expectedGates: { unit_tests: "pass" },
    });
    expect(added.ok).toBe(true);
    if (added.ok) expect(added.value.cases).toHaveLength(4);
  });
});
