/**
 * Run detail (docs/architecture-plan.md §5.10 item 4): a header with the stage rail, then tabs.
 * Decision, Gates, Timeline and Trace are complete; Artifact, Approvals and Sandbox are thinner.
 * perf.optimize runs get a Fanout tab with the live search.
 */
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { RiskBadge, RunStateBadge, StageRail } from "@/components/bits";
import { EmptyState } from "@/components/ui/empty-state";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Skeleton } from "@/components/ui/skeleton";
import { useMe, usePeople, useRun } from "@/data/react";
import { minutes, money } from "@/lib/format";
import { currentEvidence, quorumStatus } from "@/model/approval";
import type { RunDetail } from "@/model/types";
import { ApprovalsTab } from "./run/ApprovalsTab";
import { ArtifactTab } from "./run/ArtifactTab";
import { DecisionTab } from "./run/DecisionTab";
import { FanoutTab } from "./run/FanoutTab";
import { GatesTab } from "./run/GatesTab";
import { SandboxTab } from "./run/SandboxTab";
import { TimelineTab } from "./run/TimelineTab";
import { TraceTab } from "./run/TraceTab";

export const RUN_TABS = [
  "decision",
  "fanout",
  "artifact",
  "gates",
  "approvals",
  "timeline",
  "trace",
  "sandbox",
] as const;
export type RunTab = (typeof RUN_TABS)[number];

export function RunDetailScreen() {
  const { runId } = useParams({ from: "/runs/$runId" });
  const search = useSearch({ from: "/runs/$runId" });
  const navigate = useNavigate();
  const { data: run, loading } = useRun(runId);
  const people = usePeople();
  const me = useMe();

  if (loading) {
    return (
      <div className="sf-page">
        <Skeleton height={28} width="40%" />
        <Skeleton height={200} />
      </div>
    );
  }
  if (!run) {
    return (
      <div className="sf-page">
        <EmptyState
          title="No such run"
          text={`There is no run ${runId} in the fixtures.`}
          action={<Link to="/runs">All runs</Link>}
        />
      </div>
    );
  }

  const defaultTab: RunTab = run.fanout && run.state === "running" ? "fanout" : "decision";
  const tab = search.tab && (search.tab !== "fanout" || run.fanout) ? search.tab : defaultTab;
  const setTab = (t: RunTab) =>
    navigate({ to: "/runs/$runId", params: { runId }, search: { tab: t }, replace: true });

  const gatesCount = run.artifact ? currentEvidence(run.evidence, run.artifact.hash).length : 0;
  const q =
    run.policy && run.artifact
      ? quorumStatus(run, run.policy, run.approvals, run.artifact, people)
      : null;
  const waitingOn =
    run.policy && run.state === "awaiting_approval"
      ? `awaiting ${run.policy.eligible.includes(me.id) && run.requesterId !== me.id ? "you" : "approvers"} (${run.policy.groupLabel})`
      : null;

  const options = RUN_TABS.filter((t) => t !== "fanout" || run.fanout).map((t) => ({
    value: t,
    controls: `tab-${t}`,
    label:
      t === "gates"
        ? `Gates ${run.gates.passed}/${gatesCount}`
        : t === "approvals" && q
          ? `Approvals ${q.have}/${q.need}`
          : t.charAt(0).toUpperCase() + t.slice(1),
  }));

  return (
    <div className="sf-page sf-run">
      <nav className="sf-crumbs" aria-label="Breadcrumb">
        <Link to="/runs">Runs</Link> <span aria-hidden="true">/</span> <code>{run.id}</code>
      </nav>
      <header className="sf-run__head">
        <h1>{run.title}</h1>
        <div className="sf-run__meta">
          <code>
            run {run.id} · {run.template.name} v{run.template.version}
          </code>
          <RiskBadge risk={run.risk} long />
          <RunStateBadge state={run.state} />
          {run.blocked && (
            <code className="sf-s" data-s="blocked">
              {run.blocked.reason}
            </code>
          )}
          {waitingOn && <span>{waitingOn}</span>}
          <span>autonomy: {run.autonomy}</span>
          <span className="sf-mono">
            {money(run.costUsd)} · {minutes(run.agentMinutes)} agent / {minutes(run.wallMinutes)}{" "}
            wall
          </span>
          <span className="sf-muted">
            requested by {people.get(run.requesterId)?.name ?? run.requesterId} · {run.workItem.ref}
          </span>
        </div>
        <StageRail stages={run.stages} labeled />
      </header>

      <SegmentedControl<RunTab>
        kind="tabs"
        variant="underline"
        aria-label="Run detail"
        value={tab}
        onChange={setTab}
        options={options}
      />
      <div id={`tab-${tab}`} role="tabpanel" className="sf-run__panel">
        <TabBody tab={tab} run={run} onTab={setTab} />
      </div>
    </div>
  );
}

function TabBody({ tab, run, onTab }: { tab: RunTab; run: RunDetail; onTab: (t: RunTab) => void }) {
  switch (tab) {
    case "decision":
      return <DecisionTab run={run} onTab={onTab} />;
    case "fanout":
      return <FanoutTab run={run} />;
    case "artifact":
      return <ArtifactTab run={run} />;
    case "gates":
      return <GatesTab run={run} />;
    case "approvals":
      return <ApprovalsTab run={run} />;
    case "timeline":
      return <TimelineTab run={run} />;
    case "trace":
      return <TraceTab run={run} />;
    case "sandbox":
      return <SandboxTab run={run} />;
  }
}
