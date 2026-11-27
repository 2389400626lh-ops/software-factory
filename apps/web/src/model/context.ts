/**
 * Context records (architecture plan §5.8, P2-28) as the screens need them: what each kind is,
 * who may write it (the context permission mapping, `accessFor` in `packages/context`), whether
 * an agent wrote it, where it applies, and the form's draft turned into `ContextRecordContent`.
 *
 * An agent's record is shown as such and never as a person's: `by` is `agent:<id>`, or the write
 * names a run. Pure: no I/O.
 */
import type {
  AccessAction,
  ContextRecordContent,
  ContextRecordKind,
  ContextScope,
  ContextWriteInfo,
  NodeView,
} from "@agentrail/contracts";
import type { ContextQuery as Query } from "../data/client.ts";
import { isReplica, may, type Viewer } from "./access.ts";

export const CONTEXT_KINDS: readonly ContextRecordKind[] = [
  "decision",
  "spec",
  "convention",
  "runbook",
  "note",
  "run_summary",
];

export const KIND_LABEL: Record<ContextRecordKind, string> = {
  decision: "Decision",
  spec: "Spec",
  convention: "Convention",
  runbook: "Runbook",
  note: "Note",
  run_summary: "Run summary",
};

export const KIND_HINT: Record<ContextRecordKind, string> = {
  decision: "A choice the team made, and why",
  spec: "What something must do",
  convention: "How the team writes code here",
  runbook: "How to carry out a task",
  note: "Anything else worth keeping",
  run_summary: "What one run did and learned",
};

/**
 * The action a person needs to write a record of this kind (P2-28's `kindAccess`): a note takes
 * `work_items.create`, a run summary `runs.act_any`, and a convention, decision, spec or runbook
 * `workflows.propose`, because those go into every agent's prompt.
 */
export function kindAccess(kind: ContextRecordKind): AccessAction {
  if (kind === "note") return "work_items.create";
  return kind === "run_summary" ? "runs.act_any" : "workflows.propose";
}

const ROLE_FOR: Partial<Record<AccessAction, string>> = {
  "work_items.create": "requester",
  "runs.act_any": "maintainer",
  "workflows.propose": "maintainer",
};

/** May the viewer write (create, revise or retire) a record of this kind, here? */
export const mayWriteKind = (
  viewer: Viewer,
  node: NodeView | undefined,
  kind: ContextRecordKind,
): boolean => viewer.mode === "team" && !isReplica(node) && may(viewer, kindAccess(kind));

/** The kinds the viewer may create, in the order the form offers them. */
export const writableKinds = (viewer: Viewer, node: NodeView | undefined): ContextRecordKind[] =>
  CONTEXT_KINDS.filter((k) => mayWriteKind(viewer, node, k));

/** Why the viewer can't write this kind, in a person's words. */
export function whyNotWrite(kind: ContextRecordKind): string {
  const role = ROLE_FOR[kindAccess(kind)] ?? "another";
  return `Writing a ${KIND_LABEL[kind].toLowerCase()} needs the ${role} role`;
}

/** An agent wrote it: `agent:<id>`, or a write made in a run. Never trusted as a person's. */
export const writtenByAgent = (info: Pick<ContextWriteInfo, "by" | "runId">): boolean =>
  info.by.startsWith("agent:") || info.runId !== undefined;

/** `user:u_avery` → the person's name when known; an agent or the system says so. */
export function writerName(by: string, names: ReadonlyMap<string, string>): string {
  const colon = by.indexOf(":");
  const kind = colon < 0 ? "" : by.slice(0, colon);
  const id = colon < 0 ? by : by.slice(colon + 1);
  if (kind === "agent") return `an agent (${id})`;
  if (kind === "system") return `the factory (${id})`;
  return names.get(id) ?? id;
}

/** Where a record applies, in a line. */
export function scopeLabel(scope: ContextScope): string {
  switch (scope.level) {
    case "team":
      return "The whole team";
    case "repository":
      return scope.repository;
    case "paths":
      return `${scope.repository}: ${scope.paths.join(", ")}`;
  }
}

/** The search as `TEAM_API_ROUTES.context`'s query string (repeatable keys repeated). */
export function contextQueryString(q: Query): string {
  const out = new URLSearchParams();
  for (const k of q.kind ?? []) out.append("kind", k);
  for (const p of q.path ?? []) out.append("path", p);
  for (const t of q.tag ?? []) out.append("tag", t);
  if (q.repo) out.set("repo", q.repo);
  if (q.level) out.set("level", q.level);
  if (q.run) out.set("run", q.run);
  if (q.q?.trim()) out.set("q", q.q.trim());
  if (q.retired) out.set("retired", "true");
  if (q.superseded) out.set("superseded", "true");
  if (q.limit !== undefined) out.set("limit", String(Math.min(100, Math.max(1, q.limit))));
  if (q.cursor) out.set("cursor", q.cursor);
  const s = out.toString();
  return s ? `?${s}` : "";
}

/** The query string back as a search (the fake server and the demo read it). */
export function parseContextQuery(search: URLSearchParams): Query {
  const q: Query = {};
  const kinds = search
    .getAll("kind")
    .filter((k): k is ContextRecordKind => (CONTEXT_KINDS as readonly string[]).includes(k));
  if (kinds.length) q.kind = kinds;
  const paths = search.getAll("path");
  if (paths.length) q.path = paths;
  const tags = search.getAll("tag");
  if (tags.length) q.tag = tags;
  const repo = search.get("repo");
  if (repo) q.repo = repo;
  const level = search.get("level");
  if (level === "team" || level === "repository" || level === "paths") q.level = level;
  const run = search.get("run");
  if (run) q.run = run;
  const words = search.get("q");
  if (words) q.q = words;
  if (search.get("retired") === "true") q.retired = true;
  if (search.get("superseded") === "true") q.superseded = true;
  const limit = Number(search.get("limit"));
  if (Number.isInteger(limit) && limit > 0) q.limit = Math.min(100, limit);
  const cursor = search.get("cursor");
  if (cursor) q.cursor = cursor;
  return q;
}

/** What the record form holds, as text fields. */
export type ContextDraft = {
  kind: ContextRecordKind;
  title: string;
  body: string;
  level: ContextScope["level"];
  repository: string;
  /** Globs, one per line or comma-separated */
  paths: string;
  tags: string[];
};

export const emptyDraft = (kind: ContextRecordKind): ContextDraft => ({
  kind,
  title: "",
  body: "",
  level: "team",
  repository: "",
  paths: "",
  tags: [],
});

/** The form filled from a record's current content, to revise it. */
export function draftOf(kind: ContextRecordKind, c: ContextRecordContent): ContextDraft {
  return {
    kind,
    title: c.title,
    body: c.body,
    level: c.scope.level,
    repository: c.scope.level === "team" ? "" : c.scope.repository,
    paths: c.scope.level === "paths" ? c.scope.paths.join("\n") : "",
    tags: [...(c.tags ?? [])],
  };
}

const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/**
 * The draft as content, or the first thing wrong with it. `keep` carries what the form doesn't
 * edit (relations, the run) over from the revision being replaced: a revision replaces the whole
 * content, so leaving them out would drop them.
 */
export function contentOf(
  d: ContextDraft,
  keep?: Pick<ContextRecordContent, "relations" | "runId">,
): { ok: true; content: ContextRecordContent } | { ok: false; error: string } {
  const title = d.title.trim();
  if (!title) return { ok: false, error: "Give the record a title" };
  if (!d.body.trim()) return { ok: false, error: "Write what the record says" };
  let scope: ContextScope;
  if (d.level === "team") scope = { level: "team" };
  else {
    const repository = d.repository.trim();
    if (!REPO.test(repository))
      return { ok: false, error: "Name the repository as owner/name, for example acme/shop" };
    if (d.level === "repository") scope = { level: "repository", repository };
    else {
      const paths = d.paths
        .split(/[\n,]/)
        .map((p) => p.trim())
        .filter((p) => p.length > 0);
      if (paths.length === 0) return { ok: false, error: "List at least one path glob" };
      const long = paths.find((p) => p.length > 256);
      if (long) return { ok: false, error: "A path glob is at most 256 characters" };
      scope = { level: "paths", repository, paths };
    }
  }
  const tags = [...new Set(d.tags.map((t) => t.trim()).filter((t) => t.length > 0))];
  const content: ContextRecordContent = { scope, title, body: d.body };
  if (tags.length) content.tags = tags;
  if (keep?.relations?.length) content.relations = keep.relations;
  if (keep?.runId) content.runId = keep.runId;
  return { ok: true, content };
}

/** What the person is told when their write named a revision that is no longer current. */
export function staleText(current?: number): string {
  return `Someone changed this record after you opened it${
    current !== undefined ? ` (it is now at revision ${current})` : ""
  }. Nothing was saved. Read the current revision below, then save again to replace it, or cancel.`;
}

/**
 * A write the factory refused as stale (409 `stale_revision`, P2-R3c H3): the digest it named, and
 * the one the factory said is current (empty when it didn't say).
 */
export type StaleWrite = { sent: string; current: string };

/** Where a write stands: which digest it may name now, or why it may not be sent yet. */
export type WriteGate =
  | { ok: true; expect: string }
  | { ok: false; why: "loading" | "load_failed"; error?: string };

/**
 * The digest a revise or retire names. Before any conflict, the one the person opened the form
 * on. After a stale write, a new write waits until the screen shows a revision other than the one
 * the refused write named, and then names exactly the shown revision's digest: never the digest
 * from the 409 while the old revision is still on screen, and never one the person hasn't seen.
 * A reload still in flight is `loading`; one that failed is `load_failed`, with its error.
 */
export function writeGate(
  opened: string,
  stale: StaleWrite | undefined,
  shown: { digest: string } | undefined,
  loadError?: string,
): WriteGate {
  if (!stale) return { ok: true, expect: opened };
  if (shown && shown.digest !== stale.sent) return { ok: true, expect: shown.digest };
  return loadError
    ? { ok: false, why: "load_failed", error: loadError }
    : { ok: false, why: "loading" };
}
