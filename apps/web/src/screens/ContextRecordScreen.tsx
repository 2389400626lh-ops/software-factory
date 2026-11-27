/**
 * One context record (team mode): its current revision, where it applies, what it replaces and
 * what replaced it, and every revision with who wrote it. Revise and retire for those whose role
 * may write its kind. A write names the digest the person read: if someone changed the record
 * meanwhile, nothing is saved and the screen says so, shows the current revision, and keeps the
 * person's text until they save again or cancel.
 */
import type { ContextRecordResponse, ContextRecordView } from "@agentrail/contracts";
import { Link, useParams } from "@tanstack/react-router";
import { type ReactNode, useMemo, useState } from "react";
import {
  AgentBadge,
  KindBadge,
  RecordBody,
  ScopeLine,
  WriteLine,
} from "@/components/context/ContextBits";
import { RecordForm } from "@/components/context/RecordForm";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { EmptyState } from "@/components/ui/empty-state";
import { Skeleton } from "@/components/ui/skeleton";
import { TextArea } from "@/components/ui/text-area";
import { toast } from "@/components/ui/toaster";
import { type ContextWrite, NOT_FOUND } from "@/data/client";
import { useContextRecord, useFactory, useNode, usePeople, useViewer } from "@/data/react";
import { replicaText } from "@/model/access";
import { draftOf, mayWriteKind, staleText, whyNotWrite, writtenByAgent } from "@/model/context";

export function ContextRecordScreen() {
  const { recordId } = useParams({ strict: false }) as { recordId: string };
  const viewer = useViewer();
  if (viewer.mode !== "team")
    return (
      <div className="sf-page sf-ctx">
        <EmptyState
          title="This factory runs solo"
          text="Context records belong to a team. “factory team init” on this machine starts one."
          tall
        />
      </div>
    );
  return <RecordView id={recordId} />;
}

type Editing =
  | { kind: "revise"; expect: string; stale?: string }
  | { kind: "retire"; expect: string; stale?: string };

function RecordView({ id }: { id: string }) {
  const { client } = useFactory();
  const viewer = useViewer();
  const node = useNode();
  const people = usePeople();
  const names = useMemo(
    () => new Map([...people.values()].map((p) => [p.id, p.name] as const)),
    [people],
  );
  const live = useContextRecord(id);
  const [editing, setEditing] = useState<Editing | undefined>(undefined);
  /** The last data shown while a reload after a stale write is in flight */
  const data: ContextRecordResponse | undefined = live.data;

  if (live.error && !data)
    return (
      <div className="sf-page sf-ctx">
        <EmptyState
          title={live.error === NOT_FOUND ? "No such record" : "Couldn't load the record"}
          text={live.error === NOT_FOUND ? `There is no context record ${id}.` : live.error}
          action={<Link to="/context">Search the context</Link>}
          tall
        />
      </div>
    );
  if (!data)
    return (
      <div className="sf-page sf-ctx">
        <Skeleton height={300} />
      </div>
    );

  const r = data.record;
  const may = mayWriteKind(viewer, node, r.kind);
  const active = r.status === "active";

  /**
   * After a write: success closes the form and reloads; a stale write reloads too, so the person
   * reads the current revision, and the form keeps their text and now names the new digest only
   * once the reload lands (`expect` follows `r.digest` below).
   */
  const settle = (r2: ContextWrite, what: string): ContextWrite => {
    if (r2.ok) {
      setEditing(undefined);
      toast.success(what);
    } else if (r2.stale) {
      // The next save names the revision the factory says is current (or, if it didn't say,
      // the one the reload shows): only after the person has read it and pressed save again
      const current = r2.stale.current;
      setEditing((e) => (e ? { ...e, stale: staleText(), expect: current || "" } : e));
    }
    live.reload();
    return r2;
  };

  /** The revision that is current now, shown in the form after a stale write */
  const current = (
    <details className="sf-ctx__current" open data-current-revision={r.revision}>
      <summary>
        Revision {r.revision} now: <WriteLine info={r.written} verb="written" names={names} />
      </summary>
      <RecordBody text={r.content.body} />
    </details>
  );

  return (
    <div className="sf-page sf-ctx" data-record={r.id} data-revision={r.revision}>
      <p className="sf-ctx__crumb">
        <Link to="/context">Context</Link> / <code>{r.id}</code>
      </p>
      <header className="sf-page__head sf-ctx__head">
        <h1>{r.content.title}</h1>
        <span className="sf-ctx__badges">
          <KindBadge kind={r.kind} />
          <Badge tone="neutral">revision {r.revision}</Badge>
          <AgentBadge info={r.written} />
          {!active ? (
            <Badge tone="danger" data-status="retired">
              retired
            </Badge>
          ) : null}
          {r.supersededBy.length > 0 ? (
            <Badge tone="warning" data-superseded>
              superseded
            </Badge>
          ) : null}
        </span>
      </header>

      {writtenByAgent(r.written) || writtenByAgent(r.created) ? (
        <p className="sf-ctx__agent" data-agent-note>
          An agent wrote {writtenByAgent(r.created) ? "this record" : "this revision"}
          {(r.written.runId ?? r.content.runId)
            ? ` in run ${r.written.runId ?? r.content.runId}`
            : ""}
          . It is the agent's account, not a person's: read it as such.
        </p>
      ) : null}
      {!active ? (
        <p className="sf-ctx__retired">
          Retired{r.retiredReason ? `: ${r.retiredReason}` : ""}. Agents no longer read it.
        </p>
      ) : null}
      {r.supersededBy.length > 0 ? (
        <p className="sf-ctx__retired">
          Replaced by{" "}
          {r.supersededBy.map((s, i) => (
            <span key={s}>
              {i > 0 ? ", " : ""}
              <Link to="/context/$recordId" params={{ recordId: s }}>
                {s}
              </Link>
            </span>
          ))}
          . Agents read the newer record instead.
        </p>
      ) : null}

      <dl className="sf-ctx__facts">
        <dt>Applies to</dt>
        <dd>
          <ScopeLine scope={r.content.scope} />
        </dd>
        {r.content.tags?.length ? (
          <>
            <dt>Tags</dt>
            <dd>{r.content.tags.map((t) => `#${t}`).join(" ")}</dd>
          </>
        ) : null}
        {r.content.relations?.length ? (
          <>
            <dt>Relations</dt>
            <dd>
              {r.content.relations.map((x, i) => (
                <span key={`${x.type}:${x.target}`}>
                  {i > 0 ? ", " : ""}
                  {x.type.replace("_", " ")}{" "}
                  <Link to="/context/$recordId" params={{ recordId: x.target }}>
                    {x.target}
                  </Link>
                </span>
              ))}
            </dd>
          </>
        ) : null}
        <dt>Created</dt>
        <dd>
          <WriteLine info={r.created} verb="Written" names={names} />
        </dd>
        {r.revision > 1 ? (
          <>
            <dt>This revision</dt>
            <dd>
              <WriteLine info={r.written} verb={active ? "Revised" : "Retired"} names={names} />
            </dd>
          </>
        ) : null}
      </dl>

      <RecordBody text={r.content.body} />

      {node?.role === "replica" ? (
        <p className="sf-muted">{replicaText(node)}</p>
      ) : active && !may ? (
        <p className="sf-muted" data-why-not>
          {whyNotWrite(r.kind)}.
        </p>
      ) : active && may ? (
        <div className="sf-ctx__actions">
          <Button
            variant="primary"
            onClick={() => setEditing({ kind: "revise", expect: r.digest })}
            data-record-revise
          >
            Revise
          </Button>
          <Button
            variant="secondary"
            onClick={() => setEditing({ kind: "retire", expect: r.digest })}
            data-record-retire
          >
            Retire
          </Button>
        </div>
      ) : null}

      <Revisions data={data} names={names} />

      {editing?.kind === "revise" ? (
        <RecordForm
          title={`Revise “${r.content.title}”`}
          initial={draftOf(r.kind, r.content)}
          keep={{
            ...(r.content.relations ? { relations: r.content.relations } : {}),
            ...(r.content.runId ? { runId: r.content.runId } : {}),
          }}
          stale={editing.stale}
          current={current}
          submitLabel={editing.stale ? `Save over revision ${r.revision}` : "Save the revision"}
          onClose={() => setEditing(undefined)}
          onSubmit={async (_kind, content) =>
            settle(
              await client.changeContextRecord(r.id, {
                kind: "revise",
                expect: editing.expect || r.digest,
                content,
              }),
              "Revision saved",
            )
          }
        />
      ) : null}
      {editing?.kind === "retire" ? (
        <RetireDialog
          record={r}
          stale={editing.stale}
          current={current}
          onClose={() => setEditing(undefined)}
          onRetire={async (reason) =>
            settle(
              await client.changeContextRecord(r.id, {
                kind: "retire",
                expect: editing.expect || r.digest,
                ...(reason ? { reason } : {}),
              }),
              "Record retired",
            )
          }
        />
      ) : null}
    </div>
  );
}

function Revisions({
  data,
  names,
}: {
  data: ContextRecordResponse;
  names: ReadonlyMap<string, string>;
}) {
  return (
    <section className="sf-ctx__revs" aria-label="Revisions">
      <h2>Revisions</h2>
      <ol data-revisions={data.revisions.length}>
        {[...data.revisions].reverse().map((v) => (
          <li key={v.revision} data-rev={v.revision}>
            <Badge tone={v.status === "retired" ? "danger" : "neutral"}>
              {v.status === "retired" ? "retired" : `revision ${v.revision}`}
            </Badge>{" "}
            <AgentBadge info={v.written} />{" "}
            <WriteLine
              info={v.written}
              verb={v.revision === 1 ? "Written" : v.status === "retired" ? "Retired" : "Revised"}
              names={names}
            />
          </li>
        ))}
      </ol>
    </section>
  );
}

function RetireDialog({
  record,
  stale,
  current,
  onClose,
  onRetire,
}: {
  record: ContextRecordView;
  stale: string | undefined;
  current: ReactNode;
  onClose: () => void;
  onRetire: (reason: string) => Promise<ContextWrite>;
}) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && onClose()}
      title={`Retire “${record.content.title}”`}
      description="Agents stop reading it. The record and its revisions stay, marked retired."
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="destructive"
            loading={busy}
            onClick={async () => {
              setBusy(true);
              const r = await onRetire(reason.trim());
              setBusy(false);
              if (!r.ok && !r.stale) setError(r.error);
            }}
            data-record-retire-confirm
          >
            {stale ? `Retire revision ${record.revision}` : "Retire the record"}
          </Button>
        </>
      }
    >
      <div className="sf-stack">
        {stale ? (
          <p className="sf-ctx__stale" role="alert" data-stale>
            {stale}
          </p>
        ) : null}
        {stale ? current : null}
        <TextArea
          label="Why"
          optional
          value={reason}
          onChange={(e) => setReason(e.currentTarget.value)}
          minRows={2}
        />
        {error ? (
          <p className="sf-ctx__error" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}
