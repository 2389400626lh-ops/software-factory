/**
 * The Nodes screen's body (ADR-0013, ADR-0014): this node, and the workers and replicas the coordinator has heard
 * from, live: whether each is connected, its pools and free agent slots, the attempts it holds
 * leases for, and whose machine it is. `GET nodes` is for maintainers; others are told so.
 *
 * Pure: the screen (`screens/NodesScreen.tsx`) loads them and checks the viewer's role.
 */
import type { NodeSummary, NodeView } from "@agentrail/contracts";
import type { ReactNode } from "react";
import { relative } from "../../lib/format.ts";
import { Badge, type BadgeTone } from "../ui/badge.tsx";
import { EmptyState } from "../ui/empty-state.tsx";

const STATE_TONE: Record<NodeSummary["state"], BadgeTone> = {
  connected: "success",
  stale: "warning",
  gone: "neutral",
};

const STATE_TEXT: Record<NodeSummary["state"], string> = {
  connected: "connected",
  stale: "not heard from lately",
  gone: "gone",
};

/** Connected first, then stale, then gone; by id within each. */
export function sortNodes(nodes: readonly NodeSummary[]): NodeSummary[] {
  const rank = { connected: 0, stale: 1, gone: 2 } as const;
  return [...nodes].sort((a, b) => rank[a.state] - rank[b.state] || a.id.localeCompare(b.id));
}

export function ThisNode({ node }: { node: NodeView }) {
  return (
    <p className="sf-nodes__self" data-this-node={node.role}>
      This page is served by the {node.role} <code>{node.id}</code>
      {node.role === "replica" && node.coordinator && (
        <>
          , a read-only copy of <code>{node.coordinator}</code>
        </>
      )}
      {node.epoch !== undefined && <span className="sf-muted"> · epoch {node.epoch}</span>}.
    </p>
  );
}

export function NodesTable({
  nodes,
  now,
  runLink = (runId) => <code>{runId}</code>,
}: {
  nodes: readonly NodeSummary[];
  now: number;
  /** How a held run is linked (the screen passes the router's link) */
  runLink?: (runId: string) => ReactNode;
}) {
  if (nodes.length === 0)
    return (
      <EmptyState
        title="No workers or replicas yet"
        text="In team mode, agent runs wait for a worker. Join a worker with “factory worker --coordinator <address>” or a maintainer’s replica with “factory replica”."
      />
    );
  return (
    <table className="sf-table" data-nodes>
      <thead>
        <tr>
          <th>Node</th>
          <th>State</th>
          <th>Whose</th>
          <th>Pools</th>
          <th>Agents</th>
          <th>Running</th>
        </tr>
      </thead>
      <tbody>
        {sortNodes(nodes).map((n) => (
          <tr key={n.id} data-node={n.id} data-state={n.state}>
            <td>
              <code>{n.id}</code>
              <div className="sf-muted">
                {n.roles.join(" + ")} · {n.transport}
                {n.version ? ` · v${n.version}` : ""}
              </div>
            </td>
            <td>
              <Badge tone={STATE_TONE[n.state]} dot>
                {STATE_TEXT[n.state]}
              </Badge>
              <div className="sf-muted">seen {relative(Date.parse(n.lastSeenAt), now)}</div>
            </td>
            <td>
              {n.owner ? (
                (n.owner.displayName ?? n.owner.id)
              ) : (
                <span className="sf-muted">
                  shared{n.tags?.length ? ` (${n.tags.join(", ")})` : ""}
                </span>
              )}
            </td>
            <td>
              {(n.pools ?? []).length > 0
                ? (n.pools ?? []).map((p) => (
                    <code key={p} className="sf-nodes__pool">
                      {p}
                    </code>
                  ))
                : "—"}
            </td>
            <td className="sf-mono">
              {n.capacity ? `${n.capacity.free} of ${n.capacity.agents} free` : "—"}
            </td>
            <td>
              {(n.running ?? []).length > 0 ? (
                <ul className="sf-plain">
                  {(n.running ?? []).map((r) => (
                    <li key={`${r.runId}:${r.stage.id}:${r.stage.attempt}`}>
                      {runLink(r.runId)}{" "}
                      <span className="sf-muted">
                        {r.stage.id} #{r.stage.attempt} · lease ends{" "}
                        {relative(Date.parse(r.leaseExpiresAt), now)}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <span className="sf-muted">—</span>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
