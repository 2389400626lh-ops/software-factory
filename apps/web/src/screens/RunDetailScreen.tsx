/**
 * Run detail (docs/architecture-plan.md §5.10 item 4): a header with the stage rail, then tabs.
 * Decision, Gates, Timeline and Trace are complete; Artifact, Approvals and Sandbox are thinner.
 * perf.optimize runs get a Fanout tab with the live search. Verify-only runs (a PR checked by the
 * gates, no agent, no approval) open on Gates, and the tabs that don't apply say so.
 */
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import { RunPhaseNote } from "@/components/agent/RunPhase";
import { RiskBadge, RunStateBadge, StageRail } from "@/components/bits";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/ui/empty-state";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Loading, Skeleton } from "@/components/ui/skeleton";
import { useCaps, useMe, useNow, usePeople, useRun } from "@/data/react";
import { minutes, money, relative } from "@/lib/format";
import { currentEvidence, quorumStatus } from "@/model/approval";
import { approvalAvailability, openApprovalOf, quorumOf } from "@/model/decisions";
import { limitsLine } from "@/model/limits";
import { phaseOf } from "@/model/phase";
import type { RunDetail } from "@/model/types";
import { AgentDecisionTab } from "./run/AgentDecisionTab.tsx";
import { DecisionTab } from "./run/DecisionTab.tsx";
import { GatesTab } from "./run/GatesTab.tsx";
import { RUN_TABS, type RunTab } from "./run/tabs.ts";

export { RUN_TABS, type RunTab } from "./run/tabs.ts";

const ApprovalsTab = lazy(() =>
  import("./run/ApprovalsTab.tsx").then((m) => ({ default: m.ApprovalsTab })),
);
const ArtifactTab = lazy(() =>
  import("./run/ArtifactTab.tsx").then((m) => ({ default: m.ArtifactTab })),
);
const FanoutTab = lazy(() => import("./run/FanoutTab.tsx").then((m) => ({ default: m.FanoutTab })));
const SandboxTab = lazy(() =>
  import("./run/SandboxTab.tsx").then((m) => ({ default: m.SandboxTab })),
);
const TimelineTab = lazy(() =>
  import("./run/TimelineTab.tsx").then((m) => ({ default: m.TimelineTab })),
);
const TraceTab = lazy(() => import("./run/TraceTab.tsx").then((m) => ({ default: m.TraceTab })));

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
  const caps = useCaps(run?.requesterId);
  const now = useNow(30_000);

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
  // Agent runs: the server says who may decide, and its approval carries the quorum
  const serverApproval = run.approvalViews?.at(-1);
  const openApproval = openApprovalOf(run);
  const serverQuorum = serverApproval
    ? quorumOf(serverApproval).reduce(
        (sum, g) => ({ have: sum.have + g.have, need: sum.need + g.need }),
        { have: 0, need: 0 },
      )
    : null;
  const waitingOn = openApproval
    ? `awaiting ${approvalAvailability(openApproval, caps).enabled ? "you" : "approvers"} (${openApproval.policy.replace(/_/g, " ")})`
    : run.policy && run.state === "awaiting_approval"
      ? `awaiting ${run.policy.eligible.includes(me.id) && run.requesterId !== me.id ? "you" : "approvers"} (${run.policy.groupLabel})`
      : null;

  const phase = phaseOf(run);
  const limits = limitsLine(run);

  const tabs = verifyOnly ? VERIFY_ONLY_TABS : RUN_TABS.filter((t) => t !== "fanout" || run.fanout);
  const options = tabs.map((t) => ({
    value: t,
    controls: `tab-${t}`,
    label:
      t === "gates"
        ? `Gates ${run.gates.passed}/${gatesCount}`
        : t === "approvals" && (serverQuorum ?? q)
          ? `Approvals ${(serverQuorum ?? q)?.have}/${(serverQuorum ?? q)?.need}`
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
          <RunStateBadge state={run.state} phase={phase} />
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
          {limits && (
            <button
              type="button"
              className="sf-linkish sf-s"
              data-s={
                limits.state === "over" ? "fail" : limits.state === "near" ? "waiting" : "neutral"
              }
              data-limits-line={limits.state}
              title="Spend against this run's limits"
              onClick={() => setTab("sandbox")}
            >
              limits: {limits.text}
            </button>
          )}
          <span className="sf-muted">
            {verifyOnly
              ? `${run.artifact?.label ?? run.workItem.ref}${run.artifact?.repo ? ` · ${run.artifact.repo}` : ""}`
              : `requested by ${people.get(run.requesterId)?.name ?? run.requesterId} · ${run.workItem.ref}`}
          </span>
        </div>
        {verifyOnly && <ForgeStatus run={run} />}
        {phase && <RunPhaseNote phase={phase} now={now} />}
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
        <Suspense
          fallback={
            <Loading label={`Loading ${tab} tab`}>
              <Skeleton height={200} />
            </Loading>
          }
        >
          <TabBody tab={tab} run={run} onTab={setTab} />
        </Suspense>
      </div>
    </div>
  );
}

/**
 * Where a verify-only run's pull request stands on GitHub, in one plain sentence. There is no
 * factory approval for these runs: a person merging the PR on GitHub is the approval, and
 * `change.resolved` ends the run (docs/phase-1/plan.md, Wave 2 decisions).
 */
export function ForgeStatus({ run, now = Date.now() }: { run: RunDetail; now?: number }) {
  const pr = run.artifact?.pr;
  const prText = pr ? `PR #${pr.number}` : (run.artifact?.label ?? "the pull request");
  const prLink = (url: string | undefined) =>
    url ? (
      <a href={url} target="_blank" rel="noreferrer">
        {prText}
      </a>
    ) : (
      prText
    );
  const r = run.resolution;
  if (r) {
    const by = r.by ? ` by ${r.by}` : "";
    return (
      <p className="sf-run__forge" data-forge-status={r.reverted ? "reverted" : r.kind}>
        {r.kind === "merged" ? (
          <>
            {prLink(r.url ?? pr?.url)} was merged on GitHub{by}{" "}
            <time dateTime={new Date(r.at).toISOString()}>{relative(r.at, now)}</time>.
            {r.reverted && (
              <>
                {" "}
                It was reverted
                {r.reverted.by ? ` by ${r.reverted.by}` : ""}{" "}
                <time dateTime={new Date(r.reverted.at).toISOString()}>
                  {relative(r.reverted.at, now)}
                </time>
                .
              </>
            )}
          </>
        ) : (
          <>
            {prLink(r.url ?? pr?.url)} was closed on GitHub without merging{by}{" "}
            <time dateTime={new Date(r.at).toISOString()}>{relative(r.at, now)}</time>.
          </>
        )}
      </p>
    );
  }
  if (run.state === "awaiting_approval") {
    return (
      <p className="sf-run__forge" data-forge-status="awaiting_merge">
        The gates passed. Waiting for someone to merge {prLink(pr?.url)} on GitHub: for a
        verify-only run, that merge is the approval.
      </p>
    );
  }
  return null;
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
      // An agent run's approvals come from the server with the viewer's rights
      return run.approvalViews ? (
        <AgentDecisionTab run={run} onTab={onTab} />
      ) : (
        <DecisionTab run={run} onTab={onTab} />
      );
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
