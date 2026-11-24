/**
 * Insights (minimal): cost per accepted outcome, autonomy %, approval latency, acceptance; and a
 * ledger of what effectors changed. Numbers come from model/insights.ts over the fixture ledger.
 */
import { AgentLedger, type LedgerEntry } from "@/components/ui/agent-ledger";
import { ChangeSummary } from "@/components/ui/change-summary";
import { Skeleton } from "@/components/ui/skeleton";
import { StatCard } from "@/components/ui/stat-card";
import { toast } from "@/components/ui/toaster";
import { TrendChart } from "@/components/ui/trend-chart";
import { useLedger, useRuns } from "@/data/react";
import { minutes, money } from "@/lib/format";
import {
  acceptance,
  approvalLatency,
  autonomyPercent,
  costPerAccepted,
  costPerAcceptedByKind,
  type LedgerOutcome,
  weekly,
} from "@/model/insights";

const pctChange = (series: (number | null)[]): number | undefined => {
  const [prev, last] = series.slice(-2);
  if (prev == null || last == null || prev === 0) return undefined;
  return +((100 * (last - prev)) / prev).toFixed(1);
};

export function InsightsScreen() {
  const ledger = useLedger();
  const runs = useRuns();
  if (!ledger.data) {
    return (
      <div className="sf-page">
        <Skeleton height={120} />
      </div>
    );
  }
  const rows = ledger.data;
  const weeks = [...new Set(rows.map((r) => r.week))].sort((a, b) => a - b);
  const labels = weeks.map((w) => `W${w}`);
  const last = rows.filter((r) => r.week === weeks.at(-1));
  const cpa = weekly(rows, weeks, costPerAccepted);
  const auto = weekly(rows, weeks, autonomyPercent);
  const p50 = weekly(rows, weeks, (r: LedgerOutcome[]) => approvalLatency(r).p50);
  const untouched = weekly(rows, weeks, (r: LedgerOutcome[]) => acceptance(r)?.untouched ?? null);
  const byKind = costPerAcceptedByKind(rows);
  const acc = acceptance(last);
  const lat = approvalLatency(last);

  const spark = (label: string, values: (number | null)[]) => (
    <TrendChart
      variant="sparkline"
      labels={labels}
      series={[{ label, values }]}
      label={`${label} per week`}
    />
  );

  const effects: LedgerEntry[] = (runs.data ?? [])
    .filter(
      (r) => r.state === "succeeded" || r.state === "applying" || r.state === "verifying_live",
    )
    .slice(0, 6)
    .map((r) => ({
      id: r.id,
      action: r.template.name.startsWith("devops") ? "Applied plan" : "Merged PR",
      target: r.title,
      system: r.template.name.startsWith("devops") ? "Terraform" : "GitHub",
      at: r.updatedAt,
      detail: `${r.template.name} v${r.template.version} · ${money(r.costUsd)}`,
      reversible: true,
    }));

  return (
    <div className="sf-page">
      <header className="sf-page__head">
        <h1>Insights</h1>
        <span className="sf-muted">Last {weeks.length} weeks · fixture ledger</span>
      </header>
      <div className="sf-stats">
        <StatCard
          label="Cost per accepted outcome"
          value={cpa.at(-1) ?? 0}
          format={(n) => money(n)}
          change={pctChange(cpa)}
          changeLabel="vs last week"
          lowerIsBetter
          chart={spark("Cost per accepted", cpa)}
          footer="All spend, including work that didn't land, over accepted runs"
        />
        <StatCard
          label="Autonomy"
          value={`${Math.round(auto.at(-1) ?? 0)}%`}
          change={pctChange(auto)}
          changeLabel="vs last week"
          chart={spark("Autonomy %", auto)}
          footer="Approvals made by auto mode (low tier, earned)"
        />
        <StatCard
          label="Approval latency, p50"
          value={lat.p50 !== null ? minutes(lat.p50) : "—"}
          change={pctChange(p50)}
          changeLabel="vs last week"
          lowerIsBetter
          chart={spark("Approval latency p50 (min)", p50)}
          footer={lat.p90 !== null ? `p90 ${minutes(lat.p90)}` : undefined}
        />
        <StatCard
          label="Accepted untouched"
          value={`${Math.round(acc?.untouched ?? 0)}%`}
          change={pctChange(untouched)}
          changeLabel="vs last week"
          chart={spark("Untouched %", untouched)}
          footer={
            acc
              ? `after edits ${Math.round(acc.afterEdits)}% · reverted ${Math.round(acc.reverted)}%`
              : undefined
          }
        />
      </div>
      <div className="sf-insights__grid">
        <section className="sf-card-pad" aria-labelledby="by-kind">
          <h2 id="by-kind" className="sf-h">
            Cost per accepted outcome, by kind of task
          </h2>
          <TrendChart
            variant="bar"
            label="Cost per accepted outcome by task kind"
            labels={byKind.map((k) => k.kind)}
            tooltipLabels={byKind.map((k) => `${k.kind} · ${k.runs} runs`)}
            series={[
              {
                label: "Cost per accepted",
                values: byKind.map((k) => (k.value === null ? null : +k.value.toFixed(2))),
              },
            ]}
            format={(n) => money(n)}
            height={180}
          />
        </section>
        <ChangeSummary
          title="What changed"
          period="This week"
          changes={[
            {
              label: "Cost per accepted",
              change: `${money(cpa.at(-1) ?? 0)}, was ${money(cpa.at(-2) ?? 0)}`,
              tone: (cpa.at(-1) ?? 0) <= (cpa.at(-2) ?? 0) ? "good" : "bad",
              direction: (cpa.at(-1) ?? 0) <= (cpa.at(-2) ?? 0) ? "down" : "up",
            },
            {
              label: "Autonomy",
              change: `${Math.round(auto.at(-1) ?? 0)}% of approvals`,
              tone: "neutral",
              direction: "up",
            },
            {
              label: "Review minutes",
              change: `${last.reduce((s, r) => s + r.reviewMinutes, 0)} min of human review`,
              tone: "neutral",
            },
          ]}
        />
      </div>
      <AgentLedger
        title="Recent effects"
        agent="effectors"
        entries={effects}
        onUndo={(ids) =>
          toast.info(`Revert ${ids.length > 1 ? "PRs" : "PR"} opened`, {
            description: "A revert goes through review again (fixture).",
          })
        }
      />
    </div>
  );
}
