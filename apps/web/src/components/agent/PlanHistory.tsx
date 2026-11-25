/**
 * The plan review's history: every version of the plan, newest first, with each decision taken
 * on it, its comment and its line comments.
 */
import type { PlanVersionHistory } from "../../model/decisions.ts";
import { LineComments } from "./LineComments.tsx";

const DECISION: Record<string, string> = {
  approve: "approved",
  request_changes: "asked for changes",
  reject: "rejected",
  edit: "edited",
  respond: "responded",
};

const STATUS: Record<string, string> = {
  open: "waiting for a decision",
  satisfied: "approved",
  changes_requested: "changes requested",
  rejected: "rejected",
  expired: "expired",
  invalidated: "replaced",
};

export function PlanHistory({
  history,
  current,
}: {
  history: readonly PlanVersionHistory[];
  /** The hash of the version on screen */
  current?: string;
}) {
  if (history.length === 0) return null;
  return (
    <ol className="sf-plain sf-planhistory" data-plan-history={history.length}>
      {history.map((v) => (
        <li key={v.plan.hash} data-plan-version={v.version}>
          <p className="sf-planhistory__head">
            <strong>Version {v.version}</strong>
            {v.plan.hash === current && <span className="sf-muted"> (on screen)</span>}
            {v.status && <span className="sf-muted"> · {STATUS[v.status] ?? v.status}</span>}
          </p>
          {v.decisions.length === 0 ? (
            <p className="sf-planhistory__head sf-muted">No decisions yet.</p>
          ) : (
            <ul className="sf-plain">
              {v.decisions.map((d) => (
                <li key={`${d.by}:${d.at}`} data-decision={d.decision}>
                  <span>
                    {d.by} {DECISION[d.decision] ?? d.decision}
                  </span>{" "}
                  <time className="sf-muted" dateTime={d.at}>
                    {d.at.slice(0, 16).replace("T", " ")}
                  </time>
                  {d.comment && <>: “{d.comment}”</>}
                  <LineComments comments={d.comments} />
                </li>
              ))}
            </ul>
          )}
        </li>
      ))}
    </ol>
  );
}
