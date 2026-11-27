/**
 * Work items: each request with the runs it started (GET work-items), newest first, and the way
 * in for a new one.
 */
import { Link } from "@tanstack/react-router";
import { RiskBadge, RunStateBadge } from "@/components/bits";
import { EmptyState } from "@/components/ui/empty-state";
import { Skeleton } from "@/components/ui/skeleton";
import { useNode, useNow, useRuns, useViewer, useWorkItems } from "@/data/react";
import { relative } from "@/lib/format";
import { mayCreateWork } from "@/model/access";

export function WorkItemsScreen() {
  const items = useWorkItems();
  const runs = useRuns();
  const now = useNow(30_000);
  // Team mode: starting work needs the requester role, and a replica starts nothing
  const canCreate = mayCreateWork(useViewer(), useNode());
  const runById = new Map((runs.data ?? []).map((r) => [r.id, r]));
  return (
    <div className="sf-page">
      <header className="sf-page__head">
        <h1>Work items</h1>
        <span className="sf-muted">Requests from issues, schedules and this form</span>
        {canCreate && (
          <Link to="/work-items/new" className="sf-linkbutton" data-new-work-item>
            New work item
          </Link>
        )}
      </header>
      {items.error && !items.data ? (
        <EmptyState title="Couldn't load the work items" text={items.error} tall />
      ) : items.loading ? (
        <div className="sf-stack">
          <Skeleton height={56} />
          <Skeleton height={56} />
        </div>
      ) : (items.data ?? []).length === 0 ? (
        <EmptyState
          title="No work items yet"
          text="Label an issue for the factory, or describe what you want here."
          action={canCreate ? <Link to="/work-items/new">New work item</Link> : undefined}
          tall
        />
      ) : (
        <ul className="sf-witems">
          {(items.data ?? []).map(({ workItem: w, runIds }) => (
            <li key={w.id} className="sf-witem" data-work-item={w.id}>
              <div className="sf-witem__main">
                <h2>{w.title}</h2>
                <p className="sf-muted">
                  {w.source.url ? (
                    <a href={w.source.url} target="_blank" rel="noreferrer">
                      {w.source.externalId ?? w.source.type}
                    </a>
                  ) : (
                    (w.source.externalId ?? w.source.type)
                  )}{" "}
                  · {w.repo ?? w.domain} · requested by {w.requester.displayName ?? w.requester.id}{" "}
                  <time dateTime={w.createdAt}>{relative(Date.parse(w.createdAt), now)}</time>
                  {w.class && ` · ${w.class}`}
                </p>
              </div>
              <RiskBadge risk={w.riskTier} />
              <ul className="sf-plain sf-witem__runs">
                {runIds.length === 0 && <li className="sf-muted">No run yet</li>}
                {runIds.map((id) => {
                  const run = runById.get(id);
                  return (
                    <li key={id}>
                      <Link to="/runs/$runId" params={{ runId: id }}>
                        <code>{id}</code>
                      </Link>{" "}
                      {run && <RunStateBadge state={run.state} size="sm" />}
                    </li>
                  );
                })}
              </ul>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
