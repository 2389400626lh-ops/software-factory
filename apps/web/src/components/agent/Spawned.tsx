/**
 * Spawn (architecture plan §8): the child runs a run's spawn stage created, each with where it
 * stands and what it waits on; and, on a child, the run that spawned it and the dependency it
 * waits for (`waiting_on_dependency`: nobody needs to act, it starts when that change merges).
 */
import { Link } from "@tanstack/react-router";
import { dependsText, type SpawnedChild, WAITING_ON_DEPENDENCY } from "../../model/spawn.ts";
import type { RunSummary } from "../../model/types.ts";
import { RunStateBadge, Section } from "../bits.tsx";

/** The children with their states from the runs list. */
export function withStates(
  children: readonly SpawnedChild[],
  runs: readonly Pick<RunSummary, "id" | "state" | "statusDetail">[],
): SpawnedChild[] {
  const byId = new Map(runs.map((r) => [r.id, r]));
  return children.map((c) => {
    const r = byId.get(c.runId);
    return r ? { ...c, state: r.state, ...(r.statusDetail ? { detail: r.statusDetail } : {}) } : c;
  });
}

export function SpawnedChildren({ runs: children }: { runs: readonly SpawnedChild[] }) {
  return (
    <Section title={`Child runs (${children.length})`}>
      <ul className="sf-children" data-spawned>
        {children.map((c) => {
          const waits = dependsText(c, children);
          return (
            <li key={c.runId} data-child={c.runId}>
              {c.state ? <RunStateBadge state={c.state} /> : <span className="sf-muted">–</span>}{" "}
              <Link to="/runs/$runId" params={{ runId: c.runId }}>
                {c.title}
              </Link>{" "}
              <code className="sf-muted">{c.runId}</code>
              {waits && (
                <span className="sf-muted" data-depends-on={c.dependsOn.join(",")}>
                  {" "}
                  · {waits}
                </span>
              )}
              {c.detail && <span className="sf-muted"> · {c.detail}</span>}
            </li>
          );
        })}
      </ul>
      <p className="sf-muted">
        Each child is a run of its own, checked and approved on its own. A child that depends on
        another starts when that one's change merges.
      </p>
    </Section>
  );
}

/** On a child: the run that spawned it, and what it waits for when it is blocked on that. */
export function SpawnedFrom({
  parentRunId,
  waitingOn,
}: {
  parentRunId: string;
  /** The run whose change must merge first, when this one waits on it */
  waitingOn?: Pick<RunSummary, "id" | "title" | "state"> | undefined;
}) {
  return (
    <p className="sf-muted" data-spawned-by={parentRunId}>
      Spawned by{" "}
      <Link to="/runs/$runId" params={{ runId: parentRunId }}>
        {parentRunId}
      </Link>
      .
      {waitingOn && (
        <span data-waiting-on={waitingOn.id}>
          {" "}
          {WAITING_ON_DEPENDENCY} It waits for{" "}
          <Link to="/runs/$runId" params={{ runId: waitingOn.id }}>
            {waitingOn.title}
          </Link>{" "}
          (<RunStateBadge state={waitingOn.state} />
          ).
        </span>
      )}
    </p>
  );
}
