/**
 * The context service: the domain's commands and the read model's reads behind one object, for
 * whoever serves them (the factory MCP's `context.*` tools, the web API, the agent stage).
 *
 * Writes go to an engine that runs the context domain, alone or composed with others
 * (`composeDomains`, prefix `CONTEXT_PREFIX`). A refusal comes back as a value. Reads come from a
 * model folded from that engine's store; every read first folds what the log has gained, so a
 * caller sees what it wrote.
 */
import type {
  Actor,
  ContextRecordContent,
  ContextRecordKind,
  ContextReservationHolder,
  EventId,
  Sha256,
} from "@agentrail/contracts";
import type { Command, Handled, Json } from "@agentrail/core";
import type { EventStore } from "@agentrail/store";
import {
  type ContextCommand,
  ContextCommandError,
  type PathsCommand,
  type RecordCommand,
  type Refused,
  streamOf,
} from "./domain.ts";
import {
  type AsOf,
  type ContextModel,
  type ContextView,
  contextModel,
  type ViewResult,
} from "./model.ts";
import { assemblePack, intentBriefing, type PackRequest } from "./pack.ts";
import { contentProblem, sha256 } from "./records.ts";
import {
  type ContextBlobs,
  hydrateRestricted,
  prepareRestricted,
  type RestrictedRevision,
} from "./restricted.ts";
import { type SearchPage, type SearchQuery, searchContext } from "./search.ts";

/**
 * A model kept up with a store's log. `sync` reads what was appended since the last call, a
 * page at a time, and folds it; calls are queued, so two never race on the cursor.
 */
export function contextReader(store: EventStore, model: ContextModel = contextModel()) {
  let cursor: number | string = 0;
  let chain: Promise<unknown> = Promise.resolve();
  function sync(): Promise<number> {
    const next = chain.then(async () => {
      let added = 0;
      for (;;) {
        const page = await store.transaction((tx) => tx.historyPage(cursor, 256));
        for (const { position, event } of page) {
          if (model.apply(event)) added++;
          cursor = position;
        }
        if (page.length < 256) return added;
      }
    });
    chain = next.catch(() => undefined);
    return next;
  }
  return { model, sync };
}

export type ContextReader = ReturnType<typeof contextReader>;

/** What every write names: an idempotency key, and who is writing. */
export type Write = { key: string; actor: Actor; authenticatedBy?: Json; correlationId?: string };

export type WriteResult =
  /** `events` is empty when the write changed nothing (the same content, a lease already free). */
  | { ok: true; events: EventId[] }
  | Refused
  /** The engine's own refusals: this node may not write, or the key was used for another command. */
  | { ok: false; error: Exclude<Handled, { ok: true }>["error"] };

export type ContextAccess = (handle: RestrictedRevision, event: EventId) => Promise<boolean>;
export type ContextServiceDeps = {
  restricted?: {
    blobs: ContextBlobs;
    /** Authorize the writer, scan bytes and reserve the hash as restricted before
     * invoking publish. Keep the reservation until publish commits or aborts. */
    stage(
      by: Write,
      handle: RestrictedRevision,
      bytes: Uint8Array,
      publish: () => Promise<WriteResult>,
    ): Promise<WriteResult>;
  };
  /** `engine.handle` of an engine that runs the context domain. */
  handle(command: Command<ContextCommand>): Promise<Handled>;
  reader: ContextReader;
  clock?: () => number;
};

/** An id for a new record or reservation, from the write's key: a retry gets the same one. */
export const idFor = (prefix: string, key: string) => `${prefix}_${sha256(key).slice(7, 23)}`;

export function contextService({
  handle,
  reader,
  restricted,
  clock = Date.now,
}: ContextServiceDeps) {
  async function write(by: Write, body: RecordCommand | PathsCommand): Promise<WriteResult> {
    const { key, actor, authenticatedBy, correlationId } = by;
    try {
      const handled = await handle({
        key,
        stream: streamOf(body),
        actor,
        body: { ...body, ...(authenticatedBy === undefined ? {} : { authenticatedBy }) },
        ...(correlationId === undefined ? {} : { correlationId }),
      });
      return handled.ok ? { ok: true, events: handled.ids } : handled;
    } catch (error) {
      if (error instanceof ContextCommandError) return error.refusal;
      throw error;
    }
  }
  /** The view at the head, after folding what the log has gained. */
  async function publish(
    by: Write,
    cmd: Extract<RecordCommand, { kind: "create" | "revise" }>,
    kind: ContextRecordKind,
    revision: number,
  ): Promise<WriteResult> {
    if (!restricted) return { ok: false, error: "not_allowed" };
    if (contentProblem(cmd.recordId, kind, cmd.content))
      return { ok: false, error: "invalid_record" };
    const { handle, bytes } = prepareRestricted(cmd.recordId, kind, revision, cmd.content);
    return restricted.stage(by, handle, bytes, async () => {
      if ((await restricted.blobs.put(bytes, handle.blob.mediaType)) !== handle.blob.sha256)
        throw new Error("restricted content unavailable");
      await hydrateRestricted(handle, restricted.blobs);
      return write(by, cmd);
    });
  }
  async function view(access?: ContextAccess): Promise<ContextView> {
    await reader.sync();
    if (access && restricted) {
      const v = await reader.model.authorizedView(restricted.blobs, access);
      if (v.ok) return v.view;
    }
    return reader.model.view();
  }

  return {
    /** Writes a new record. Without `recordId` it gets one made from the key. */
    async create(
      by: Write,
      record: {
        sensitivity?: "normal" | "restricted";
        recordId?: string;
        kind: ContextRecordKind;
        content: ContextRecordContent;
      },
    ): Promise<WriteResult & { recordId: string }> {
      const recordId = record.recordId ?? idFor("ctx", by.key);
      if (
        record.sensitivity !== undefined &&
        record.sensitivity !== "normal" &&
        record.sensitivity !== "restricted"
      )
        return { ok: false, error: "invalid_record", recordId };
      const cmd: Extract<RecordCommand, { kind: "create" }> = {
        kind: "create",
        recordId,
        recordKind: record.kind,
        content: record.content,
        ...(record.sensitivity === "restricted" && { sensitivity: record.sensitivity }),
      };
      if (record.sensitivity === "restricted" && record.recordId !== undefined)
        return { ok: false, error: "invalid_record", recordId };
      const result =
        cmd.sensitivity === "restricted"
          ? await publish(by, cmd, record.kind, 1)
          : await write(by, cmd);
      return { ...result, recordId };
    },
    /** Replaces a record's content. `expect`: the digest of the revision the writer read. */
    async revise(by: Write, recordId: string, expect: Sha256, content: ContextRecordContent) {
      await reader.sync();
      const prior = reader.model.restrictedHead(recordId);
      const cmd = { kind: "revise", recordId, expect, content } as const;
      return prior
        ? publish(by, cmd, prior.handle.kind, prior.handle.revision + 1)
        : write(by, cmd);
    },
    retire: (by: Write, recordId: string, expect: Sha256, reason?: string) =>
      write(by, { kind: "retire", recordId, expect, ...(reason === undefined ? {} : { reason }) }),
    /** Takes a lease on paths. A `conflict` refusal lists the reservations in the way. */
    async reserve(
      by: Write,
      reservation: {
        reservationId?: string;
        repository: string;
        paths: string[];
        holder: ContextReservationHolder;
        ttlMs?: number;
        purpose?: string;
      },
    ): Promise<WriteResult & { reservationId: string }> {
      const reservationId = reservation.reservationId ?? idFor("rsv", by.key);
      const result = await write(by, { kind: "reserve", ...reservation, reservationId });
      return { ...result, reservationId };
    },
    /** The holder's heartbeat: moves the deadline to one lease length from now. */
    heartbeat: (
      by: Write,
      lease: { reservationId: string; repository: string; holder: ContextReservationHolder },
    ) => write(by, { kind: "heartbeat", ...lease }),
    release: (
      by: Write,
      lease: {
        reservationId: string;
        repository: string;
        holder: ContextReservationHolder;
        reason?: string;
      },
    ) => write(by, { kind: "release", ...lease }),

    async restrictedVersions(id: string) {
      await reader.sync();
      return reader.model.restrictedVersions(id);
    },
    view,
    /**
     * The view as of a position, or after any event of the log (a point-in-time read). Search
     * it with `searchContext`; pack from it with `assemblePack`.
     */
    async at(asOf: AsOf, access?: ContextAccess): Promise<ViewResult> {
      await reader.sync();
      return access && restricted
        ? reader.model.authorizedView(restricted.blobs, access, asOf)
        : reader.model.at(asOf);
    },
    /** The position the reads are at, and the event at it. */
    async head() {
      await reader.sync();
      return reader.model.head();
    },
    get: async (id: string, access?: ContextAccess) => (await view(access)).get(id),
    history: async (id: string, access?: ContextAccess) => (await view(access)).history(id),
    /**
     * A page of a search at the head. A cursor carries the position its first page was read at,
     * so the pages that follow are read there too, whatever was written in between.
     */
    async search(query: SearchQuery = {}, access?: ContextAccess): Promise<SearchPage> {
      const head = await view(access);
      const from = /^(\d{1,15}):/.exec(query.cursor ?? "")?.[1];
      const found =
        from === undefined
          ? undefined
          : access && restricted
            ? await reader.model.authorizedView(restricted.blobs, access, Number(from))
            : reader.model.at(Number(from));
      return searchContext(found?.ok ? found.view : head, query);
    },
    pack: async (request: PackRequest, access?: ContextAccess) =>
      assemblePack(
        await view(
          request.repository && access
            ? (h, e) =>
                h.scope.level === "repository" && h.scope.repository === request.repository
                  ? access(h, e)
                  : Promise.resolve(false)
            : undefined,
        ),
        request,
      ),
    /** The reservations held now, by the service's clock. */
    reservations: async (query: { repository?: string } = {}) =>
      (await view()).reservations({ ...query, now: clock() }),
    /** Who else holds reservations that overlap these paths now. It takes none. */
    briefing: async (query: {
      repository: string;
      paths: readonly string[];
      holder?: ContextReservationHolder;
    }) => intentBriefing(await view(), { ...query, now: clock() }),
  };
}

export type ContextService = ReturnType<typeof contextService>;
