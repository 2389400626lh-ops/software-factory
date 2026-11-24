/**
 * Run detail (docs/architecture-plan.md §5.10 item 4): a header with the stage rail, then tabs.
 * Decision, Gates, Timeline and Trace are complete; Artifact, Approvals and Sandbox are thinner.
 * perf.optimize runs get a Fanout tab with the live search. Verify-only runs (a PR checked by the
 * gates, no agent, no approval) open on Gates, and the tabs that don't apply say so.
 */
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { RiskBadge, RunStateBadge, StageRail } from "@/components/bits";
import { Badge } from "@/components/ui/badge";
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

/** Verify-only runs: what applies first, then the tabs that don't apply. */
const VERIFY_ONLY_TABS: readonly RunTab[] = [
  "gates",
  "artifact",
  "timeline",
  "decision",
  "approvals",
  "sandbox",
  "trace",
];

/** Tabs that have nothing to show on a verify-only run, and why. */
export const NOT_FOR_VERIFY_ONLY: Partial<Record<RunTab, string>> = {
  decision:
    "Nobody approves a verify-only run here: the factory only checks the pull request, and its evidence card goes to the PR as a check run. Whoever merges the PR decides, on GitHub.",
  approvals:
    "A verify-only run has no approval stage, so there is no quorum, policy or audit trail of decisions.",
  sandbox:
    "No agent works on a verify-only run, so no sandbox is leased. The gates run in a separate verifier sandbox, listed on the Gates tab.",
  trace:
    "There are no agent steps to trace: no tokens and no model cost. Gate durations are on the Gates tab.",
};

export function RunDetailScreen() {
  const { runId } = useParams({ from: "/runs/$runId" });
  const search = useSearch({ from: "/runs/$runId" });
  const navigate = useNavigate();
  const { data: run, loading, error } = useRun(runId);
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
  if (!run && error) {
    return (
      <div className="sf-page">
        <EmptyState
          title="Couldn't load this run"
          text={error}
          action={<Link to="/runs">All runs</Link>}
        />
      </div>
    );
  }
  if (!run) {
    return (
      <div className="sf-page">
        <EmptyState
          title="No such run"
          text={`There is no run ${runId}.`}
          action={<Link to="/runs">All runs</Link>}
        />
      </div>
    );
  }

  const verifyOnly = run.verifyOnly === true;
  const defaultTab: RunTab = verifyOnly
    ? "gates"
    : run.fanout && run.state === "running"
      ? "fanout"
      : "decision";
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

  const tabs = verifyOnly ? VERIFY_ONLY_TABS : RUN_TABS.filter((t) => t !== "fanout" || run.fanout);
  const options = tabs.map((t) => ({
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
          {verifyOnly ? (
            <Badge tone="info" data-verify-only>
              verify-only
            </Badge>
          ) : (
            <span>autonomy: {run.autonomy}</span>
          )}
          <span className="sf-mono">
            {verifyOnly
              ? `${money(run.costUsd)} · ${minutes(run.wallMinutes)} wall`
              : `${money(run.costUsd)} · ${minutes(run.agentMinutes)} agent / ${minutes(run.wallMinutes)} wall`}
          </span>
          <span className="sf-muted">
            {verifyOnly
              ? `${run.artifact?.label ?? run.workItem.ref}${run.artifact?.repo ? ` · ${run.artifact.repo}` : ""}`
              : `requested by ${people.get(run.requesterId)?.name ?? run.requesterId} · ${run.workItem.ref}`}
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
  const notApplicable = run.verifyOnly ? NOT_FOR_VERIFY_ONLY[tab] : undefined;
  if (notApplicable)
    return (
      <EmptyState
        title={`${tab.charAt(0).toUpperCase()}${tab.slice(1)} doesn't apply to verify-only runs`}
        text={notApplicable}
        icon={null}
        data-not-applicable={tab}
      />
    );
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
