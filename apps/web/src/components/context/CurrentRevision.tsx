/**
 * The revision of a context record that is current now, shown after a stale write (P2-R3c H3)
 * with every field the write would replace, so the person reads what they save over.
 */
import type { ContextRecordView } from "@agentrail/contracts";
import { Badge } from "../ui/badge.tsx";
import { AgentBadge, RecordBody, ScopeLine, WriteLine } from "./ContextBits.tsx";

/**
 * The revision current now, after a stale write, with every field the write would replace: its
 * title, body, where it applies and its tags for a revise (relations and the run are carried
 * over); the whole revision for a retire.
 */
export function CurrentRevision({
  record: r,
  kind,
  names,
}: {
  record: ContextRecordView;
  kind: "revise" | "retire";
  names: ReadonlyMap<string, string>;
}) {
  return (
    <section
      className="sf-ctx__current sf-stack"
      aria-label={`Revision ${r.revision}, current now`}
      data-current-revision={r.revision}
      data-current-digest={r.digest}
    >
      <p>
        <strong>Revision {r.revision} now</strong>:{" "}
        <WriteLine info={r.written} verb="written" names={names} /> <AgentBadge info={r.written} />
        {r.status !== "active" ? (
          <>
            {" "}
            <Badge tone="danger">retired</Badge>
          </>
        ) : null}
      </p>
      <p className="sf-muted">
        {kind === "revise"
          ? "Saving replaces all of this with what you wrote: the title, the body, where it applies and the tags."
          : "Retiring this revision stops agents reading all of it."}
      </p>
      <dl className="sf-ctx__facts" data-current-fields>
        <dt>Title</dt>
        <dd data-current-field="title">{r.content.title}</dd>
        <dt>Applies to</dt>
        <dd data-current-field="scope">
          <ScopeLine scope={r.content.scope} />
        </dd>
        <dt>Tags</dt>
        <dd data-current-field="tags">
          {r.content.tags?.length ? r.content.tags.map((t) => `#${t}`).join(" ") : "none"}
        </dd>
        <dt>Body</dt>
        <dd data-current-field="body">
          <RecordBody text={r.content.body} />
        </dd>
      </dl>
    </section>
  );
}
