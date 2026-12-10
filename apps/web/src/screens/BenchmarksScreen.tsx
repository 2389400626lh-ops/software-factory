/**
 * Benchmark Suites & Pareto Frontier UI (/benchmarks, ADR-0028).
 *
 * Compares up to 6 model / router / harness variants across pinned cases and repetitions,
 * visualizes the non-dominated Pareto frontier (Cost vs Quality and Latency vs Quality),
 * highlights recommendations, and lets operators promote winners directly into Config Studio.
 */
import type {
  BenchmarkDetailResponse,
  BenchmarkListResponse,
  ParetoObjective,
} from "@agentrail/contracts";
import { Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { ParetoChart } from "../components/benchmarks/ParetoChart.tsx";
import { EmptyState } from "../components/ui/empty-state.tsx";
import { Skeleton } from "../components/ui/skeleton.tsx";
import { useFactory } from "../data/react.tsx";
import {
  benchmarkCostAvailable,
  formatBenchmarkCost,
  formatBenchmarkLatency,
  formatQualityPct,
  variantDeltaVsBaseline,
} from "../model/benchmarks.ts";
import "../styles/studio-benchmarks.css";

export function BenchmarksScreen() {
  const { client } = useFactory();
  const api = client.benchmarks;
  const [list, setList] = useState<BenchmarkListResponse | null>(null);
  const [activeSuite, setActiveSuite] = useState<string>("");
  const [detail, setDetail] = useState<BenchmarkDetailResponse | null>(null);
  const [objective, setObjective] = useState<ParetoObjective>("cost_vs_quality");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function loadDetail(name: string) {
    if (!api) return;
    setActiveSuite(name);
    const res = await api.get(name);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    setDetail(res.value);
    const rec = res.value.report?.recommendations;
    setSelectedId(rec?.bestValue ?? rec?.bestQuality ?? res.value.variants[0]?.id ?? null);
  }

  useEffect(() => {
    if (!api) return;
    let cancelled = false;
    void api.list().then(async (res) => {
      if (cancelled) return;
      if (!res.ok) {
        setError(res.error);
        return;
      }
      setList(res.value);
      const first = res.value.suites[0]?.name;
      if (!first) return;
      setActiveSuite(first);
      const det = await api.get(first);
      if (cancelled) return;
      if (!det.ok) {
        setError(det.error);
        return;
      }
      setDetail(det.value);
      const rec = det.value.report?.recommendations;
      setSelectedId(rec?.bestValue ?? rec?.bestQuality ?? det.value.variants[0]?.id ?? null);
    });
    return () => {
      cancelled = true;
    };
  }, [api]);

  if (!api) {
    return (
      <div className="sf-page">
        <header className="sf-page__head">
          <h1>Benchmarks</h1>
        </header>
        <EmptyState
          title="Benchmarks are unavailable on this connection"
          text="Connect to a local or hosted factory server with Benchmark Suites enabled."
          tall
        />
      </div>
    );
  }

  if (error && !list) {
    return (
      <div className="sf-page">
        <header className="sf-page__head">
          <h1>Benchmarks</h1>
        </header>
        <EmptyState title="Couldn't load benchmarks" text={error} tall />
      </div>
    );
  }

  if (!list) {
    return (
      <div className="sf-page">
        <header className="sf-page__head">
          <h1>Benchmarks</h1>
        </header>
        <Skeleton height={280} />
      </div>
    );
  }

  if (list.suites.length === 0) {
    return (
      <div className="sf-page">
        <header className="sf-page__head">
          <h1>Benchmarks</h1>
        </header>
        <EmptyState
          title="No benchmark suites yet"
          text="Create a suite under .factory/benchmarks/ in Config Studio to compare models, harnesses, and ModelRouters on a Pareto frontier."
          action={
            <Link to="/config" className="sf-linkbutton">
              Open Config Studio →
            </Link>
          }
          tall
        />
      </div>
    );
  }

  async function handleRun() {
    if (!api || !activeSuite) return;
    setRunning(true);
    setError(null);
    const res = await api.run(activeSuite);
    setRunning(false);
    if (!res.ok) {
      setError(res.error);
      return;
    }
    setDetail((prev) => (prev ? { ...prev, report: res.value } : prev));
    setSelectedId(res.value.recommendations.bestValue ?? res.value.recommendations.bestQuality);
  }

  const report = detail?.report ?? null;
  const executionMode = report && "executionMode" in report ? report.executionMode : undefined;
  const workflowSimulation = report?.variants.some((variant) =>
    variant.cases.some((outcome) => "simulation" in outcome),
  );
  const baseline = report?.variants.find((v) => v.baseline);
  const selected = report?.variants.find((v) => v.id === selectedId) ?? report?.variants[0] ?? null;
  const byId = new Map((report?.variants ?? []).map((v) => [v.id, v]));

  const promoteSearch = (v: { id: string; model?: string; router?: string }) =>
    `${v.id}:${v.router ? `router:${v.router}` : `model:${v.model ?? ""}`}`;

  return (
    <div className="sf-page sf-stack">
      <header className="sf-page__head">
        <div>
          <h1>Benchmarks &amp; Pareto Frontier</h1>
          <p className="sf-muted">
            Compare models, harnesses, and declarative routers across pinned cases and repetitions.
            Ready for deterministic gates and external AgentRail Evaluations scorers.
          </p>
        </div>
      </header>

      <div className="sf-bench__toolbar">
        <div className="sf-studio__actions">
          <select
            aria-label="Benchmark suite"
            className="sf-studio__select"
            style={{ width: "auto" }}
            value={activeSuite}
            onChange={(e) => void loadDetail(e.target.value)}
          >
            {list.suites.map((s) => (
              <option key={s.name} value={s.name}>
                {s.name} ({s.variantCount} variants · {s.caseCount} cases)
              </option>
            ))}
          </select>
          <button
            type="button"
            className="sf-studio__btn sf-studio__btn--primary"
            disabled={running}
            onClick={() => void handleRun()}
          >
            {running ? "Running suite…" : "Run benchmark suite"}
          </button>
          <Link to="/config" className="sf-studio__btn" style={{ textDecoration: "none" }}>
            Edit suite in Studio
          </Link>
        </div>

        <div className="sf-studio__tabs" role="tablist">
          <button
            type="button"
            role="tab"
            className="sf-studio__tab"
            data-active={objective === "cost_vs_quality"}
            onClick={() => setObjective("cost_vs_quality")}
          >
            Cost vs Quality
          </button>
          <button
            type="button"
            role="tab"
            className="sf-studio__tab"
            data-active={objective === "latency_vs_quality"}
            onClick={() => setObjective("latency_vs_quality")}
          >
            Latency vs Quality
          </button>
        </div>
      </div>

      {error && <div className="sf-studio__diag">{error}</div>}

      {report ? (
        <>
          <p className="sf-muted">
            {executionMode === "live"
              ? "Live · configured executor"
              : executionMode === "simulated"
                ? "Simulated"
                : "Execution mode unknown"}
            {workflowSimulation &&
              " · Latency measures the in-process simulation. Token usage and cost are estimated. Gates marked assumed had no matching replay evidence."}
            {report.variants.some((variant) => !benchmarkCostAvailable(variant)) &&
              " Cost is unavailable where model prices are missing."}
          </p>
          {/* Recommendations Strip */}
          <div className="sf-bench__recs">
            {(
              [
                ["Best value (Pareto knee)", report.recommendations.bestValue],
                ["Best quality", report.recommendations.bestQuality],
                ["Fastest passing", report.recommendations.fastestPassing],
              ] as const
            ).map(([title, id]) => {
              const v = id ? byId.get(id) : undefined;
              return (
                <div key={title} className="sf-bench__rec">
                  <span className="sf-bench__rec-eyebrow">{title}</span>
                  <strong>{v?.label ?? "—"}</strong>
                  {v && (
                    <>
                      <span className="sf-muted sf-mono">
                        {formatQualityPct(v.qualityScore)} pass ·{" "}
                        {formatBenchmarkCost(benchmarkCostAvailable(v) ? v.medianCostUsd : null)} ·{" "}
                        {formatBenchmarkLatency(v.medianLatencyMs)}
                      </span>
                      <div>
                        <Link
                          to="/config"
                          search={{ promote: promoteSearch(v) }}
                          className="sf-link"
                        >
                          Promote in Config Studio →
                        </Link>
                      </div>
                    </>
                  )}
                </div>
              );
            })}
          </div>

          {/* Pareto Plot + Inspector */}
          <div className="sf-bench__plot-grid">
            <div className="sf-bench__card">
              <div className="sf-bench__toolbar">
                <strong>
                  Pareto frontier (
                  {objective === "cost_vs_quality" ? "Cost vs Quality" : "Latency vs Quality"})
                </strong>
                <span className="sf-muted sf-mono">
                  {report.totalCases} cases × {report.repetitions} reps · evaluators:{" "}
                  {report.evaluatorsUsed.join(", ")}
                </span>
              </div>
              {objective === "cost_vs_quality" && !report.variants.some(benchmarkCostAvailable) ? (
                <EmptyState
                  title="Cost estimates unavailable"
                  text="No variant has a complete cost estimate."
                />
              ) : (
                <ParetoChart
                  report={report}
                  objective={objective}
                  selectedId={selected?.id ?? null}
                  onSelect={setSelectedId}
                />
              )}
            </div>

            {selected && (
              <div className="sf-bench__card sf-stack">
                <div>
                  <span className="sf-bench__rec-eyebrow">Selected variant</span>
                  <h3>{selected.label}</h3>
                  <div className="sf-studio__actions" style={{ marginTop: 6 }}>
                    {selected.paretoCostQuality && (
                      <span className="sf-bench__pill sf-bench__pill--pareto">Pareto optimal</span>
                    )}
                    {selected.baseline && <span className="sf-bench__pill">Baseline</span>}
                  </div>
                </div>
                <div className="sf-mono sf-muted">
                  {selected.router
                    ? `router: ${selected.router}`
                    : `model: ${selected.model ?? "default"}`}
                  {selected.harness ? ` · harness: ${selected.harness}` : ""}
                </div>
                <div className="sf-studio__grid2">
                  <div>
                    <div className="sf-bench__rec-eyebrow">Quality (95% CI)</div>
                    <strong>
                      {formatQualityPct(selected.qualityScore)} ±{" "}
                      {Math.round(selected.qualityCiHalfWidth * 100)}%
                    </strong>
                  </div>
                  <div>
                    <div className="sf-bench__rec-eyebrow">Cost / accepted</div>
                    <strong>
                      {formatBenchmarkCost(
                        benchmarkCostAvailable(selected) ? selected.costPerAcceptedUsd : null,
                      )}
                    </strong>
                  </div>
                  <div>
                    <div className="sf-bench__rec-eyebrow">Median / p95 cost</div>
                    <strong>
                      {formatBenchmarkCost(
                        benchmarkCostAvailable(selected) ? selected.medianCostUsd : null,
                      )}{" "}
                      /{" "}
                      {formatBenchmarkCost(
                        benchmarkCostAvailable(selected) ? selected.p95CostUsd : null,
                      )}
                    </strong>
                  </div>
                  <div>
                    <div className="sf-bench__rec-eyebrow">Median / p95 latency</div>
                    <strong>
                      {formatBenchmarkLatency(selected.medianLatencyMs)} /{" "}
                      {formatBenchmarkLatency(selected.p95LatencyMs)}
                    </strong>
                  </div>
                </div>
                <div>
                  <Link
                    to="/config"
                    search={{ promote: promoteSearch(selected) }}
                    className="sf-studio__btn sf-studio__btn--primary"
                    style={{ textDecoration: "none", display: "inline-block" }}
                  >
                    Promote to Config Studio →
                  </Link>
                </div>
              </div>
            )}
          </div>

          {/* Variant Comparison Table */}
          <div className="sf-bench__card sf-stack">
            <strong>Variant comparison matrix</strong>
            <div className="sf-bench__table-wrap">
              <table className="sf-bench__table">
                <thead>
                  <tr>
                    <th>Variant</th>
                    <th>Target</th>
                    <th>Quality</th>
                    <th>vs Baseline</th>
                    <th>Median cost</th>
                    <th>Cost / accepted</th>
                    <th>Median latency</th>
                    <th>Pareto</th>
                  </tr>
                </thead>
                <tbody>
                  {report.variants.map((v) => {
                    const delta = variantDeltaVsBaseline(v, baseline);
                    return (
                      <tr
                        key={v.id}
                        onClick={() => setSelectedId(v.id)}
                        style={{ cursor: "pointer" }}
                      >
                        <td>
                          <strong>{v.label}</strong>{" "}
                          {v.baseline ? <span className="sf-bench__pill">base</span> : null}
                        </td>
                        <td className="sf-mono">
                          {v.router ? `router:${v.router}` : (v.model ?? "—")}
                        </td>
                        <td className="sf-mono">{formatQualityPct(v.qualityScore)}</td>
                        <td className="sf-mono">
                          {delta.qualityPts === null
                            ? "—"
                            : `${delta.qualityPts >= 0 ? "+" : ""}${delta.qualityPts} pts / ${delta.costPct !== null ? `${delta.costPct >= 0 ? "+" : ""}${delta.costPct}% cost` : "—"}`}
                        </td>
                        <td className="sf-mono">
                          {formatBenchmarkCost(benchmarkCostAvailable(v) ? v.medianCostUsd : null)}
                        </td>
                        <td className="sf-mono">
                          {formatBenchmarkCost(
                            benchmarkCostAvailable(v) ? v.costPerAcceptedUsd : null,
                          )}
                        </td>
                        <td className="sf-mono">{formatBenchmarkLatency(v.medianLatencyMs)}</td>
                        <td>
                          {!benchmarkCostAvailable(v) ? (
                            "—"
                          ) : v.paretoCostQuality ? (
                            <span className="sf-bench__pill sf-bench__pill--pareto">frontier</span>
                          ) : (
                            <span className="sf-muted">dominated</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* Per-case Gate Drilldown */}
          {selected && selected.cases.length > 0 && (
            <div className="sf-bench__card sf-stack">
              <strong>Per-case outcomes · {selected.label}</strong>
              <div className="sf-bench__table-wrap">
                <table className="sf-bench__table">
                  <thead>
                    <tr>
                      <th>Case</th>
                      <th>Split</th>
                      <th>Status</th>
                      <th>Score</th>
                      <th>Cost</th>
                      <th>Latency</th>
                      <th>Gates</th>
                    </tr>
                  </thead>
                  <tbody>
                    {selected.cases.map((c) => {
                      const simulation = "simulation" in c ? c.simulation : null;
                      const assumed =
                        simulation &&
                        typeof simulation === "object" &&
                        "assumedGates" in simulation &&
                        Array.isArray(simulation.assumedGates)
                          ? simulation.assumedGates
                          : [];
                      return (
                        <tr key={c.caseId}>
                          <td>
                            <strong>{c.title}</strong>{" "}
                            <span className="sf-mono sf-muted">{c.caseId}</span>
                          </td>
                          <td className="sf-mono">{c.split}</td>
                          <td>
                            <span
                              className={`sf-bench__pill ${c.passed ? "sf-bench__pill--pass" : "sf-bench__pill--fail"}`}
                            >
                              {c.passed ? "pass" : "fail"}
                            </span>
                          </td>
                          <td className="sf-mono">
                            {c.score}/{c.possible}
                          </td>
                          <td className="sf-mono">
                            {formatBenchmarkCost(benchmarkCostAvailable(c) ? c.costUsd : null)}
                          </td>
                          <td className="sf-mono">{formatBenchmarkLatency(c.latencyMs)}</td>
                          <td className="sf-mono">
                            {Object.entries(c.gateResults)
                              .map(
                                ([k, v]) => `${k}:${v}${assumed.includes(k) ? " (assumed)" : ""}`,
                              )
                              .join(", ")}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      ) : (
        <EmptyState
          title="No benchmark run yet"
          text="Click Run benchmark suite to evaluate all variants and plot the Pareto frontier."
          tall
        />
      )}
    </div>
  );
}
