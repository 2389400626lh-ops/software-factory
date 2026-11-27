/**
 * Context records: their kinds, the limits on their content, the canonical form a revision is
 * stored in, and the revision digest that guards a write.
 */
import { createHash } from "node:crypto";
import type {
  ContextRecordContent,
  ContextRecordKind,
  ContextRelation,
  ContextScope,
  Sha256,
} from "@agentrail/contracts";
import { parsePathGlobs } from "./paths.ts";

export const RECORD_KINDS = [
  "decision",
  "spec",
  "convention",
  "runbook",
  "note",
  "run_summary",
] as const satisfies readonly ContextRecordKind[];

export const RELATION_TYPES = [
  "supersedes",
  "depends_on",
  "blocks",
  "derived_from",
] as const satisfies readonly ContextRelation["type"][];

/** The schema's limits (`events.schema.json`), checked before an event is built. */
export const RECORD_LIMITS = {
  title: 200,
  body: 32_768,
  tags: 16,
  relations: 64,
} as const;

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const RUN_ID = /^r_[A-Za-z0-9]{1,40}$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const TAG = /^[a-z0-9][a-z0-9_.-]{0,62}$/;

export const validId = (value: unknown): value is string =>
  typeof value === "string" && ID.test(value);
export const validRunId = (value: unknown): value is string =>
  typeof value === "string" && RUN_ID.test(value);
export const validRepository = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 200 && REPOSITORY.test(value);

/** Canonical JSON: object keys sorted, no whitespace. The same value always gives the same text. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function sha256(text: string): Sha256 {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function normalizeScope(scope: ContextScope): ContextScope {
  if (scope.level === "team") return { level: "team" };
  if (scope.level === "repository") return { level: "repository", repository: scope.repository };
  return {
    level: "paths",
    repository: scope.repository,
    paths: [...new Set(scope.paths)].sort(order),
  };
}

/**
 * The form a revision is stored in, so two writes that mean the same thing get one digest: tags
 * and paths sorted with duplicates dropped, relations sorted by type and target, and empty
 * optional lists left out. Title and body are kept as written.
 */
export function normalizeContent(content: ContextRecordContent): ContextRecordContent {
  const tags = [...new Set(content.tags ?? [])].sort(order);
  const seen = new Set<string>();
  const relations = (content.relations ?? [])
    .map(({ type, target }) => ({ type, target }))
    .filter((r) => {
      const key = `${r.type}\n${r.target}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => order(a.type, b.type) || order(a.target, b.target));
  return {
    scope: normalizeScope(content.scope),
    title: content.title,
    body: content.body,
    ...(tags.length ? { tags } : {}),
    ...(relations.length ? { relations } : {}),
    ...(content.runId === undefined ? {} : { runId: content.runId }),
  };
}

/**
 * A revision's digest: the SHA-256 of the canonical JSON of `{ recordId, kind, content }`, with
 * the content normalized. It names the content, not its place in the history: a record revised
 * back to an earlier text has that text's digest again.
 */
export function revisionDigest(
  recordId: string,
  kind: ContextRecordKind,
  content: ContextRecordContent,
): Sha256 {
  return sha256(canonical({ recordId, kind, content: normalizeContent(content) }));
}

/** Why a record's content can't be stored, or undefined when it can. */
export function contentProblem(
  recordId: string,
  kind: ContextRecordKind,
  content: ContextRecordContent,
): string | undefined {
  if (!validId(recordId)) return "the record id is not an id";
  if (!(RECORD_KINDS as readonly string[]).includes(kind)) return "unknown record kind";
  if (typeof content !== "object" || content === null) return "the record has no content";
  const { scope, title, body, tags = [], relations = [], runId } = content;
  if (typeof title !== "string" || title.length < 1 || title.length > RECORD_LIMITS.title)
    return `the title has 1 to ${RECORD_LIMITS.title} characters`;
  if (typeof body !== "string" || body.length > RECORD_LIMITS.body)
    return `the body has at most ${RECORD_LIMITS.body} characters`;
  if (typeof scope !== "object" || scope === null) return "the record has no scope";
  if (scope.level !== "team" && scope.level !== "repository" && scope.level !== "paths")
    return "unknown scope level";
  if (scope.level !== "team" && !validRepository(scope.repository))
    return "the scope's repository is not '<owner>/<name>'";
  if (scope.level === "paths") {
    const parsed = parsePathGlobs(scope.paths);
    if (!parsed.ok) return parsed.error;
  }
  if (!Array.isArray(tags) || tags.length > RECORD_LIMITS.tags)
    return `at most ${RECORD_LIMITS.tags} tags`;
  if (tags.some((tag) => typeof tag !== "string" || !TAG.test(tag)))
    return "a tag is lowercase letters, digits, '_', '.' and '-'";
  if (!Array.isArray(relations) || relations.length > RECORD_LIMITS.relations)
    return `at most ${RECORD_LIMITS.relations} relations`;
  for (const relation of relations) {
    if (!(RELATION_TYPES as readonly string[]).includes(relation?.type))
      return "unknown relation type";
    if (!validId(relation.target)) return "a relation's target is not an id";
    if (relation.target === recordId) return "a record can't relate to itself";
  }
  if (runId !== undefined && !validRunId(runId)) return "the run id is not a run id";
  if (kind === "run_summary" && runId === undefined) return "a run summary names its run";
  return undefined;
}
