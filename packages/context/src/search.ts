/**
 * Bounded search over a view: by kind, scope, tag, run and text, a page at a time.
 *
 * Every bound is fixed here, whatever the caller asks for: a page holds at most
 * `SEARCH_LIMITS.maxLimit` hits, a hit carries a snippet and never the body, and the query's own
 * text and lists are capped. The search reads every record of the view once (records are few
 * next to runs' events, and a full-text index can replace the scan behind this function later).
 *
 * The order is fixed too, so pages don't shuffle: by text score when there is text, then the
 * most recently written first, then by id. A cursor names the view's position: the next page is
 * read at that position again, however far the log has moved.
 */
import type { ContextRecordContent, ContextRecordKind, ContextScope } from "@agentrail/contracts";
import type { ContextRecord, ContextView, Position } from "./model.ts";
import { type PathOverlap, parsePathGlobs, pathsOverlap } from "./paths.ts";
import { RECORD_KINDS, validRepository, validRunId } from "./records.ts";

export const SEARCH_LIMITS = {
  defaultLimit: 20,
  maxLimit: 100,
  /** Longest query text, in characters. */
  text: 256,
  /** Most distinct words of the text that are searched for. The rest are ignored. */
  terms: 8,
  /** Most tags in a query. */
  tags: 16,
  /** Longest snippet, in characters. */
  snippet: 240,
} as const;

export type SearchQuery = {
  kinds?: readonly ContextRecordKind[];
  /**
   * Records that apply to this repository: the team's, the repository's, and those scoped to
   * paths of it. With `paths`, only the path-scoped ones that overlap them.
   */
  repository?: string;
  paths?: readonly string[];
  /** Only records scoped at exactly this level. */
  level?: ContextScope["level"];
  /** Records that carry every one of these tags. */
  tags?: readonly string[];
  /** Records that name this run. */
  runId?: string;
  /** Every word must appear in the title, the tags or the body. Case is ignored. */
  text?: string;
  /** Retired and superseded records are left out unless asked for. */
  include?: { retired?: boolean; superseded?: boolean };
  limit?: number;
  cursor?: string;
};

/** A record without its body. */
export type RecordSummary = Omit<ContextRecord, "content"> & {
  title: string;
  scope: ContextScope;
  tags: string[];
  runId?: string;
};

export type SearchHit = {
  record: RecordSummary;
  /** 0 when the query has no text. */
  score: number;
  /** The words of the query found in the record. */
  matched: string[];
  /** One line of the body, around the first word found. */
  snippet: string;
};

export type SearchPage =
  | {
      ok: true;
      /** The position the page was read at. */
      position: Position;
      hits: SearchHit[];
      /** How many records match, on every page together. */
      total: number;
      /** Present when more hits follow. */
      nextCursor?: string;
    }
  | { ok: false; error: "invalid_query"; detail: string };

/** How a record's scope applies to a place: a repository, and maybe paths of it. */
export type Applies =
  | { applies: false }
  | { applies: true; level: ContextScope["level"]; paths?: PathOverlap[] };

/**
 * Whether a record scoped at `scope` says something about `repository` (and `paths` of it). A
 * team record applies everywhere. With no repository asked for, every scope applies.
 */
export function scopeApplies(
  scope: ContextScope,
  repository: string | undefined,
  paths?: readonly string[],
): Applies {
  if (scope.level === "team" || repository === undefined)
    return { applies: true, level: scope.level };
  if (scope.repository !== repository) return { applies: false };
  if (scope.level === "repository" || paths === undefined)
    return { applies: true, level: scope.level };
  const overlaps = pathsOverlap(paths, scope.paths);
  return overlaps.length > 0
    ? { applies: true, level: "paths", paths: overlaps }
    : { applies: false };
}

/** The distinct words of a text, lowercased, in the order they appear. */
export function words(text: string, max = Number.POSITIVE_INFINITY): string[] {
  const out: string[] = [];
  for (const word of text.toLowerCase().split(/[^\p{L}\p{N}_]+/u)) {
    if (word === "" || out.includes(word)) continue;
    if (out.length === max) break;
    out.push(word);
  }
  return out;
}

// A revision's content never changes, so its lowercased text is worked out once.
const lowered = new WeakMap<ContextRecordContent, { title: string; body: string }>();
function lower(content: ContextRecordContent) {
  let text = lowered.get(content);
  if (!text) {
    text = { title: content.title.toLowerCase(), body: content.body.toLowerCase() };
    lowered.set(content, text);
  }
  return text;
}

/**
 * How well a record matches the words. A word in the title counts 8, an exact tag 4, and each of
 * its first five appearances in the body 1. With `every` (a search), a record that lacks one of
 * the words scores 0; without it (a pack relating records to a work item's title), the words it
 * has count.
 */
export function textScore(
  content: ContextRecordContent,
  terms: readonly string[],
  every = true,
): number {
  if (terms.length === 0) return 0;
  const { title, body } = lower(content);
  let score = 0;
  for (const term of terms) {
    let found = title.includes(term) ? 8 : 0;
    if (content.tags?.includes(term)) found += 4;
    for (let from = body.indexOf(term), n = 0; from !== -1 && n < 5; n++) {
      found += 1;
      from = body.indexOf(term, from + term.length);
    }
    if (found === 0 && every) return 0;
    score += found;
  }
  return score;
}

/** One line of the body: around the first of the words found, or its start. */
export function snippet(content: ContextRecordContent, terms: readonly string[]): string {
  const { body } = lower(content);
  const max = SEARCH_LIMITS.snippet;
  let first = -1;
  for (const term of terms) {
    const found = body.indexOf(term);
    if (found !== -1 && (first === -1 || found < first)) first = found;
  }
  // Lowercasing can change a text's length (in a few scripts): then start from the top.
  const start = body.length === content.body.length && first > 60 ? first - 60 : 0;
  const line = content.body
    .slice(start, start + max * 2)
    .replace(/\s+/g, " ")
    .trim();
  const cut = line.length > max ? `${line.slice(0, max - 1)}…` : line;
  return start > 0 ? `…${cut.slice(0, max - 1)}` : cut;
}

export function summarize(record: ContextRecord): RecordSummary {
  const { content, ...rest } = record;
  return {
    ...rest,
    title: content.title,
    scope: content.scope,
    tags: content.tags ?? [],
    ...(content.runId === undefined ? {} : { runId: content.runId }),
  };
}

const invalid = (detail: string): SearchPage => ({ ok: false, error: "invalid_query", detail });

export function searchContext(view: ContextView, query: SearchQuery = {}): SearchPage {
  const { kinds, repository, paths, level, tags = [], runId, text = "", include = {} } = query;
  const limit = query.limit ?? SEARCH_LIMITS.defaultLimit;
  if (!Number.isSafeInteger(limit) || limit < 1)
    return invalid("the limit is a whole number, 1 or more");
  if (kinds?.some((kind) => !(RECORD_KINDS as readonly string[]).includes(kind)))
    return invalid("unknown record kind");
  if (repository !== undefined && !validRepository(repository))
    return invalid("the repository is not '<owner>/<name>'");
  if (paths !== undefined) {
    if (repository === undefined) return invalid("paths need a repository");
    const parsed = parsePathGlobs(paths);
    if (!parsed.ok) return invalid(parsed.error);
  }
  if (level !== undefined && level !== "team" && level !== "repository" && level !== "paths")
    return invalid("unknown scope level");
  if (
    !Array.isArray(tags) ||
    tags.length > SEARCH_LIMITS.tags ||
    tags.some((t) => typeof t !== "string")
  )
    return invalid(`at most ${SEARCH_LIMITS.tags} tags`);
  if (runId !== undefined && !validRunId(runId)) return invalid("the run id is not a run id");
  if (typeof text !== "string" || text.length > SEARCH_LIMITS.text)
    return invalid(`the text has at most ${SEARCH_LIMITS.text} characters`);
  let offset = 0;
  if (query.cursor !== undefined) {
    const parts = /^(\d{1,15}):(\d{1,15})$/.exec(query.cursor);
    if (!parts) return invalid("the cursor is not one this search gave");
    if (Number(parts[1]) !== view.position)
      return invalid("the cursor belongs to another position: read the next page as of it");
    offset = Number(parts[2]);
  }

  const terms = words(text, SEARCH_LIMITS.terms);
  const found: { record: ContextRecord; score: number }[] = [];
  for (const record of view.records()) {
    const { content } = record;
    if (kinds && !kinds.includes(record.kind)) continue;
    if (record.status === "retired" && !include.retired) continue;
    if (record.supersededBy.length > 0 && !include.superseded) continue;
    if (level !== undefined && content.scope.level !== level) continue;
    if (!scopeApplies(content.scope, repository, paths).applies) continue;
    if (tags.some((tag) => !content.tags?.includes(tag))) continue;
    if (runId !== undefined && content.runId !== runId) continue;
    const score = textScore(content, terms);
    if (terms.length > 0 && score === 0) continue;
    found.push({ record, score });
  }
  found.sort(
    (a, b) =>
      b.score - a.score ||
      b.record.written.position - a.record.written.position ||
      (a.record.id < b.record.id ? -1 : a.record.id > b.record.id ? 1 : 0),
  );
  const size = Math.min(limit, SEARCH_LIMITS.maxLimit);
  const page = found.slice(offset, offset + size);
  const next = offset + page.length;
  return {
    ok: true,
    position: view.position,
    hits: page.map(({ record, score }) => ({
      record: summarize(record),
      score,
      matched: terms,
      snippet: snippet(record.content, terms),
    })),
    total: found.length,
    ...(next < found.length ? { nextCursor: `${view.position}:${next}` } : {}),
  };
}
