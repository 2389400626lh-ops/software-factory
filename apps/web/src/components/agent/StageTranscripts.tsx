/**
 * One transcript per agent stage attempt (`RunDetailResponse.transcripts`), each fetched from the
 * blob store only once it is opened. The newest attempt with a transcript starts open. An
 * attempt without one says why: it is still running, or its worker stopped before writing it.
 */
import { type ReactNode, useState } from "react";
import type { AttemptTranscript } from "../../model/transcript.ts";

const title = (t: AttemptTranscript) =>
  `${t.stageId}${t.attempt > 1 ? ` · attempt ${t.attempt}` : ""}`;

function missing(t: AttemptTranscript): string {
  if (t.stalled) return "No transcript: the worker stopped before it could write one.";
  if (t.state === "running") return "No transcript yet: it is written when the attempt ends.";
  return "No transcript was recorded for this attempt.";
}

export function StageTranscripts({
  rows,
  renderTranscript,
}: {
  rows: readonly AttemptTranscript[];
  /** Fetches and shows one transcript; called only for an attempt that has been opened */
  renderTranscript: (hash: string) => ReactNode;
}) {
  if (rows.length === 0)
    return <p className="sf-muted">No agent stage attempt has recorded a transcript yet.</p>;
  const newest = rows.findLast((r) => r.hash !== undefined);
  return (
    <div className="sf-stack sf-transcripts">
      {rows.map((t) => (
        <Attempt
          key={`${t.stageId}#${t.attempt}`}
          row={t}
          startOpen={t === newest}
          render={renderTranscript}
        />
      ))}
    </div>
  );
}

function Attempt({
  row: t,
  startOpen,
  render,
}: {
  row: AttemptTranscript;
  startOpen: boolean;
  render: (hash: string) => ReactNode;
}) {
  // Once opened, the transcript stays loaded when the attempt is folded again
  const [opened, setOpened] = useState(startOpen);
  return (
    <details
      className="sf-transcript"
      data-transcript={`${t.stageId}#${t.attempt}`}
      data-has-transcript={t.hash !== undefined}
      open={startOpen}
      onToggle={(e) => e.currentTarget.open && setOpened(true)}
    >
      <summary>
        <strong>{title(t)}</strong>
        {(t.harness || t.model) && (
          <span className="sf-muted"> · {[t.harness, t.model].filter(Boolean).join(" · ")}</span>
        )}
        {t.state && <span className="sf-muted"> · {t.stalled ? "stalled" : t.state}</span>}
        {t.hash && (
          <code className="sf-muted" title={t.hash}>
            {" "}
            {t.hash.slice(7, 17)}
          </code>
        )}
      </summary>
      {t.hash ? opened ? render(t.hash) : null : <p className="sf-muted">{missing(t)}</p>}
    </details>
  );
}
