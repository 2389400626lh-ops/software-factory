/**
 * Comments anchored to lines of a plan (`PlanComment`): the line, the words quoted from it (so the
 * comment still reads after the plan changed) and what the reviewer said.
 */
import type { PlanComment } from "@agentrail/contracts";

export function LineComments({ comments }: { comments: readonly PlanComment[] }) {
  if (comments.length === 0) return null;
  return (
    <ul className="sf-plain sf-linecomments" data-line-comments={comments.length}>
      {comments.map((c) => (
        <li key={`${c.line ?? "-"}:${c.text}`}>
          {c.line !== undefined && <span className="sf-mono sf-muted">line {c.line} </span>}
          {c.quote && <q className="sf-muted">{c.quote}</q>} {c.text}
        </li>
      ))}
    </ul>
  );
}
