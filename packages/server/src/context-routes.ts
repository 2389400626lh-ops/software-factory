/**
 * `TEAM_API_ROUTES.context` and `contextRecord` (P2-38): the team's context records over P2-28's
 * service.
 *
 * - Reads need `read`, which the team middleware has already checked for every API call.
 * - A write is checked twice. Here, against the caller's directory view, for a clear 403 that
 *   names the permission (`accessFor`: a note takes `work_items.create`, a run summary
 *   `runs.act_any`, a convention, decision, spec or runbook `workflows.propose`). Then, in the
 *   engine, by the context domain's `mayWrite` against the directory row its own transaction
 *   read, with the proof the edge authenticated (`canActAs`), so a role revoked in between counts.
 * - `revise` and `retire` name the digest the writer read; one that read an older revision is
 *   answered 409 `stale_revision` with the current digest.
 *
 * In solo mode (no directory) these routes answer 404: the API has no context without a team.
 * On a replica they serve reads of its copy, and its middleware refuses writes.
 */
import { createHash } from "node:crypto";
import {
  accessFor,
  type ContextAccess,
  type ContextCommand,
  type ContextRecord,
  type ContextService,
  RECORD_KINDS,
  type RecordSummary,
  type RestrictedRevision,
  SEARCH_LIMITS,
  type SearchQuery,
  validId,
  type WriteResult,
  type Written,
} from "@agentrail/context";
import {
  type AccessAction,
  type Actor,
  type ContextRecordChange,
  type ContextRecordContent,
  type ContextRecordKind,
  type ContextRecordResponse,
  type ContextRecordView,
  type ContextSearchHit,
  type ContextSearchResponse,
  type ContextWriteInfo,
  type ContextWriteResponse,
  type EventId,
  type Sha256,
  TEAM_API_ROUTES,
} from "@agentrail/contracts";
import type { Context, Hono } from "hono";
import { isRecord } from "./requests.ts";
import { type Caller, denied, type ServerEnv } from "./team.ts";

/** What the context routes need of P2-28's `contextService`. */
export type ContextRoutesService = Pick<
  ContextService,
  "create" | "revise" | "retire" | "get" | "history" | "search"
>;

export interface ContextRoutesOptions {
  service: ContextRoutesService & Partial<Pick<ContextService, "restrictedVersions">>;
  /** Resolve live grants, project membership and reference availability on each invocation. */
  restrictedAccess?(c: Context<ServerEnv>): ContextAccess;
  /** Resolve visibility and the particular revision, even if another revision has identical bytes. */
  expired?(
    c: Context<ServerEnv>,
    h: RestrictedRevision,
    event: EventId,
  ): Promise<
    | {
        sha256: Sha256;
        reason: "retention" | "manual" | "secret_detected";
        tombstonedAt: string;
      }
    | undefined
  >;
}

type Helpers = {
  error(c: Context, status: number, message: string): Response;
  jsonBody(
    c: Context,
    max?: number,
  ): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }>;
  /** The caller in team mode (a coordinator with a directory, or a replica). */
  caller(c: Context<ServerEnv>): Caller | undefined;
};

/** A record's body is up to 32 KiB of text, plus its title, tags and relations, as JSON. */
const MAX_WRITE_BYTES = 256 * 1024;
const SHA256 = /^sha256:[0-9a-f]{64}$/;

/** `user:<id>`, `agent:<harness>` (with its run) or `system:<component>`. */
export function writeInfo(written: Written): ContextWriteInfo {
  const { by, at } = written;
  switch (by.kind) {
    case "user":
      return { at, by: `user:${by.id}` };
    case "agent":
      return { at, by: `agent:${by.harness}`, runId: by.runId };
    case "system":
      return { at, by: `system:${by.component}` };
    case "effector":
      return { at, by: `effector:${by.name}` };
  }
}

function summaryView(record: RecordSummary | ContextRecord) {
  return {
    id: record.id,
    ...(record.sensitivity && { sensitivity: record.sensitivity }),
    kind: record.kind,
    revision: record.revision,
    digest: record.digest,
    status: record.status,
    created: writeInfo(record.created),
    written: writeInfo(record.written),
    ...(record.retiredReason === undefined ? {} : { retiredReason: record.retiredReason }),
    supersededBy: [...record.supersededBy],
  };
}

export function recordView(record: ContextRecord): ContextRecordView {
  return { ...summaryView(record), content: record.content };
}

/** The search's query string (`TEAM_API_ROUTES.context`), or why it isn't one. */
export function searchQuery(url: URL): SearchQuery | string {
  const params = url.searchParams;
  const known = new Set([
    "kind",
    "path",
    "tag",
    "repo",
    "level",
    "run",
    "q",
    "retired",
    "superseded",
    "limit",
    "cursor",
  ]);
  for (const name of params.keys()) if (!known.has(name)) return `unknown query parameter: ${name}`;
  for (const name of ["repo", "level", "run", "q", "retired", "superseded", "limit", "cursor"])
    if (params.getAll(name).length > 1) return `${name} is given once`;
  const query: SearchQuery = {};
  const kinds = params.getAll("kind");
  if (kinds.some((k) => !(RECORD_KINDS as readonly string[]).includes(k)))
    return "unknown record kind";
  if (kinds.length) query.kinds = kinds as ContextRecordKind[];
  const paths = params.getAll("path");
  if (paths.length) query.paths = paths;
  const tags = params.getAll("tag");
  if (tags.length) query.tags = tags;
  const repo = params.get("repo");
  if (repo !== null) query.repository = repo;
  const level = params.get("level");
  if (level !== null) {
    if (level !== "team" && level !== "repository" && level !== "paths")
      return "unknown scope level";
    query.level = level;
  }
  const run = params.get("run");
  if (run !== null) query.runId = run;
  const q = params.get("q");
  if (q !== null) query.text = q;
  const include: NonNullable<SearchQuery["include"]> = {};
  for (const name of ["retired", "superseded"] as const) {
    const value = params.get(name);
    if (value === null) continue;
    if (value !== "true" && value !== "false") return `${name} is true or false`;
    if (value === "true") include[name] = true;
  }
  if (include.retired || include.superseded) query.include = include;
  const limit = params.get("limit");
  if (limit !== null) {
    if (!/^[1-9][0-9]{0,2}$/.test(limit) || Number(limit) > SEARCH_LIMITS.maxLimit)
      return `limit is 1 to ${SEARCH_LIMITS.maxLimit}`;
    query.limit = Number(limit);
  }
  const cursor = params.get("cursor");
  if (cursor !== null) query.cursor = cursor;
  return query;
}

/** The write's actor: the person the edge authenticated. */
function actorOf(caller: Caller): Actor {
  return { kind: "user", id: caller.actor.id };
}

/**
 * The engine key of a write: the client's idempotency key, or a fresh one, under the caller's
 * name, so two people's keys never meet. A create's record id is made from it (`idFor`), so a
 * retried create names the record the first one made.
 */
function writeKey(c: Context, caller: Caller, what: string): string {
  const given = c.req.header("idempotency-key");
  const key = given && given.length <= 200 ? given : crypto.randomUUID();
  return `context:web:${createHash("sha256")
    .update(JSON.stringify([caller.actor.kind, caller.actor.id, what, key]))
    .digest("hex")}`;
}

function staleRevision(c: Context, current?: string) {
  return c.json(
    {
      ok: false,
      error: "stale revision: the record changed since it was read",
      code: "stale_revision",
      ...(current && { current }),
    },
    409,
  );
}
function refusal(c: Context, result: Exclude<WriteResult, { ok: true }>, action: AccessAction) {
  switch (result.error) {
    case "not_allowed":
      return denied(c, "role_required", action);
    case "stale_revision":
      return staleRevision(c, result.current);
    case "unknown_record":
      return c.json({ ok: false, error: "unknown context record", code: result.error }, 404);
    case "invalid_record":
    case "invalid_reservation":
    case "wrong_stream":
      return c.json(
        {
          ok: false,
          error: result.detail ?? result.error.replaceAll("_", " "),
          code: result.error,
        },
        400,
      );
    case "not-authority":
      return c.json({ ok: false, error: "this node does not write the team's log" }, 503);
    case "clock-ahead":
      return c.json({ ok: false, error: "the log's clock is ahead of this node's" }, 503);
    case "too-large":
      return c.json({ ok: false, error: "the write is too large", code: result.error }, 413);
    default:
      return c.json(
        { ok: false, error: result.error.replaceAll(/[_-]/g, " "), code: result.error },
        409,
      );
  }
}

function content(value: unknown): ContextRecordContent | undefined {
  return isRecord(value) ? (value as unknown as ContextRecordContent) : undefined;
}

export function contextRoutes(
  app: Hono<ServerEnv>,
  options: ContextRoutesOptions | undefined,
  helpers: Helpers,
) {
  const { error, jsonBody } = helpers;
  const service = options?.service;
  function caller(c: Context<ServerEnv>) {
    return service ? helpers.caller(c) : undefined;
  }

  function access(c: Context<ServerEnv>): ContextAccess | undefined {
    const who = caller(c);
    return who?.view.can(who.actor, "read_restricted") ? options?.restrictedAccess?.(c) : undefined;
  }
  async function written(
    c: Context<ServerEnv>,
    recordId: string,
    events: readonly EventId[],
    status: 200 | 201,
    change?: ContextRecordChange,
  ) {
    const history = await service?.history(recordId, access(c));
    const event = events.at(-1);
    // A replay returns the original event ids, even if later revisions have already committed.
    let record = history?.find((r) => r.event === event);
    if (!event && change && history) {
      // A no-op receipt has no events. A retirement is terminal; an unchanged edit
      // acknowledged an active revision with the supplied content digest.
      const matches = history.filter((r) =>
        change.kind === "retire"
          ? r.status === "retired"
          : r.status === "active" && r.digest === change.expect,
      );
      if (matches.length > 1) return staleRevision(c, history.at(-1)?.digest);
      record = matches[0];
    }
    if (!record) return error(c, 500, "the acknowledged record revision can't be read");
    return c.json(
      { recordId, revision: record.revision, digest: record.digest } satisfies ContextWriteResponse,
      status,
    );
  }

  app.get(TEAM_API_ROUTES.context, async (c) => {
    if (!service || !caller(c)) return error(c, 404, "no team context");
    const query = searchQuery(new URL(c.req.url));
    if (typeof query === "string") return error(c, 400, query);
    const page = await service.search(query, access(c));
    if (!page.ok) return error(c, 400, page.detail);
    const hits = page.hits.map(
      ({ record, snippet }): ContextSearchHit => ({
        ...summaryView(record),
        title: record.title,
        scope: record.scope,
        tags: [...record.tags],
        ...(record.runId === undefined ? {} : { runId: record.runId }),
        ...(snippet ? { snippet } : {}),
      }),
    );
    return c.json({
      hits,
      ...(page.nextCursor === undefined ? {} : { next: page.nextCursor }),
    } satisfies ContextSearchResponse);
  });

  app.post(TEAM_API_ROUTES.context, async (c) => {
    const who = caller(c);
    if (!service || !who) return error(c, 404, "no team context");
    const parsed = await jsonBody(c, MAX_WRITE_BYTES);
    if (!parsed.ok) return parsed.response;
    const body = parsed.value;
    if (!isRecord(body) || typeof body.kind !== "string" || !content(body.content))
      return error(c, 400, "a context record is { kind, content }");
    if (!(RECORD_KINDS as readonly string[]).includes(body.kind))
      return error(c, 400, "unknown record kind");
    if (
      body.sensitivity !== undefined &&
      body.sensitivity !== "normal" &&
      body.sensitivity !== "restricted"
    )
      return error(c, 400, "invalid sensitivity");
    if (body.sensitivity === "restricted" && !access(c))
      return denied(c, "role_required", "read_restricted");
    const record = {
      ...(body.sensitivity === "restricted" && { sensitivity: "restricted" as const }),
      kind: body.kind as ContextRecordKind,
      content: body.content as never,
    };
    const command: ContextCommand = {
      kind: "create",
      recordId: "",
      recordKind: record.kind,
      content: record.content,
    };
    const action = accessFor(command, null);
    if (!who.view.can(who.actor, action)) return denied(c, "role_required", action);
    const result = await service.create(
      { key: writeKey(c, who, "create"), actor: actorOf(who), authenticatedBy: who.proof },
      record,
    );
    if (!result.ok) return refusal(c, result, action);
    return written(c, result.recordId, result.events, 201);
  });

  app.get(TEAM_API_ROUTES.contextRecord, async (c) => {
    if (!service || !caller(c)) return error(c, 404, "no team context");
    const id = c.req.param("id");
    if (!validId(id)) return error(c, 404, `unknown context record: ${id}`);
    const versions = await service.restrictedVersions?.(id);
    if (versions?.length) {
      const current = versions.at(-1)!;
      const allow = access(c);
      if (!allow) return error(c, 404, `unknown context record: ${id}`);
      const revisions = [];
      for (const { record, ref } of versions) {
        if (
          !(await allow(ref.handle, ref.event)) &&
          !(await options?.expired?.(c, ref.handle, ref.event))
        )
          continue;
        revisions.push({
          revision: record.revision,
          digest: record.digest,
          status: record.status,
          written: writeInfo(record.written),
        });
      }
      const { ref, record } = current;
      const full = (await allow(ref.handle, ref.event)) ? await service.get(id, allow) : undefined;
      if (full && full.revision === record.revision && (await allow(ref.handle, ref.event)))
        return c.json({ record: recordView(full), revisions });
      const tombstone = await options?.expired?.(c, ref.handle, ref.event);
      if (!tombstone) return error(c, 404, `unknown context record: ${id}`);
      return c.json({
        record: {
          ...record,
          created: writeInfo(record.created),
          written: writeInfo(record.written),
          availability: { state: "tombstoned", tombstone },
        },
        revisions,
      });
    }
    const record = await service.get(id);
    if (!record) return error(c, 404, `unknown context record: ${id}`);
    const revisions = (await service.history(id)).map((r) => ({
      revision: r.revision,
      digest: r.digest,
      status: r.status,
      written: writeInfo(r),
    }));
    return c.json({ record: recordView(record), revisions } satisfies ContextRecordResponse);
  });

  // A same-content edit has no event. When its receipt matches one active revision
  // in immutable history, return that revision and digest (200). If content was
  // reverted and the digest occurs more than once, return 409 stale_revision with
  // the current digest so the client can reload.
  app.post(TEAM_API_ROUTES.contextRecord, async (c) => {
    const who = caller(c);
    if (!service || !who) return error(c, 404, "no team context");
    const id = c.req.param("id");
    if (!validId(id)) return error(c, 404, `unknown context record: ${id}`);
    const parsed = await jsonBody(c, MAX_WRITE_BYTES);
    if (!parsed.ok) return parsed.response;
    const change = parseChange(parsed.value);
    if (typeof change === "string") return error(c, 400, change);
    const current = await service.get(id, access(c));
    if (!current) return error(c, 404, `unknown context record: ${id}`);
    const command: ContextCommand =
      change.kind === "revise"
        ? { kind: "revise", recordId: id, expect: change.expect, content: change.content }
        : { kind: "retire", recordId: id, expect: change.expect };
    const action = accessFor(command, {
      recordId: id,
      kind: current.kind,
      revision: current.revision,
      digest: current.digest,
      status: current.status,
    });
    if (!who.view.can(who.actor, action)) return denied(c, "role_required", action);
    const by = {
      key: writeKey(c, who, `${change.kind}:${id}:${change.expect}`),
      actor: actorOf(who),
      authenticatedBy: who.proof,
    };
    const result =
      change.kind === "revise"
        ? await service.revise(by, id, change.expect, change.content)
        : await service.retire(by, id, change.expect, change.reason);
    if (!result.ok) return refusal(c, result, action);
    return written(c, id, result.events, 200, change);
  });
}

function parseChange(value: unknown): ContextRecordChange | string {
  if (!isRecord(value)) return "a change is { kind: 'revise' | 'retire', expect, … }";
  if ("sensitivity" in value) return "sensitivity is immutable";
  const { kind, expect } = value;
  if (typeof expect !== "string" || !SHA256.test(expect))
    return "expect is the digest of the revision read (sha256:<hex>)";
  if (kind === "revise") {
    const body = content(value.content);
    if (!body) return "a revision carries the record's whole content";
    return { kind, expect: expect as ContextRecordChange["expect"], content: body };
  }
  if (kind === "retire") {
    if (value.reason !== undefined && typeof value.reason !== "string") return "the reason is text";
    return {
      kind,
      expect: expect as ContextRecordChange["expect"],
      ...(value.reason === undefined ? {} : { reason: value.reason }),
    };
  }
  return "a change's kind is revise or retire";
}
