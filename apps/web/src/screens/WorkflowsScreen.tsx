/**
 * Workflows, read-only: the effective workflows the factory runs, as the server compiled them
 * (GET workflows). Edited in the repository's `.factory/` directory, never here.
 */
import { Link } from "@tanstack/react-router";
import { WorkflowView } from "@/components/agent/WorkflowView";
import { EmptyState } from "@/components/ui/empty-state";
import { Skeleton } from "@/components/ui/skeleton";
import { useFactory, useWorkflows } from "@/data/react";

export function WorkflowsScreen() {
  const flows = useWorkflows();
  const { client } = useFactory();
  return (
    <div className="sf-page">
      <header className="sf-page__head">
        <h1>Workflows</h1>
        {client.operatorRequest && <Link to="/operator">Workflow operations</Link>}
        <span className="sf-muted">
          What the factory runs. Read-only: change them in <code>.factory/workflows</code>
        </span>
      </header>
      {flows.error && !flows.data ? (
        <EmptyState title="Couldn't load the workflows" text={flows.error} tall />
      ) : flows.loading ? (
        <Skeleton height={220} />
      ) : (flows.data ?? []).length === 0 ? (
        <EmptyState
          title="No workflows"
          text="This factory has no workflow yet. `factory init` writes the default one."
          tall
        />
      ) : (
        <div className="sf-stack">
          {(flows.data ?? []).map((w) => (
            <WorkflowView key={`${w.name}@${w.version}`} workflow={w} />
          ))}
        </div>
      )}
    </div>
  );
}
