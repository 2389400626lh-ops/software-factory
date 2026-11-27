/**
 * Context (team mode): what the team has decided and learned (architecture plan §5.8), the
 * records agents read in their prompts. Search with filters; open a record for its revisions;
 * write one if your role may. Records an agent wrote are marked as such.
 */
import type { ContextRecordKind, ContextSearchHit } from "@agentrail/contracts";
import { Link, useNavigate } from "@tanstack/react-router";
import { type FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import { AgentBadge, KindBadge, ScopeLine, WriteLine } from "@/components/context/ContextBits";
import { RecordForm } from "@/components/context/RecordForm";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { EmptyState } from "@/components/ui/empty-state";
import { Select } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { TagInput } from "@/components/ui/tag-input";
import { TextField } from "@/components/ui/text-field";
import { toast } from "@/components/ui/toaster";
import { ToggleGroup } from "@/components/ui/toggle-group";
import type { ContextQuery } from "@/data/client";
import { useFactory, useNode, usePeople, useViewer } from "@/data/react";
import { replicaText } from "@/model/access";
import { CONTEXT_KINDS, emptyDraft, KIND_LABEL, writableKinds } from "@/model/context";

const PAGE = 20;

type Filters = {
  q: string;
  kind: ContextRecordKind[];
  tag: string[];
  repo: string;
  path: string;
  level: "" | "team" | "repository" | "paths";
  run: string;
  retired: boolean;
  superseded: boolean;
};

const NONE: Filters = {
  q: "",
  kind: [],
  tag: [],
  repo: "",
  path: "",
  level: "",
  run: "",
  retired: false,
  superseded: false,
};

const queryOf = (f: Filters): ContextQuery => ({
  ...(f.q.trim() ? { q: f.q.trim() } : {}),
  ...(f.kind.length ? { kind: f.kind } : {}),
  ...(f.tag.length ? { tag: f.tag } : {}),
  ...(f.repo.trim() ? { repo: f.repo.trim() } : {}),
  ...(f.path.trim() ? { path: [f.path.trim()] } : {}),
  ...(f.level ? { level: f.level } : {}),
  ...(f.run.trim() ? { run: f.run.trim() } : {}),
  ...(f.retired ? { retired: true } : {}),
  ...(f.superseded ? { superseded: true } : {}),
  limit: PAGE,
});

export function ContextScreen() {
  const viewer = useViewer();
  return (
    <div className="sf-page sf-ctx">
      <header className="sf-page__head">
        <h1>Context</h1>
        <span className="sf-muted">
          What the team has decided and learned: agents read these records in their prompts
        </span>
      </header>
      {viewer.mode !== "team" ? (
        <EmptyState
          title="This factory runs solo"
          text="Context records belong to a team. “factory team init” on this machine starts one."
          tall
        />
      ) : (
        <ContextSearch />
      )}
    </div>
  );
}

type Results = { hits: ContextSearchHit[]; next?: string | undefined };

function ContextSearch() {
  const { client } = useFactory();
  const viewer = useViewer();
  const node = useNode();
  const people = usePeople();
  const navigate = useNavigate();
  const names = useMemo(
    () => new Map([...people.values()].map((p) => [p.id, p.name] as const)),
    [people],
  );
  const [f, setF] = useState<Filters>(NONE);
  const [asked, setAsked] = useState<Filters>(NONE);
  const [results, setResults] = useState<Results | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const kinds = writableKinds(viewer, node);

  const run = useCallback(
    async (filters: Filters, cursor?: string) => {
      setLoading(true);
      const r = await client.searchContext({
        ...queryOf(filters),
        ...(cursor ? { cursor } : {}),
      });
      setLoading(false);
      if (!r.ok) return setError(r.error);
      setError(undefined);
      setResults((prev) =>
        cursor && prev
          ? { hits: [...prev.hits, ...r.value.hits], next: r.value.next }
          : { hits: r.value.hits, next: r.value.next },
      );
    },
    [client],
  );
  // biome-ignore lint/correctness/useExhaustiveDependencies: the first search runs once, and again for another person
  useEffect(() => {
    void run(NONE);
  }, [run, viewer.id]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setAsked(f);
    void run(f);
  };
  const set = <K extends keyof Filters>(k: K, v: Filters[K]) => setF((x) => ({ ...x, [k]: v }));

  return (
    <>
      <form className="sf-ctx__search" onSubmit={submit} data-context-search>
        <div className="sf-ctx__row">
          <TextField
            aria-label="Search words"
            placeholder="Search titles and bodies"
            value={f.q}
            onChange={(e) => set("q", e.currentTarget.value)}
            className="sf-ctx__words"
          />
          <Button type="submit" variant="primary" loading={loading} data-context-go>
            Search
          </Button>
          {kinds.length > 0 ? (
            <Button variant="secondary" onClick={() => setCreating(true)} data-context-new>
              New record
            </Button>
          ) : null}
        </div>
        <ToggleGroup<ContextRecordKind>
          aria-label="Kinds"
          variant="buttons"
          size="sm"
          value={f.kind}
          onChange={(v) => set("kind", v)}
          items={CONTEXT_KINDS.map((k) => ({ value: k, label: KIND_LABEL[k] }))}
        />
        <details className="sf-ctx__more">
          <summary className="sf-ctx__more-label">More filters</summary>
          <div className="sf-ctx__grid">
            <TagInput label="Tags" value={f.tag} onChange={(t) => set("tag", t)} />
            <TextField
              label="Repository"
              placeholder="owner/name"
              value={f.repo}
              onChange={(e) => set("repo", e.currentTarget.value)}
            />
            <TextField
              label="Path"
              placeholder="billing/**"
              value={f.path}
              onChange={(e) => set("path", e.currentTarget.value)}
            />
            <Select
              label="Applies to"
              value={f.level}
              onChange={(v) => set("level", v as Filters["level"])}
              options={[
                { value: "", label: "Anywhere" },
                { value: "team", label: "The whole team" },
                { value: "repository", label: "A repository" },
                { value: "paths", label: "Some paths" },
              ]}
            />
            <TextField
              label="Run"
              placeholder="r_…"
              value={f.run}
              onChange={(e) => set("run", e.currentTarget.value)}
            />
            <div className="sf-stack">
              <Checkbox
                label="Include retired records"
                checked={f.retired}
                onChange={(e) => set("retired", e.currentTarget.checked)}
              />
              <Checkbox
                label="Include superseded records"
                checked={f.superseded}
                onChange={(e) => set("superseded", e.currentTarget.checked)}
              />
            </div>
          </div>
        </details>
      </form>
      {node?.role === "replica" ? <p className="sf-muted">{replicaText(node)}</p> : null}

      {error && !results ? (
        <EmptyState title="Couldn't search the context" text={error} tall />
      ) : !results ? (
        <Skeleton height={200} />
      ) : results.hits.length === 0 ? (
        <EmptyState
          title="No records match"
          text={
            asked === NONE
              ? "The team has written no context yet."
              : "Try fewer filters, or include retired and superseded records."
          }
        />
      ) : (
        <>
          {error ? <p className="sf-ctx__error">{error}</p> : null}
          <ul className="sf-ctx__hits" data-context-hits={results.hits.length}>
            {results.hits.map((h) => (
              <Hit key={h.id} hit={h} names={names} />
            ))}
          </ul>
          {results.next ? (
            <Button
              variant="secondary"
              loading={loading}
              onClick={() => void run(asked, results.next)}
            >
              Show more
            </Button>
          ) : null}
        </>
      )}

      {creating ? (
        <RecordForm
          title="New context record"
          initial={emptyDraft(kinds.includes("note") ? "note" : (kinds[0] ?? "note"))}
          kinds={kinds}
          submitLabel="Save the record"
          onClose={() => setCreating(false)}
          onSubmit={async (kind, content) => {
            const r = await client.createContextRecord({ kind, content });
            if (r.ok) {
              setCreating(false);
              toast.success("Record saved");
              void navigate({ to: "/context/$recordId", params: { recordId: r.value.recordId } });
            }
            return r;
          }}
        />
      ) : null}
    </>
  );
}

function Hit({ hit, names }: { hit: ContextSearchHit; names: ReadonlyMap<string, string> }) {
  return (
    <li className="sf-ctx__hit" data-record={hit.id}>
      <div className="sf-ctx__hit-head">
        <KindBadge kind={hit.kind} />
        <Link to="/context/$recordId" params={{ recordId: hit.id }} className="sf-ctx__title">
          {hit.title}
        </Link>
        <AgentBadge info={hit.written} />
        {hit.status === "retired" ? <Badge tone="danger">retired</Badge> : null}
        {hit.supersededBy.length > 0 ? <Badge tone="warning">superseded</Badge> : null}
      </div>
      {hit.snippet ? <p className="sf-ctx__snippet">{hit.snippet}</p> : null}
      <p className="sf-ctx__meta sf-muted">
        <ScopeLine scope={hit.scope} />
        {hit.tags.length ? ` · ${hit.tags.map((t) => `#${t}`).join(" ")}` : ""} ·{" "}
        <WriteLine
          info={hit.written}
          verb={hit.revision > 1 ? `revision ${hit.revision}` : "written"}
          names={names}
        />
      </p>
    </li>
  );
}
