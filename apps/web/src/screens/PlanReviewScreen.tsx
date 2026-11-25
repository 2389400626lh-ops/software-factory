/**
 * Plan review, its own screen (§8): the plan's Markdown from the blob store, comments on its
 * lines, and Approve or Request changes bound to the plan's hash. When a revision comes back, it
 * shows what was asked for and what changed since the version that was commented on.
 *
 * Written for people who don't read diffs: nothing is implemented until the plan is approved.
 */
import type { PlanComment } from "@agentrail/contracts";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { useEffect, useMemo, useRef, useState } from "react";
import { DecisionControls } from "@/components/agent/DecisionControls";
import { LineComments } from "@/components/agent/LineComments";
import { PlanDiff } from "@/components/agent/PlanDiff";
import { PlanDocument } from "@/components/agent/PlanDocument";
import { PlanHistory } from "@/components/agent/PlanHistory";
import { Hash, RiskBadge, RunStateBadge, Section } from "@/components/bits";
import { EmptyState } from "@/components/ui/empty-state";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { Skeleton } from "@/components/ui/skeleton";
import { toast } from "@/components/ui/toaster";
import { useBlob, useFactory, useNow, useRun } from "@/data/react";
import { relative } from "@/lib/format";
import {
  approvalAvailability,
  approvalOfPlan,
  type DecisionDraft,
  decisionInput,
  feedbackOn,
  mayWithdraw,
  planHistory,
  planVersions,
  putComment,
  removeComment,
} from "@/model/decisions";
import { addedLines, diffLines } from "@/model/line-diff";
import { parseMarkdown } from "@/model/markdown";

type View = "plan" | "changes";

export function PlanReviewScreen() {
  const { runId } = useParams({ from: "/runs/$runId/plan" });
  const { client } = useFactory();
  const navigate = useNavigate();
  const now = useNow(30_000);
  const { data: run, loading, error, reload } = useRun(runId);
  const versions = useMemo(
    () => (run ? planVersions(run) : { all: [] as never[] }),
    [run],
  ) as ReturnType<typeof planVersions>;
  const plan = versions.current;
  const text = useBlob(plan?.hash);
  const before = useBlob(versions.previous?.hash);
  const [comments, setComments] = useState<PlanComment[]>([]);
  const [view, setView] = useState<View>("plan");
  const [busy, setBusy] = useState(false);

  // Comments anchor to lines of one version: a new version makes them point at the wrong lines
  const shownHash = useRef(plan?.hash);
  useEffect(() => {
    if (shownHash.current !== undefined && plan?.hash !== shownHash.current) {
      setComments((c) => {
        if (c.length > 0)
          toast.info("The plan changed", {
            description: "Your draft comments were on the previous version and were cleared.",
          });
        return [];
      });
      setView("plan");
    }
    shownHash.current = plan?.hash;
  }, [plan?.hash]);

  const lines = useMemo(
    () => (text.status === "ready" ? parseMarkdown(text.blob.text) : []),
    [text],
  );
  const diff = useMemo(
    () =>
      text.status === "ready" && before.status === "ready"
        ? diffLines(before.blob.text, text.blob.text)
        : undefined,
    [text, before],
  );
  const changed = useMemo(() => (diff ? addedLines(diff) : undefined), [diff]);

  if (loading)
    return (
      <div className="sf-page">
        <Skeleton height={28} width="40%" />
        <Skeleton height={320} />
      </div>
    );
  if (!run)
    return (
      <div className="sf-page">
        <EmptyState
          title={error ? "Couldn't load this run" : "No such run"}
          text={error ?? `There is no run ${runId}.`}
          action={<Link to="/runs">All runs</Link>}
        />
      </div>
    );
  if (!plan)
    return (
      <div className="sf-page">
        <EmptyState
          title="This run has no plan"
          text="Low-risk work skips the plan stage, and a run that is still in triage hasn't written one yet."
          action={
            <Link to="/runs/$runId" params={{ runId }}>
              Back to the run
            </Link>
          }
        />
      </div>
    );

  const approval = approvalOfPlan(run, plan);
  const waiting = approval?.status === "open" && run.state === "awaiting_approval";
  const availability = approvalAvailability(waiting ? approval : undefined, client.capabilities);
  const asked = feedbackOn(approvalOfPlan(run, versions.previous));
  const history = planHistory(run);
  const version = versions.all.findIndex((a) => a.hash === plan.hash) + 1;

  const decide = async (draft: DecisionDraft) => {
    if (!approval) return;
    setBusy(true);
    // Bound to the approval and the plan hash on screen, never to whatever is current by now
    const r = await client.decide(decisionInput(run.id, approval, draft));
    setBusy(false);
    if (!r.ok) {
      toast.error("Not recorded", { description: r.error });
      if (r.code === "stale_binding" || r.code === "already_decided") reload();
      return;
    }
    toast.success(
      draft.decision === "approve"
        ? "Plan approved"
        : draft.decision === "reject"
          ? approval.viewer.canWithdraw
            ? "Request withdrawn"
            : "Plan rejected"
          : "Sent back to the agent",
      {
        description:
          draft.decision === "approve"
            ? "The agent starts implementing it."
            : draft.decision === "reject"
              ? "The run has ended."
              : "A revised plan will come back to you.",
      },
    );
    navigate({ to: "/runs/$runId", params: { runId: run.id } });
  };

  return (
    <div className="sf-page sf-planreview">
      <nav className="sf-crumbs" aria-label="Breadcrumb">
        <Link to="/runs">Runs</Link> <span aria-hidden="true">/</span>{" "}
        <Link to="/runs/$runId" params={{ runId: run.id }}>
          <code>{run.id}</code>
        </Link>{" "}
        <span aria-hidden="true">/</span> Plan
      </nav>
      <header className="sf-run__head">
        <h1>Plan: {run.title}</h1>
        <div className="sf-run__meta">
          <span>
            version {version} of {versions.all.length}
          </span>
          <Hash value={plan.hash} />
          <RiskBadge risk={run.risk} long />
          <RunStateBadge state={run.state} />
          <span className="sf-muted">
            written by the agent {relative(Date.parse(plan.createdAt), now)}
            {run.request
              ? ` · requested by ${run.request.requester.displayName ?? run.request.requester.id}`
              : ""}
          </span>
        </div>
        <p className="sf-muted">
          {waiting
            ? "Nothing is implemented until this plan is approved. Comment on any line; your comments go to the agent when you request changes."
            : "This plan isn't waiting for a decision."}
        </p>
      </header>

      {asked.length > 0 && (
        <Section title={`What was asked for on version ${version - 1}`}>
          {asked.map((f) => (
            <div key={`${f.by}:${f.at}`} className="sf-feedback">
              <p>
                <strong>{f.by}</strong>{" "}
                <span className="sf-muted">{relative(Date.parse(f.at), now)}</span>
                {f.comment && <>: “{f.comment}”</>}
              </p>
              <LineComments comments={f.comments} />
            </div>
          ))}
        </Section>
      )}

      {versions.previous && (
        <SegmentedControl<View>
          aria-label="What to show"
          size="sm"
          value={view}
          onChange={setView}
          options={[
            { value: "plan", label: `Plan (version ${version})` },
            { value: "changes", label: `Changes since version ${version - 1}` },
          ]}
        />
      )}

      {text.status === "loading" && <Skeleton height={320} />}
      {text.status === "failed" && (
        <EmptyState title="Couldn't load the plan's text" text={text.error} icon={null} />
      )}
      {text.status === "ready" && view === "plan" && (
        <PlanDocument
          lines={lines}
          comments={comments}
          changed={changed}
          editable={availability.enabled}
          onPut={(c) => setComments((list) => putComment(list, c))}
          onRemove={(line) => setComments((list) => removeComment(list, line))}
        />
      )}
      {text.status === "ready" &&
        view === "changes" &&
        (diff ? (
          <PlanDiff ops={diff} />
        ) : before.status === "failed" ? (
          <p className="sf-muted">
            The previous version's text isn't stored any more: {before.error}
          </p>
        ) : (
          <Skeleton height={200} />
        ))}

      {approval && waiting ? (
        <Section title="Your decision">
          <DecisionControls
            key={approval.approvalId}
            availability={availability}
            rules={approval.rules}
            canWithdraw={mayWithdraw(approval, client.capabilities)}
            subject={`this plan (version ${version})`}
            bindsTo={approval.bindsTo}
            comments={comments}
            busy={busy}
            onDecide={decide}
          />
        </Section>
      ) : (
        approval && (
          <p className="sf-muted" data-approval-status={approval.status}>
            {approvalAvailability(approval, client.capabilities).enabled
              ? ""
              : (approvalAvailability(approval, client.capabilities) as { reason: string }).reason}
            .{" "}
            <Link to="/runs/$runId" params={{ runId: run.id }} search={{ tab: "approvals" }}>
              See the decisions
            </Link>
          </p>
        )
      )}

      {history.some((v) => v.decisions.length > 0) && (
        <Section title="Review history">
          <PlanHistory history={history} current={plan.hash} />
        </Section>
      )}
    </div>
  );
}
