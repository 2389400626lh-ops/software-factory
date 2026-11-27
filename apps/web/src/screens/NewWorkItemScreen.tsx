/**
 * New work item (§8): describe the work, see the cost estimate with its range and basis, then
 * start the run. Submitting an open work item's exact title again opens the run it already has.
 */
import { Link, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { WorkItemForm } from "@/components/agent/WorkItemForm";
import { EmptyState } from "@/components/ui/empty-state";
import { toast } from "@/components/ui/toaster";
import { useFactory, useNode, useViewer, useWorkflows } from "@/data/react";
import { isReplica, mayCreateWork, replicaText, roleNeeded } from "@/model/access";
import {
  canSubmit,
  EMPTY_DRAFT,
  type EstimateState,
  requestKey,
  requestOf,
  type WorkItemDraft,
} from "@/model/work-item";

/**
 * Team mode: starting work needs the requester role, and a read replica starts nothing; both are
 * told why instead of a form the server would refuse. Solo: the form, as before.
 */
export function NewWorkItemScreen() {
  const viewer = useViewer();
  const node = useNode();
  if (!mayCreateWork(viewer, node))
    return (
      <div className="sf-page sf-page--narrow">
        <EmptyState
          title="You can't start work here"
          text={isReplica(node) ? replicaText(node) : roleNeeded("work_items.create")}
          action={<Link to="/work-items">Back to the work items</Link>}
          tall
        />
      </div>
    );
  return <NewWorkItemForm />;
}

function NewWorkItemForm() {
  const { client } = useFactory();
  const navigate = useNavigate();
  const flows = useWorkflows();
  const [draft, setDraft] = useState<WorkItemDraft>(EMPTY_DRAFT);
  const [estimate, setEstimate] = useState<EstimateState>({ status: "none" });
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);

  const ask = async () => {
    setTried(true);
    const forKey = requestKey(draft);
    setEstimate({ status: "loading", forKey });
    const r = await client.estimate(requestOf(draft));
    // Keep the answer only if it is still the latest question
    setEstimate((now) =>
      now.status === "loading" && now.forKey === forKey
        ? r.ok
          ? { status: "ready", forKey, estimate: r.value }
          : { status: "failed", forKey, error: r.error }
        : now,
    );
  };

  const start = async () => {
    if (!canSubmit(draft, estimate).enabled) return;
    setBusy(true);
    const r = await client.createWorkItem(requestOf(draft));
    setBusy(false);
    if (!r.ok) return toast.error("Not started", { description: r.error });
    if (r.value.duplicate)
      toast.info("This is already being worked on", {
        description: "An open work item with the same title has a run. Opening it.",
      });
    else toast.success("Run started", { description: "Triage comes first." });
    navigate({ to: "/runs/$runId", params: { runId: r.value.runId } });
  };

  // Only workflows a person can start from here: the ones that take web requests
  const names = (flows.data ?? [])
    .filter((w) => w.intake.some((i) => i.source.startsWith("web")))
    .map((w) => w.name);

  return (
    <div className="sf-page sf-page--narrow">
      <nav className="sf-crumbs" aria-label="Breadcrumb">
        <Link to="/work-items">Work items</Link> <span aria-hidden="true">/</span> New
      </nav>
      <header className="sf-page__head">
        <h1>New work item</h1>
      </header>
      <p className="sf-muted">
        An agent triages it, plans it when it isn't small, and implements it in a sandbox. Gates
        check the result, and nothing is merged without an approval.
      </p>
      <WorkItemForm
        draft={draft}
        onChange={setDraft}
        estimate={estimate}
        workflows={names}
        showErrors={tried}
        busy={busy}
        onEstimate={ask}
        onSubmit={start}
      />
    </div>
  );
}
