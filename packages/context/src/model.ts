/**
 * The read model: every record revision and every reservation change, folded from the log in
 * log order, and read at any position.
 *
 * Nothing folded is ever changed afterwards: a revision or a reservation change is appended
 * with the position it was written at. A view is those lists read up to one position, so a view
 * of the past costs what a view of the head costs, never goes stale, and can't be disturbed by
 * later events. Reading "as of" a position gives exactly what folding the log up to that
 * position gives (the tests hold it to that).
 *
 * Positions. The model counts the context events it has folded: that count is a `Position`, and
 * it is the same on the coordinator and on every replica, because they hold the same log. A
 * caller may also name any event of the log by its id (the API's `x-factory-event-head`): the
 * model remembers, for each node, how many context events came before each of its events.
 *
 * The model is in memory and rebuilt from the log at start, as the server's read models are.
 *
 * What a read returns can't change the model. Everything folded is a deep-frozen copy of the
 * event's values, and every list a view builds is frozen, so a reader holding a record (its
 * content, scope, tags, relations, `supersededBy`, who wrote it) or a reservation can't change
 * what a later read, search or pack sees under the same position and digest.
 */
import {
  type Actor,
  type ContextRecordContent,
  type ContextRecordKind,
  type ContextRelation,
  type ContextReservationHolder,
  type EventEnvelope,
  type EventId,
  parseEventId,
  type Sha256,
} from "@agentrail/contracts";
import { holderKey, isContextEvent, maySupersede, type PathConflict } from "./domain.ts";
import { pathsOverlap } from "./paths.ts";
import { type ContextBlobs, hydrateRestricted, type RestrictedRevision } from "./restricted.ts";

/** How many context events came before a point of the log, counting the one at it. */
export type Position = number;
/** A position, or the id of any event the model has read. */
export type AsOf = Position | EventId;

/** Where and by whom something was written. */
export type Written = { position: Position; event: EventId; at: string; by: Actor };

export type ContextRecord = {
  sensitivity?: "restricted";
  id: string;
  kind: ContextRecordKind;
  revision: number;
  /** The digest of the content. A retired record keeps its last content and digest. */
  digest: Sha256;
  status: "active" | "retired";
  content: ContextRecordContent;
  created: Written;
  /** The write that made this revision (for a retired record, the retirement). */
  written: Written;
  retiredReason?: string;
  /** The active records, at this view, that supersede this one. Empty: it stands. */
  supersededBy: string[];
};

export type RevisionInfo = Written & {
  revision: number;
  digest: Sha256;
  status: "active" | "retired";
};

export type RelationEdge = { type: ContextRelation["type"]; from: string; to: string };

export type Reservation = {
  id: string;
  repository: string;
  paths: string[];
  holder: ContextReservationHolder;
  ttlMs: number;
  purpose?: string;
  acquired: Written;
  /** The deadline as this view knows it. */
  expiresAt: string;
};

type Version = Written & {
  privateRef?: { event: EventId; handle: RestrictedRevision };
  revision: number;
  digest: Sha256;
  status: "active" | "retired";
  content?: ContextRecordContent;
  reason?: string;
};
type Entry = { id: string; kind: ContextRecordKind; versions: Version[] };
type Change = { position: Position; state: "held" | "released" | "expired"; expiresAt: number };
type Held = Omit<Reservation, "expiresAt"> & { changes: Change[] };

/** No record supersedes this one: one frozen list for all. */
const NONE = Object.freeze([]) as unknown as string[];

/** A deep-frozen copy of a value from an event, so nothing a reader is handed can change it. */
function frozen<T>(value: T): T {
  return deepFreeze(structuredClone(value));
}
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) deepFreeze(inner);
  }
  return value;
}

/** The last item written at or before `position`. The list is in position order. */
function at<T extends { position: Position }>(list: readonly T[], position: Position) {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if ((list[mid] as T).position <= position) low = mid + 1;
    else high = mid;
  }
  return low === 0 ? undefined : list[low - 1];
}

export interface ContextView {
  /** The position this view reads at. */
  readonly position: Position;
  /** The last context event at or before it. Undefined before the first one. */
  readonly event: EventId | undefined;
  get(id: string): ContextRecord | undefined;
  /** One revision of a record, by its number. */
  revision(id: string, revision: number): ContextRecord | undefined;
  /** A record's revisions up to this view, oldest first. */
  history(id: string): RevisionInfo[];
  /** Every record at this view, in the order they were first written. */
  records(): ContextRecord[];
  /** How many records this view holds. */
  count(): number;
  /** A record's own relations, and the relations of active records that name it. */
  outgoing(id: string): RelationEdge[];
  incoming(id: string): RelationEdge[];
  /** The reservations held at `now`, as this view knows them, in the order they were taken. */
  reservations(query: { now: number; repository?: string }): Reservation[];
  /** Other holders' reservations that overlap `paths` at `now`. */
  conflicts(query: {
    repository: string;
    paths: readonly string[];
    now: number;
    holder?: ContextReservationHolder;
  }): PathConflict[];
}

export type ViewResult = { ok: true; view: ContextView } | { ok: false; error: "unknown_position" };

export function contextModel() {
  let position: Position = 0;
  /** Context events' ids, by position - 1. */
  const events: EventId[] = [];
  const records = new Map<string, Entry>();
  /** Records in the order they were first written, with that position. */
  const order: { id: string; position: Position }[] = [];
  const reservations: Held[] = [];
  /** The latest reservation with a repository's id (an id may come back after its lease ended). */
  const latest = new Map<string, Held>();
  /**
   * Per node: its last event read, and `[seq, position]` for each of its events before which the
   * position had moved since its previous one. An event's position is that of the last mark at or
   * before its seq.
   */
  const nodes = new Map<string, { last: number; marks: [seq: number, position: Position][] }>();

  const written = (e: EventEnvelope): Written =>
    Object.freeze({ position, event: e.id, at: e.occurredAt, by: frozen(e.actor) });

  function fold(e: EventEnvelope) {
    if (!isContextEvent(e)) return;
    position++;
    events.push(e.id);
    switch (e.type) {
      case "context.record_created":
      case "context.record_revised": {
        const { recordId: id, kind, revision, digest } = e.payload;
        let entry = records.get(id);
        const prior = entry?.versions.at(-1);
        if (prior && !!prior.privateRef !== (e.typeVersion === 2))
          throw new Error("record classification conflict");
        if (
          e.typeVersion === 2 &&
          ((prior?.revision ?? 0) + 1 !== revision ||
            prior?.status === "retired" ||
            (e.type === "context.record_revised" &&
              (prior?.digest !== e.payload.previousDigest || entry?.kind !== kind)))
        )
          throw new Error("invalid restricted revision");
        if (!entry) {
          entry = { id, kind, versions: [] };
          records.set(id, entry);
          order.push({ id, position });
        }
        entry.versions.push({
          ...written(e),
          revision,
          digest,
          status: "active",
          ...(e.typeVersion === 2
            ? {
                privateRef: frozen({
                  event: e.id,
                  handle: {
                    recordId: id,
                    kind,
                    revision,
                    digest,
                    sensitivity: e.payload.sensitivity,
                    scope: e.payload.scope,
                    blob: e.payload.blob,
                  },
                }),
              }
            : { content: frozen(e.payload.content) }),
        });
        return;
      }
      case "context.record_retired": {
        const { recordId: id, revision } = e.payload;
        const reason = e.typeVersion === 1 ? e.payload.reason : undefined;
        const entry = records.get(id);
        const last = entry?.versions.at(-1);
        if (!entry || !last) return;
        if (
          !!last.privateRef !== (e.typeVersion === 2) ||
          (e.typeVersion === 2 &&
            (last.status === "retired" ||
              last.revision + 1 !== revision ||
              e.payload.digest !== last.digest ||
              entry.kind !== e.payload.kind))
        )
          throw new Error("invalid retirement");
        entry.versions.push({
          ...written(e),
          revision,
          digest: last.digest,
          status: "retired",
          ...(last.privateRef ? { privateRef: last.privateRef } : { content: last.content! }),
          ...(reason === undefined ? {} : { reason }),
        });
        return;
      }
      case "context.paths_reserved": {
        const {
          reservationId: id,
          repository,
          paths,
          holder,
          ttlMs,
          expiresAt,
          purpose,
        } = e.payload;
        const held: Held = {
          id,
          repository,
          paths: frozen(paths),
          holder: frozen(holder),
          ttlMs,
          ...(purpose === undefined ? {} : { purpose }),
          acquired: written(e),
          changes: [{ position, state: "held", expiresAt: Date.parse(expiresAt) }],
        };
        reservations.push(held);
        latest.set(`${repository}\n${id}`, held);
        return;
      }
      case "context.reservation_renewed":
      case "context.reservation_released":
      case "context.reservation_expired": {
        const { reservationId: id, repository, expiresAt } = e.payload;
        const held = latest.get(`${repository}\n${id}`);
        const last = held?.changes.at(-1);
        if (!held || last?.state !== "held") return;
        const deadline = Date.parse(expiresAt);
        if (e.type === "context.reservation_renewed")
          held.changes.push({ position, state: "held", expiresAt: deadline });
        else if (e.type === "context.reservation_released")
          held.changes.push({ position, state: "released", expiresAt: last.expiresAt });
        // A timer set for a deadline that has since moved says nothing about the lease.
        else if (last.expiresAt === deadline)
          held.changes.push({ position, state: "expired", expiresAt: deadline });
        return;
      }
    }
  }

  /**
   * Folds the log's next event. Give it every event of the log, in log order, whatever its
   * stream: the others only tell the model where they sit. An event already read is ignored.
   * Returns whether it was a context event.
   */
  function apply(e: EventEnvelope): boolean {
    const node = nodes.get(e.node) ?? { last: 0, marks: [] };
    if (e.seq <= node.last) return false;
    nodes.set(e.node, node);
    const before = position;
    fold(e);
    node.last = e.seq;
    if (node.marks.at(-1)?.[1] !== position) node.marks.push([e.seq, position]);
    return position !== before;
  }

  function positionOf(asOf: AsOf): Position | undefined {
    if (typeof asOf === "number")
      return Number.isSafeInteger(asOf) && asOf >= 0 && asOf <= position ? asOf : undefined;
    let id: { node: string; seq: number };
    try {
      id = parseEventId(asOf);
    } catch {
      return undefined;
    }
    const node = nodes.get(id.node);
    if (!node || id.seq > node.last) return undefined;
    let found: Position = 0;
    for (const [seq, mark] of node.marks) {
      if (seq > id.seq) break;
      found = mark;
    }
    return found;
  }

  function viewAt(p: Position, hydrated?: Map<EventId, ContextRecordContent>): ContextView {
    const contentOf = (v: Version) =>
      v.privateRef ? hydrated?.get(v.privateRef.event) : v.content;
    const record = (entry: Entry, version: Version): ContextRecord => ({
      id: entry.id,
      kind: entry.kind,
      revision: version.revision,
      digest: version.digest,
      status: version.status,
      content: contentOf(version)!,
      ...(version.privateRef && { sensitivity: "restricted" as const }),
      created: pick(entry.versions[0] as Version),
      written: pick(version),
      ...(version.reason === undefined ? {} : { retiredReason: version.reason }),
      supersededBy: superseding().get(entry.id) ?? NONE,
    });
    const current = (id: string) => {
      const entry = records.get(id);
      const version = entry && at(entry.versions, p);
      return entry && version && contentOf(version) ? { entry, version } : undefined;
    };
    function* visible() {
      for (const { id, position: created } of order) {
        if (created > p) return;
        const found = current(id);
        if (found) yield found;
      }
    }
    // Built on first use and kept: a view never changes.
    let edges:
      | { incoming: Map<string, RelationEdge[]>; superseding: Map<string, string[]> }
      | undefined;
    function relations() {
      if (edges) return edges;
      const incoming = new Map<string, RelationEdge[]>();
      const superseding = new Map<string, string[]>();
      for (const { entry, version } of visible()) {
        // A retired record's relations no longer hold: retiring a replacement restores what
        // it replaced.
        if (version.status !== "active") continue;
        for (const { type, target } of contentOf(version)?.relations ?? []) {
          const list = incoming.get(target) ?? [];
          list.push(Object.freeze({ type, from: entry.id, to: target }));
          incoming.set(target, list);
          // A replacement counts only where its kind may replace the target's: a note can't
          // displace a convention (`maySupersede`). A target not written yet is replaced by
          // nothing it could be read as.
          const replaced = current(target)?.entry.kind;
          if (type === "supersedes" && replaced && maySupersede(entry.kind, replaced))
            superseding.set(target, [...(superseding.get(target) ?? []), entry.id]);
        }
      }
      for (const list of superseding.values()) Object.freeze(list);
      edges = { incoming, superseding };
      return edges;
    }
    const superseding = () => relations().superseding;
    function held(query: { now: number; repository?: string }) {
      const out: { held: Held; expiresAt: number }[] = [];
      for (const reservation of reservations) {
        if (reservation.acquired.position > p) break;
        if (query.repository !== undefined && reservation.repository !== query.repository) continue;
        const change = at(reservation.changes, p);
        if (change?.state === "held" && change.expiresAt > query.now)
          out.push({ held: reservation, expiresAt: change.expiresAt });
      }
      return out;
    }
    return {
      position: p,
      event: p === 0 ? undefined : events[p - 1],
      get(id) {
        const found = current(id);
        return found && record(found.entry, found.version);
      },
      revision(id, revision) {
        const entry = records.get(id);
        const version = entry?.versions.find((v) => v.revision === revision && v.position <= p);
        return entry && version && contentOf(version) ? record(entry, version) : undefined;
      },
      history(id) {
        const versions = records.get(id)?.versions ?? [];
        return versions
          .filter((v) => v.position <= p && contentOf(v))
          .map(({ revision, digest, status, ...where }) => ({
            ...pick(where),
            revision,
            digest,
            status,
          }));
      },
      records: () => [...visible()].map(({ entry, version }) => record(entry, version)),
      count() {
        let n = 0;
        for (const _ of visible()) n++;
        return n;
      },
      outgoing(id) {
        const found = current(id);
        return ((found && contentOf(found.version)?.relations) ?? []).map(({ type, target }) => ({
          type,
          from: id,
          to: target,
        }));
      },
      incoming: (id) => [...(relations().incoming.get(id) ?? [])],
      reservations: (query) =>
        held(query).map(({ held: { changes: _, ...reservation }, expiresAt }) => ({
          ...reservation,
          expiresAt: new Date(expiresAt).toISOString(),
        })),
      conflicts({ repository, paths, now, holder }) {
        const mine = holder && holderKey(holder);
        const out: PathConflict[] = [];
        for (const { held: reservation, expiresAt } of held({ now, repository })) {
          if (holderKey(reservation.holder) === mine) continue;
          const overlaps = pathsOverlap(paths, reservation.paths);
          if (overlaps.length > 0)
            out.push({
              reservationId: reservation.id,
              holder: reservation.holder,
              expiresAt: new Date(expiresAt).toISOString(),
              paths: overlaps,
            });
        }
        return out;
      },
    };
  }

  // The head's view is kept until the next context event, so its relation index is built once.
  let cached: ContextView | undefined;
  function headView(): ContextView {
    if (cached?.position !== position) cached = viewAt(position);
    return cached;
  }

  return {
    apply,
    /** Safe metadata for an authorized detail/history response when bytes expired. */
    restrictedVersions(id: string) {
      const entry = records.get(id);
      if (!entry) return [];
      return entry.versions.flatMap((v) =>
        v.privateRef
          ? [
              {
                ref: v.privateRef,
                record: {
                  id: entry.id,
                  kind: entry.kind,
                  revision: v.revision,
                  digest: v.digest,
                  status: v.status,
                  created: pick(entry.versions[0]!),
                  written: pick(v),
                },
              },
            ]
          : [],
      );
    },
    restrictedHead(id: string) {
      return records.get(id)?.versions.at(-1)?.privateRef;
    },
    /** No hydrated content is cached. Access resolves current grants and expiry
     * even for a historical revision. A denied project contributes no edges. */
    async authorizedView(
      blobs: Pick<ContextBlobs, "get">,
      allow: (h: RestrictedRevision, event: EventId) => Promise<boolean>,
      asOf: AsOf = position,
    ): Promise<ViewResult> {
      const p = positionOf(asOf);
      if (p === undefined) return { ok: false, error: "unknown_position" };
      const data = new Map<EventId, ContextRecordContent>();
      for (const entry of records.values())
        for (const v of entry.versions) {
          const ref = v.privateRef;
          if (
            !ref ||
            v.position > p ||
            data.has(ref.event) ||
            !(await allow(ref.handle, ref.event))
          )
            continue;
          data.set(ref.event, frozen(await hydrateRestricted(ref.handle, blobs)));
        }
      for (const entry of records.values())
        for (const v of entry.versions) {
          const ref = v.privateRef;
          if (ref && data.has(ref.event) && !(await allow(ref.handle, ref.event)))
            data.delete(ref.event);
        }
      return { ok: true, view: viewAt(p, data) };
    },
    /** The position of the last context event read, and that event. */
    head: (): { position: Position; event?: EventId } => ({
      position,
      ...(position === 0 ? {} : { event: events[position - 1] as EventId }),
    }),
    /** The position of a point of the log, when the model has read that far. */
    positionOf,
    /** The view at the head: everything read so far. Later events don't change it. */
    view: headView,
    /** The view at a position, or after any event the model has read. */
    at(asOf: AsOf): ViewResult {
      const p = positionOf(asOf);
      if (p === undefined) return { ok: false, error: "unknown_position" };
      return { ok: true, view: p === position ? headView() : viewAt(p) };
    },
  };
}

export type ContextModel = ReturnType<typeof contextModel>;

function pick({ position, event, at: when, by }: Written): Written {
  return { position, event, at: when, by };
}
