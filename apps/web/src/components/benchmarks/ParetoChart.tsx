import type { BenchmarkReportView, ParetoObjective } from "@agentrail/contracts";
import {
  buildParetoPlotLayout,
  formatBenchmarkCost,
  formatBenchmarkLatency,
  formatQualityPct,
} from "../../model/benchmarks.ts";

export interface ParetoChartProps {
  report: BenchmarkReportView;
  objective: ParetoObjective;
  selectedId: string | null;
  onSelect: (variantId: string) => void;
}

export function ParetoChart({ report, objective, selectedId, onSelect }: ParetoChartProps) {
  const layout = buildParetoPlotLayout(report, objective, { width: 640, height: 310 });
  const plotBottom = layout.height - layout.padBottom;
  const plotRight = layout.width - layout.padRight;

  return (
    <svg
      className="sf-pareto__svg"
      viewBox={`0 0 ${layout.width} ${layout.height}`}
      role="img"
      aria-label={`Pareto frontier chart comparing ${report.variants.length} variants on ${layout.xLabel} versus ${layout.yLabel}`}
    >
      {/* Grid lines */}
      {layout.yTicks.map((tick) => (
        <g key={`y-${tick.value}`}>
          <line
            className="sf-pareto__grid-line"
            x1={layout.padLeft}
            x2={plotRight}
            y1={tick.y}
            y2={tick.y}
          />
          <text
            className="sf-pareto__axis-text"
            x={layout.padLeft - 8}
            y={tick.y + 4}
            textAnchor="end"
          >
            {tick.text}
          </text>
        </g>
      ))}
      {layout.xTicks.map((tick) => (
        <g key={`x-${tick.value}`}>
          <line
            className="sf-pareto__grid-line"
            x1={tick.x}
            x2={tick.x}
            y1={layout.padTop}
            y2={plotBottom}
          />
          <text className="sf-pareto__axis-text" x={tick.x} y={plotBottom + 16} textAnchor="middle">
            {tick.text}
          </text>
        </g>
      ))}

      {/* Axes */}
      <line
        stroke="var(--sf-border-strong)"
        x1={layout.padLeft}
        x2={plotRight}
        y1={plotBottom}
        y2={plotBottom}
      />
      <line
        stroke="var(--sf-border-strong)"
        x1={layout.padLeft}
        x2={layout.padLeft}
        y1={layout.padTop}
        y2={plotBottom}
      />

      {/* Frontier shaded area and polyline */}
      {layout.frontierArea && <polygon className="sf-pareto__area" points={layout.frontierArea} />}
      {layout.frontierPolyline && (
        <polyline className="sf-pareto__frontier" points={layout.frontierPolyline} />
      )}

      {/* Axis labels */}
      <text
        className="sf-pareto__axis-title"
        x={(layout.padLeft + plotRight) / 2}
        y={layout.height - 6}
        textAnchor="middle"
      >
        {layout.xLabel}
      </text>
      <text
        className="sf-pareto__axis-title"
        x={14}
        y={(layout.padTop + plotBottom) / 2}
        textAnchor="middle"
        transform={`rotate(-90 14 ${(layout.padTop + plotBottom) / 2})`}
      >
        Quality
      </text>

      {/* Variant points + 95% CI whiskers */}
      {layout.points.map((pt) => {
        const selected = pt.id === selectedId;
        const fill = pt.isPareto ? "var(--sf-accent)" : "var(--sf-muted)";
        return (
          <a
            key={pt.id}
            href={`#variant-${pt.id}`}
            className="sf-pareto__point"
            aria-label={`${pt.label}: ${formatQualityPct(pt.variant.qualityScore)} quality, ${formatBenchmarkCost(pt.variant.medianCostUsd)}, ${formatBenchmarkLatency(pt.variant.medianLatencyMs)}${pt.isPareto ? ", Pareto optimal" : ""}`}
            onClick={(e) => {
              e.preventDefault();
              onSelect(pt.id);
            }}
          >
            <title>
              {pt.label}: {formatQualityPct(pt.variant.qualityScore)} quality,{" "}
              {formatBenchmarkCost(pt.variant.medianCostUsd)},{" "}
              {formatBenchmarkLatency(pt.variant.medianLatencyMs)}
            </title>
            {pt.ciTopY !== pt.ciBottomY && (
              <>
                <line
                  className="sf-pareto__ci"
                  x1={pt.cx}
                  x2={pt.cx}
                  y1={pt.ciTopY}
                  y2={pt.ciBottomY}
                />
                <line
                  className="sf-pareto__ci"
                  x1={pt.cx - 4}
                  x2={pt.cx + 4}
                  y1={pt.ciTopY}
                  y2={pt.ciTopY}
                />
                <line
                  className="sf-pareto__ci"
                  x1={pt.cx - 4}
                  x2={pt.cx + 4}
                  y1={pt.ciBottomY}
                  y2={pt.ciBottomY}
                />
              </>
            )}
            {selected && (
              <circle
                cx={pt.cx}
                cy={pt.cy}
                r={11}
                fill="none"
                stroke="var(--sf-accent)"
                strokeWidth={2}
                opacity={0.45}
              />
            )}
            <circle
              cx={pt.cx}
              cy={pt.cy}
              r={pt.isPareto ? 6.5 : 5}
              fill={fill}
              stroke="var(--sf-surface)"
              strokeWidth={1.8}
            />
            <text
              className="sf-pareto__label"
              x={pt.cx + (pt.cx > plotRight - 110 ? -9 : 9)}
              y={pt.cy - 6}
              textAnchor={pt.cx > plotRight - 110 ? "end" : "start"}
            >
              {pt.label}
            </text>
          </a>
        );
      })}
    </svg>
  );
}
