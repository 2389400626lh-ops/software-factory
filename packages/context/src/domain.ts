/**
 * The context domain on the durable core engine (@agentrail/core): what may be written, and the
 * least state a decision needs.
 *
 * Streams:
 * - `context:record:<recordId>`: one record's revisions. A write names the revision it read
 *   (`expect`), and one that read an older revision is refused, so two writers can't silently
 *   overwrite each other (architecture plan §5.8).
 * - `context:paths:<repository>`: the path reservations of one repository. A reservation is a
 *   lease: it ends at its deadline unless the holder's heartbeat moves the deadline, with nobody
 *   having to clean up after a holder that died.
 *
 * The decider sees one stream's row at a time, so a record's relations are not checked against
 * the records they name: a relation may name a record that doesn't exist yet. Readers resolve
 * relations (model.ts) and say when a target is missing.
 *
 * A lease's deadline is checked against the decision's clock, in the decider and in every read.
 * The `context.reservation_expired` event a timer writes afterwards is the record of it, for the
 * Timeline and for whoever waits on the paths; nothing depends on the timer having fired.
 */
import {
  type AccessAction,
  type Actor,
  type ContextRecordContent,
  type ContextRecordKind,
  type ContextReservationHolder,
  type EventEnvelope,
  type FactoryEvent,
  type Sha256,
  validate,
} from "@agentrail/contracts";
import type { Domain, Fact, Json, Views } from "@agentrail/core";
import { type PathOverlap, parsePathGlobs, pathsOverlap } from "./paths.ts";
import {
  canonical,
  contentProblem,
  normalizeContent,
  revisionDigest,
  validId,
  validRepository,
  validRunId,
} from "./records.ts";
import { prepareRestricted, type RestrictedEvent, restrictedEvent } from "./restricted.ts";

export const CONTEXT_PREFIX = "context:";
const RECORD_STREAM = "context:record:";
const PATHS_STREAM = "context:paths:";
export const recordStream = (recordId: string) => `${RECORD_STREAM}${recordId}`;
export const pathsStream = (repository: string) => `${PATHS_STREAM}${repository}`;

export type ContextEvent = Extract<FactoryEvent, { type: `context.${string}` }> | RestrictedEvent;
type ToFact<E> = E extends ContextEvent ? Pick<E, "type" | "typeVersion" | "payload"> : never;
export type ContextFact = ToFact<ContextEvent>;

const RECORD_EVENTS = [
  "context.record_created",
  "context.record_revised",
  "context.record_retired",
];
const PATHS_EVENTS = [
  "context.paths_reserved",
  "context.reservation_renewed",
  "context.reservation_released",
  "context.reservation_expired",
];

/** Whether an event is one of this domain's, by its type and stream. It may still be invalid. */
export function isContextEvent(e: EventEnvelope): e is ContextEvent {
  if (e.typeVersion !== 1) return restrictedEvent(e);
  return e.stream.startsWith(RECORD_STREAM)
    ? RECORD_EVENTS.includes(e.type)
    : e.stream.startsWith(PATHS_STREAM) && PATHS_EVENTS.includes(e.type);
}

export type RecordCommand =
  | {
      kind: "create";
      recordId: string;
      recordKind: ContextRecordKind;
      sensitivity?: "normal" | "restricted";
      content: ContextRecordContent;
    }
  /** `expect`: the digest of the revision the writer read. */
  | { kind: "revise"; recordId: string; expect: Sha256; content: ContextRecordContent }
  | { kind: "retire"; recordId: string; expect: Sha256; reason?: string };

export type PathsCommand =
  | {
      kind: "reserve";
      reservationId: string;
      repository: string;
      paths: string[];
      holder: ContextReservationHolder;
      /** How long each heartbeat keeps the lease. Default `RESERVATION_LIMITS.defaultTtlMs`. */
      ttlMs?: number;
      purpose?: string;
    }
  | {
      kind: "heartbeat";
      reservationId: string;
      repository: string;
      holder: ContextReservationHolder;
    }
  | {
      kind: "release";
      reservationId: string;
      repository: string;
      holder: ContextReservationHolder;
      reason?: string;
    };

/**
 * `authenticatedBy`: how the edge learned who the actor is. This domain never reads it; a
 * `mayWrite` policy does (ADR-0015: the directory's `canActAs` wants the proof).
 */
export type ContextCommand = (RecordCommand | PathsCommand) & { authenticatedBy?: Json };

const isRecordCommand = (c: RecordCommand | PathsCommand): c is RecordCommand =>
  c.kind === "create" || c.kind === "revise" || c.kind === "retire";

/** The stream a command is decided on. */
export const streamOf = (command: RecordCommand | PathsCommand) =>
  isRecordCommand(command) ? recordStream(command.recordId) : pathsStream(command.repository);

export type ContextRefusal =
  /** The policy doesn't let this actor write this. */
  | "not_allowed"
  /** The command was sent to a stream other than its record's or repository's. */
  | "wrong_stream"
  | "invalid_record"
  /** A record or a reservation with this id exists. */
  | "duplicate"
  | "unknown_record"
  /** `expect` is not the record's current revision. `current` is. */
  | "stale_revision"
  | "retired"
  | "invalid_reservation"
  /** The repository holds as many live reservations as it may. */
  | "too_many"
  /** Another holder's live reservation overlaps these paths. `conflicts` lists them. */
  | "conflict"
  | "unknown_reservation"
  /** The reservation's deadline passed before this heartbeat. */
  | "expired"
  | "not_holder";

/** Another holder's reservation, and the globs of it that overlap the ones asked for. */
export type PathConflict = {
  reservationId: string;
  holder: ContextReservationHolder;
  expiresAt: string;
  paths: PathOverlap[];
};

export type Refused = {
  ok: false;
  error: ContextRefusal;
  detail?: string;
  current?: Sha256;
  conflicts?: PathConflict[];
};
export type Decided = { ok: true; facts: ContextFact[] } | Refused;

const refused = (error: ContextRefusal, detail?: string): Refused => ({
  ok: false,
  error,
  ...(detail === undefined ? {} : { detail }),
});
const emit = (fact: ContextFact): Decided => ({ ok: true, facts: [fact] });
const nothing: Decided = { ok: true, facts: [] };
const text = (value: unknown, max: number) =>
  value === undefined || (typeof value === "string" && value.length >= 1 && value.length <= max);

/** What the decider keeps of a record: enough to guard the next write. */
export type RecordHead = {
  sensitivity?: "restricted";
  recordId: string;
  kind: ContextRecordKind;
  revision: number;
  digest: Sha256;
  status: "active" | "retired";
  /** The run the current revision names, for the rule that an agent revises only its own. */
  runId?: string;
};

export function decideRecord(head: RecordHead | null, cmd: RecordCommand): Decided {
  const { recordId } = cmd;
  if (
    "sensitivity" in cmd &&
    (cmd.kind !== "create" || (cmd.sensitivity !== "normal" && cmd.sensitivity !== "restricted"))
  )
    return refused("invalid_record");
  if (cmd.kind === "create") {
    const problem = contentProblem(recordId, cmd.recordKind, cmd.content);
    if (problem) return refused("invalid_record", problem);
    if (head) return refused("duplicate");
    const content = normalizeContent(cmd.content);
    const digest = revisionDigest(recordId, cmd.recordKind, content);
    if (cmd.sensitivity === "restricted")
      return emit({
        type: "context.record_created",
        typeVersion: 2,
        payload: prepareRestricted(recordId, cmd.recordKind, 1, content).handle,
      });
    return emit({
      type: "context.record_created",
      typeVersion: 1,
      payload: { recordId, kind: cmd.recordKind, revision: 1, digest, content },
    });
  }
  if (!head) return refused("unknown_record");
  const { kind } = head;
  if (cmd.kind === "retire") {
    if (head.sensitivity === "restricted" && cmd.reason !== undefined)
      return refused("invalid_record");
    if (!text(cmd.reason, 500)) return refused("invalid_record", "the reason is too long");
    // Retiring twice asks for nothing new, whichever revision the second writer read.
    if (head.status === "retired") return nothing;
    if (cmd.expect !== head.digest) return { ...refused("stale_revision"), current: head.digest };
    if (head.sensitivity === "restricted")
      return emit({
        type: "context.record_retired",
        typeVersion: 2,
        payload: {
          recordId,
          kind,
          revision: head.revision + 1,
          digest: head.digest,
          sensitivity: "restricted",
        },
      });
    return emit({
      type: "context.record_retired",
      typeVersion: 1,
      payload: {
        recordId,
        kind,
        revision: head.revision + 1,
        digest: head.digest,
        ...(cmd.reason === undefined ? {} : { reason: cmd.reason }),
      },
    });
  }
  if (head.status === "retired") return refused("retired");
  if (cmd.expect !== head.digest) return { ...refused("stale_revision"), current: head.digest };
  const problem = contentProblem(recordId, kind, cmd.content);
  if (problem) return refused("invalid_record", problem);
  const content = normalizeContent(cmd.content);
  const digest = revisionDigest(recordId, kind, content);
  if (digest === head.digest) return nothing;
  if (head.sensitivity === "restricted")
    return emit({
      type: "context.record_revised",
      typeVersion: 2,
      payload: {
        ...prepareRestricted(recordId, kind, head.revision + 1, content).handle,
        previousDigest: head.digest,
      },
    });
  return emit({
    type: "context.record_revised",
    typeVersion: 1,
    payload: {
      recordId,
      kind,
      revision: head.revision + 1,
      previousDigest: head.digest,
      digest,
      content,
    },
  });
}

export function foldHead(head: RecordHead | null, event: ContextEvent): RecordHead | null {
  if (
    event.type.startsWith("context.record_") &&
    event.typeVersion === 1 &&
    head?.sensitivity === "restricted"
  )
    throw new Error("record classification conflict");
  if (event.typeVersion === 2) {
    if (
      event.type === "context.record_created"
        ? head !== null
        : !head ||
          head.sensitivity !== "restricted" ||
          head.status === "retired" ||
          head.kind !== event.payload.kind ||
          event.payload.revision !== head.revision + 1 ||
          (event.type === "context.record_revised"
            ? event.payload.previousDigest !== head.digest
            : event.payload.digest !== head.digest)
    )
      throw new Error("invalid restricted transition");
  }
  switch (event.type) {
    case "context.record_created":
    case "context.record_revised": {
      if (event.typeVersion === 2) {
        const { recordId, kind, revision, digest, sensitivity } = event.payload;
        return { recordId, kind, revision, digest, sensitivity, status: "active" };
      }
      const { recordId, kind, revision, digest, content } = event.payload;
      return {
        recordId,
        kind,
        revision,
        digest,
        status: "active",
        ...(content.runId === undefined ? {} : { runId: content.runId }),
      };
    }
    case "context.record_retired":
      return head && { ...head, revision: event.payload.revision, status: "retired" };
    default:
      return head;
  }
}

export const RESERVATION_LIMITS = {
  defaultTtlMs: 300_000,
  minTtlMs: 1_000,
  maxTtlMs: 3_600_000,
  /** Most live reservations in one repository. */
  perRepository: 256,
} as const;
export type ReservationLimits = { [K in keyof typeof RESERVATION_LIMITS]: number };

/** A reservation as the decider keeps it. Times are milliseconds since the epoch. */
export type PathLease = {
  id: string;
  holder: ContextReservationHolder;
  paths: string[];
  ttlMs: number;
  expiresAt: number;
  /**
   * Released before its deadline. The row stays until the deadline passes, so its id can't be
   * taken again while a timer of the same name might still be remembered.
   */
  released?: true;
};
export type PathLeases = { leases: PathLease[] };

/** One text per holder: a run, one fanout branch of a run, or a person. */
export const holderKey = (holder: ContextReservationHolder) =>
  holder.kind === "run"
    ? `run:${holder.runId}${holder.branch === undefined ? "" : `/${holder.branch}`}`
    : `user:${holder.id}`;

const validHolder = (holder: ContextReservationHolder) =>
  typeof holder === "object" &&
  holder !== null &&
  (holder.kind === "run"
    ? validRunId(holder.runId) &&
      (holder.branch === undefined || /^b[1-9][0-9]*$/.test(holder.branch))
    : holder.kind === "user" &&
      typeof holder.id === "string" &&
      holder.id.length >= 1 &&
      holder.id.length <= 128);

const iso = (ms: number) => new Date(ms).toISOString();

/** The live reservations of other holders that overlap `paths`. */
export function conflictsWith(
  leases: readonly PathLease[],
  paths: readonly string[],
  now: number,
  holder?: ContextReservationHolder,
): PathConflict[] {
  const mine = holder && holderKey(holder);
  const out: PathConflict[] = [];
  for (const lease of leases) {
    if (lease.released || lease.expiresAt <= now || holderKey(lease.holder) === mine) continue;
    const overlaps = pathsOverlap(paths, lease.paths);
    if (overlaps.length > 0)
      out.push({
        reservationId: lease.id,
        holder: lease.holder,
        expiresAt: iso(lease.expiresAt),
        paths: overlaps,
      });
  }
  return out;
}

export function decidePaths(
  state: PathLeases,
  cmd: PathsCommand,
  now: number,
  limits: ReservationLimits = RESERVATION_LIMITS,
): Decided {
  const { reservationId, repository, holder } = cmd;
  if (!validId(reservationId)) return refused("invalid_reservation", "the id is not an id");
  if (!validRepository(repository))
    return refused("invalid_reservation", "the repository is not '<owner>/<name>'");
  if (!validHolder(holder)) return refused("invalid_reservation", "the holder is not valid");
  const lease = state.leases.find((l) => l.id === reservationId);
  if (cmd.kind === "reserve") {
    const ttlMs = cmd.ttlMs ?? Math.min(limits.defaultTtlMs, limits.maxTtlMs);
    if (!Number.isSafeInteger(ttlMs) || ttlMs < limits.minTtlMs || ttlMs > limits.maxTtlMs)
      return refused(
        "invalid_reservation",
        `the lease lasts ${limits.minTtlMs} to ${limits.maxTtlMs} ms between heartbeats`,
      );
    const parsed = parsePathGlobs(cmd.paths);
    if (!parsed.ok) return refused("invalid_reservation", parsed.error);
    if (!text(cmd.purpose, 500)) return refused("invalid_reservation", "the purpose is too long");
    if (lease && lease.expiresAt > now) return refused("duplicate");
    const conflicts = conflictsWith(state.leases, cmd.paths, now, holder);
    if (conflicts.length > 0) return { ...refused("conflict"), conflicts };
    const live = state.leases.filter((l) => !l.released && l.expiresAt > now);
    if (live.length >= limits.perRepository) return refused("too_many");
    return emit({
      type: "context.paths_reserved",
      typeVersion: 1,
      payload: {
        reservationId,
        repository,
        paths: [...cmd.paths],
        holder,
        ttlMs,
        expiresAt: iso(now + ttlMs),
        ...(cmd.purpose === undefined ? {} : { purpose: cmd.purpose }),
      },
    });
  }
  const gone = !lease || lease.released === true;
  if (cmd.kind === "release") {
    if (!text(cmd.reason, 500)) return refused("invalid_reservation", "the reason is too long");
    // Releasing what is already free asks for nothing.
    if (gone || lease.expiresAt <= now) return nothing;
    if (holderKey(lease.holder) !== holderKey(holder)) return refused("not_holder");
    return emit({
      type: "context.reservation_released",
      typeVersion: 1,
      payload: {
        reservationId,
        repository,
        expiresAt: iso(lease.expiresAt),
        ...(cmd.reason === undefined ? {} : { reason: cmd.reason }),
      },
    });
  }
  if (gone) return refused("unknown_reservation");
  if (lease.expiresAt <= now) return refused("expired");
  if (holderKey(lease.holder) !== holderKey(holder)) return refused("not_holder");
  // A deadline never moves earlier: a heartbeat that would not move it later changes nothing.
  const next = now + lease.ttlMs;
  if (next <= lease.expiresAt) return nothing;
  return emit({
    type: "context.reservation_renewed",
    typeVersion: 1,
    payload: {
      reservationId,
      repository,
      previousExpiresAt: iso(lease.expiresAt),
      expiresAt: iso(next),
    },
  });
}

/**
 * Folds one reservation event. Every event also drops the rows whose deadline had passed when
 * it was written: the decision that wrote it no longer counted them.
 */
export function foldLeases(state: PathLeases, event: ContextEvent, at: string): PathLeases {
  const when = Date.parse(at);
  const leases = state.leases.filter((l) => l.expiresAt > when);
  switch (event.type) {
    case "context.paths_reserved": {
      const { reservationId: id, holder, paths, ttlMs, expiresAt } = event.payload;
      const kept = leases.filter((l) => l.id !== id);
      return { leases: [...kept, { id, holder, paths, ttlMs, expiresAt: Date.parse(expiresAt) }] };
    }
    case "context.reservation_renewed": {
      const { reservationId: id, expiresAt } = event.payload;
      return {
        leases: leases.map((l) =>
          l.id === id && !l.released ? { ...l, expiresAt: Date.parse(expiresAt) } : l,
        ),
      };
    }
    case "context.reservation_released": {
      const { reservationId: id } = event.payload;
      return { leases: leases.map((l) => (l.id === id ? { ...l, released: true } : l)) };
    }
    case "context.reservation_expired": {
      const { reservationId: id, expiresAt } = event.payload;
      const deadline = Date.parse(expiresAt);
      return { leases: leases.filter((l) => l.id !== id || l.expiresAt !== deadline) };
    }
    default:
      return { leases };
  }
}

export class ContextCommandError extends Error {
  readonly code: ContextRefusal;
  readonly refusal: Refused;
  constructor(refusal: Refused) {
    super(refusal.detail ? `${refusal.error}: ${refusal.detail}` : refusal.error);
    this.code = refusal.error;
    this.refusal = refusal;
  }
}

export type ContextViews = { contextRecord: RecordHead | null; contextPaths: PathLeases };

/** Whether content names a record it replaces. Content that isn't well formed is refused later. */
const replaces = (content: ContextRecordContent | undefined) => {
  const relations: unknown = content?.relations;
  return Array.isArray(relations) && relations.some((r) => r?.type === "supersedes");
};

/** The kinds an agent may write, about its own run. */
const AGENT_KINDS: readonly ContextRecordKind[] = ["note", "run_summary"];

/**
 * Who may write what when no policy is given (solo mode, and tests):
 * - a person or the system: anything, except a reservation held in another person's name;
 * - an agent: notes and run summaries that name its own run, revisions of those, and
 *   reservations held by its own run. It names no record it replaces (`supersedes`);
 * - an effector: nothing.
 */
export function defaultMayWrite(
  command: ContextCommand,
  actor: Actor,
  state: Readonly<ContextViews>,
): boolean {
  if (actor.kind === "effector") return false;
  if (!isRecordCommand(command)) {
    const { holder } = command;
    if (actor.kind === "system") return true;
    if (actor.kind === "user") return holder.kind === "run" || holder.id === actor.id;
    return holder.kind === "run" && holder.runId === actor.runId;
  }
  if (actor.kind !== "agent") return true;
  // An agent may revise only its own run's records, so it can't name one to replace: the
  // decider can't see whose the target is.
  if (command.kind !== "retire" && replaces(command.content)) return false;
  if (command.kind === "create")
    return AGENT_KINDS.includes(command.recordKind) && command.content.runId === actor.runId;
  const head = state.contextRecord;
  // A record that doesn't exist is refused as unknown, not as forbidden.
  if (!head) return true;
  const own = AGENT_KINDS.includes(head.kind) && head.runId === actor.runId;
  return own && (command.kind === "retire" || command.content.runId === actor.runId);
}

/** The `AccessAction` (ADR-0015) writing a record of this kind takes. */
export function kindAccess(kind: ContextRecordKind | undefined): AccessAction {
  if (kind === "note") return "work_items.create";
  return kind === "run_summary" ? "runs.act_any" : "workflows.propose";
}

/**
 * The record-writing actions, weakest first. ADR-0015's roles make this a chain: every role
 * granted `runs.act_any` is granted `work_items.create`, and every role granted
 * `workflows.propose` is granted both.
 */
const AUTHORITY: readonly AccessAction[] = [
  "work_items.create",
  "runs.act_any",
  "workflows.propose",
];

/**
 * Whether a record of kind `from` may replace one of kind `to`. A supersession displaces its target
 * from searches and packs, which is a write to what agents read there, so it takes the authority
 * to write the target: the replacing kind's access is at least the target's. A note can replace a
 * note, never a convention. The read model applies this to every revision, created or revised,
 * so a policy that lets someone write a record can't let them displace what they couldn't write.
 */
export function maySupersede(from: ContextRecordKind, to: ContextRecordKind): boolean {
  return AUTHORITY.indexOf(kindAccess(from)) >= AUTHORITY.indexOf(kindAccess(to));
}

/**
 * The `AccessAction` (ADR-0015) a person needs for a context command, for a `mayWrite` built on
 * the directory. Reading records is `read`. Conventions, decisions, specs and runbooks go into
 * every agent's prompt, so writing one asks what proposing a workflow change asks. A record's
 * `supersedes` relations count only toward targets its kind may replace (`maySupersede`).
 */
export function accessFor(command: ContextCommand, head: RecordHead | null): AccessAction {
  if (!isRecordCommand(command)) return "work_items.create";
  return kindAccess(command.kind === "create" ? command.recordKind : head?.kind);
}

export type ContextDomainOptions = {
  /** Under the writer transaction check the staged blob registration, the caller's
   * current grant, and absence of cross-class references (including forward edges). */
  authorizeRestricted?(
    command: ContextCommand,
    actor: Actor,
    state: Readonly<ContextViews & Views>,
  ): boolean;
  safeRelations?(command: RecordCommand, state: Readonly<ContextViews & Views>): boolean;
  /** Whether the actor may write the command. `state` holds every projection in the engine. */
  mayWrite?(command: ContextCommand, actor: Actor, state: Readonly<ContextViews & Views>): boolean;
  reservations?: Partial<ReservationLimits>;
};

const expiryKey = (repository: string, id: string, expiresAt: string) =>
  `${PATHS_STREAM}${repository}:${id}:${Date.parse(expiresAt)}`;

function expiry(repository: string, reservationId: string, expiresAt: string) {
  const event: Fact = {
    type: "context.reservation_expired",
    typeVersion: 1,
    payload: { reservationId, repository, expiresAt },
  };
  return {
    key: expiryKey(repository, reservationId, expiresAt),
    due: Date.parse(expiresAt),
    event,
  };
}

function valid(e: EventEnvelope): boolean {
  if (e.typeVersion === 2) return restrictedEvent(e) && validate("EventEnvelope", e).ok;
  if (!isContextEvent(e) || !validate("Event", e).ok) return false;
  if (e.typeVersion !== 1) return false;
  switch (e.type) {
    case "context.record_created":
    case "context.record_revised": {
      const { recordId, kind, digest, content } = e.payload;
      return (
        e.stream === recordStream(recordId) &&
        contentProblem(recordId, kind, content) === undefined &&
        // Stored in the normal form, under the digest of exactly that.
        canonical(content) === canonical(normalizeContent(content)) &&
        digest === revisionDigest(recordId, kind, content)
      );
    }
    case "context.record_retired":
      return e.stream === recordStream(e.payload.recordId);
    case "context.paths_reserved":
      return e.stream === pathsStream(e.payload.repository) && parsePathGlobs(e.payload.paths).ok;
    default:
      return e.stream === pathsStream(e.payload.repository);
  }
}

/**
 * The context domain. On its own it takes every stream; composed with others
 * (`composeDomains`), give it the prefix `CONTEXT_PREFIX`.
 */
export function contextDomain(
  options: ContextDomainOptions = {},
): Domain<
  ContextCommand,
  ContextViews & { contextDisclosure: Record<string, "restricted" | "public_target"> }
> {
  const mayWrite = options.mayWrite ?? defaultMayWrite;
  const limits: ReservationLimits = { ...RESERVATION_LIMITS, ...options.reservations };
  return {
    projections: {
      contextDisclosure: {
        version: 1,
        initial: {},
        appliesTo: (e) =>
          isContextEvent(e) &&
          (e.type === "context.record_created" || e.type === "context.record_revised"),
        reduce(index, event) {
          if (
            !isContextEvent(event) ||
            (event.type !== "context.record_created" && event.type !== "context.record_revised")
          )
            return index;
          if (event.typeVersion === 2) return { ...index, [event.payload.recordId]: "restricted" };
          const targets = event.payload.content.relations ?? [];
          if (!targets.length) return index;
          return {
            ...index,
            ...Object.fromEntries(targets.map((r) => [r.target, "public_target" as const])),
          };
        },
      },
      contextRecord: {
        perStream: true,
        appliesTo: (e) => e.stream.startsWith(RECORD_STREAM) && isContextEvent(e),
        initial: null,
        reduce: (head, e) => foldHead(head, e as ContextEvent),
      },
      contextPaths: {
        perStream: true,
        appliesTo: (e) => e.stream.startsWith(PATHS_STREAM) && isContextEvent(e),
        initial: { leases: [] },
        reduce: (state, e) => foldLeases(state, e as ContextEvent, e.occurredAt),
      },
    },
    accepts: valid,
    decide(command, state, now) {
      const { body, actor, stream } = command;
      const kinds = ["create", "revise", "retire", "reserve", "heartbeat", "release"];
      if (typeof body !== "object" || body === null || !kinds.includes(body.kind))
        throw new TypeError("not a context command");
      if (stream !== streamOf(body)) throw new ContextCommandError(refused("wrong_stream"));
      if (!mayWrite(body, actor, state as Readonly<ContextViews & Views>))
        throw new ContextCommandError(refused("not_allowed"));
      if (isRecordCommand(body)) {
        const restricted =
          (body.kind === "create" && body.sensitivity === "restricted") ||
          state.contextRecord?.sensitivity === "restricted";
        const index = state.contextDisclosure;
        if (
          (restricted && body.kind === "create" && index[body.recordId] === "public_target") ||
          (!restricted &&
            body.kind !== "retire" &&
            Array.isArray(body.content?.relations) &&
            body.content.relations.some((r) => index[r?.target] === "restricted"))
        )
          throw new ContextCommandError(refused("conflict"));
        if (restricted && !options.authorizeRestricted?.(body, actor, state))
          throw new ContextCommandError(refused("not_allowed"));
        if (options.safeRelations && !options.safeRelations(body, state))
          throw new ContextCommandError(refused("conflict"));
      }
      const result = isRecordCommand(body)
        ? decideRecord(state.contextRecord, body)
        : decidePaths(state.contextPaths, body, now, limits);
      if (!result.ok) throw new ContextCommandError(result);
      return result.facts as Fact[];
    },
    intents(event) {
      if (!isContextEvent(event)) return {};
      switch (event.type) {
        case "context.paths_reserved": {
          const { repository, reservationId, expiresAt } = event.payload;
          return { timers: [expiry(repository, reservationId, expiresAt)] };
        }
        case "context.reservation_renewed": {
          const { repository, reservationId, previousExpiresAt, expiresAt } = event.payload;
          return {
            timers: [expiry(repository, reservationId, expiresAt)],
            cancelTimers: [expiryKey(repository, reservationId, previousExpiresAt)],
          };
        }
        case "context.reservation_released": {
          const { repository, reservationId, expiresAt } = event.payload;
          return { cancelTimers: [expiryKey(repository, reservationId, expiresAt)] };
        }
        default:
          return {};
      }
    },
    // People and agents write through the coordinator: no worker command, no peer's event.
    workerCommand: () => false,
    acceptsPeer: () => false,
  };
}
