/**
 * Nodes (ADR-0013, ADR-0014): this node, and for maintainers the workers and replicas the
 * coordinator has heard from, live. Solo mode has no other nodes, and says so.
 */
import { Link } from "@tanstack/react-router";
import { NodesTable, ThisNode } from "@/components/team/NodesTable";
import { EmptyState } from "@/components/ui/empty-state";
import { Skeleton } from "@/components/ui/skeleton";
import { useNode, useNodes, useNow, useViewer } from "@/data/react";
import { maySeeNodes } from "@/model/access";

export function NodesScreen() {
  const viewer = useViewer();
  const node = useNode();
  const now = useNow(5_000);
  const allowed = maySeeNodes(viewer);
  return (
    <div className="sf-page sf-nodes">
      <header className="sf-page__head">
        <h1>Nodes</h1>
        <span className="sf-muted">The coordinator, its workers and replicas</span>
      </header>
      {node && <ThisNode node={node} />}
      {viewer.mode !== "team" ? (
        <EmptyState
          title="This factory runs solo"
          text="One process does everything here: no workers and no replicas."
          tall
        />
      ) : !allowed ? (
        <EmptyState
          title="Nodes are shown to maintainers"
          text="The node list says which machines hold leases on whose runs, so it needs the maintainer role."
          tall
        />
      ) : (
        <NodesList now={now} />
      )}
    </div>
  );
}

function NodesList({ now }: { now: number }) {
  const nodes = useNodes();
  if (nodes.error && !nodes.data)
    return <EmptyState title="Couldn't load the nodes" text={nodes.error} tall />;
  if (!nodes.data) return <Skeleton height={160} />;
  return (
    <NodesTable
      nodes={nodes.data}
      now={now}
      runLink={(runId) => (
        <Link to="/runs/$runId" params={{ runId }}>
          {runId}
        </Link>
      )}
    />
  );
}
