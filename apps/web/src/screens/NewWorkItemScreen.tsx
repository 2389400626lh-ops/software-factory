/**
 * New work item (§8): describe the work, see the cost estimate with its range and basis, then
 * start the run. Submitting an open work item's exact title again opens the run it already has.
 */
import { Link, useNavigate } from "@tanstack/react-router";
import { useState } from "react";
import { WorkItemForm } from "@/components/agent/WorkItemForm";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/ui/empty-state";
import { toast } from "@/components/ui/toaster";
import { useFactory, useNode, useViewer, useWorkflows } from "@/data/react";
import {
  canStartHostedWork,
  type HostedSessionResponse,
  type ModelKeyView,
  missingSetupSteps,
} from "@/hosted/client";
import {
  modelProviders,
  readModelKeys,
  readRepos,
  useHosted,
  useHostedWorkspace,
  useWorkspaceQuery,
} from "@/hosted/context";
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
  const hosted = useHosted();
  const hostedReadOnly = hosted !== null && !canStartHostedWork(hosted.workspace.role);
  if (hostedReadOnly || !mayCreateWork(viewer, node))
    return (
      <div className="sf-page sf-page--narrow">
        <EmptyState
          title="You can't start work here"
          text={
            hostedReadOnly
              ? "Workspace owners, admins and maintainers can start work."
              : isReplica(node)
                ? replicaText(node)
                : roleNeeded("work_items.create")
          }
          action={<Link to="/work-items">Back to the work items</Link>}
          tall
        />
      </div>
    );
  return hosted ? <HostedWorkItemForm /> : <NewWorkItemForm />;
}

function HostedWorkItemForm() {
  const { client, workspace, executorMode } = useHostedWorkspace();
  const keys = useWorkspaceQuery(client, workspace.id, readModelKeys);
  const repos = useWorkspaceQuery(client, workspace.id, readRepos);
  const onlineRunnerCount = workspace.onlineRunnerCount ?? 0;
  const missing = missingSetupSteps({
    modelKeyCount: keys.data?.length ?? workspace.modelKeyCount,
    repoCount: repos.data?.length ?? workspace.repoCount,
    onlineRunnerCount,
  });
  const setupMessage = missing.includes("model key")
    ? `Add a model credential or connect a local runner${missing.includes("repository") ? ", and connect a repository" : ""}.`
    : "Connect a repository before starting a run.";
  if (missing.length > 0) {
    return (
      <div className="sf-page sf-page--narrow">
        <h1>New work item</h1>
        <EmptyState
          title="Finish workspace setup"
          text={setupMessage}
          action={
            <Link className="sf-linkbutton" to="/setup">
              Open workspace setup
            </Link>
          }
        />
      </div>
    );
  }
  const error = keys.error || repos.error;
  if (!keys.data || !repos.data) {
    return (
      <div className="sf-page sf-page--narrow">
        <h1>New work item</h1>
        {error ? (
          <div className="sf-hosted-actions">
            <p role="alert">{error}</p>
            <Button
              variant="secondary"
              onClick={() => {
                if (keys.error) keys.retry();
                if (repos.error) repos.retry();
              }}
            >
              Retry
            </Button>
          </div>
        ) : (
          <p role="status" className="sf-muted">
            Loading workspace credentials and repositories…
          </p>
        )}
      </div>
    );
  }
  const repositories = [...new Set(repos.data.map((repo) => repo.fullName))];
  return (
    <NewWorkItemForm
      repositories={repositories}
      modelKey={keys.data[0]}
      execution={onlineRunnerCount > 0 ? "local_runner" : executorMode}
    />
  );
}

type ExecutionMode = HostedSessionResponse["executorMode"] | "local_runner";
const executionLabels: Record<ExecutionMode, string> = {
  local_runner: "Local runner (online)",
  simulated: "Simulated preview",
  e2b: "E2B sandbox",
  vercel: "Vercel sandbox",
  byo_worker: "BYO worker",
};

function NewWorkItemForm({
  repositories,
  modelKey,
  execution,
}: {
  repositories?: readonly string[];
  modelKey?: ModelKeyView;
  execution?: ExecutionMode;
}) {
  const { client } = useFactory();
  const navigate = useNavigate();
  const flows = useWorkflows();
  const [draft, setDraft] = useState<WorkItemDraft>(() => ({
    ...EMPTY_DRAFT,
    repo: repositories?.[0] ?? "",
  }));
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
        An agent triages the work, plans it when needed, and implements the change. Verification
        gates check the result before you approve it for merging.
      </p>
      {execution && (
        <div className="sf-hosted-actions">
          <Badge tone={execution === "local_runner" ? "success" : "info"}>
            {executionLabels[execution]}
          </Badge>
          {execution === "local_runner" && (
            <span className="sf-muted">
              Uses a signed-in Claude / Codex CLI or a workspace key.
            </span>
          )}
        </div>
      )}
      {modelKey && (
        <div className="sf-hosted-actions">
          <span className="sf-muted">Model credential</span>
          <Badge tone="info">
            BYO · {modelKey.label || modelProviders[modelKey.provider]} · {modelKey.maskedKey}
          </Badge>
        </div>
      )}
      <WorkItemForm
        draft={draft}
        onChange={setDraft}
        estimate={estimate}
        workflows={names}
        repositories={repositories}
        showErrors={tried}
        busy={busy}
        onEstimate={ask}
        onSubmit={start}
      />
    </div>
  );
}
