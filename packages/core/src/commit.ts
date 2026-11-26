/**
 * Commits: the unit of the log (ADR-0013), and the one authority record (ADR-0018).
 *
 * The shapes are `@agentrail/sync`'s `LogCommit`, `CommitStub`, `CommitRef`, `CommandReceipt`,
 * `QueueRow`, `QueueChange`, `Baseline`, `AuthorityChange` and `IngestResult`, and
 * `@agentrail/workflow`'s `CoordinatorAuthority`, `AuthorityState` and `EffectAttempt`, field for
 * field. Core can't import either package (both depend on it), so it declares them.
 *
 * Phase 3: Phase 2 has one coordinator for a team and replicas that never promote. Handoff,
 * retirement, recovery and writer ids per epoch come with promotion.
 */
import type { Actor, EventEnvelope, EventId, NodeId, Sha256 } from "@agentrail/contracts";
import Ajv from "ajv";
import { canonical, sha256 } from "./canonical.ts";
import { actorSchema, eventIdSchema, nodeIdSchema, object } from "./envelope.ts";

/** `SYNC_LIMITS.commitBytes`, measured over a commit's canonical JSON without its chain. */
export const COMMIT_LIMITS = {
  /**
   * Largest commit this engine writes. A transaction over it is refused, not committed. Only a
   * legacy commit can be larger: one Phase 1 event, which had no bound.
   */
  commitBytes: 4 * 1024 * 1024,
} as const;

/** Who writes a team's log. Written once, in the log's `start` commit. */
export type CoordinatorAuthority = {
  /** The coordinator epoch: the lease generation. 1 in Phase 2. */
  epoch: number;
  /** The coordinator's transport identity. In solo mode, the writer id. */
  coordinator: NodeId;
  /** The writer id every commit of this log carries: the node id the store was started under. */
  writer: NodeId;
  /** The coordinator's stable transport key. Empty in solo mode. */
  key: string;
  how: "initial";
};

/**
 * This engine's place on its store. A coordinator takes commands, fires timers, grants leases
 * and dispatches effects. A replica does none of them (`not-authority`): it ingests commits.
 */
export type AuthorityState =
  | { state: "coordinator"; authority: CoordinatorAuthority }
  | { state: "replica"; following?: CoordinatorAuthority };

export type CommitRef = { writer: NodeId; seq: number; chain: Sha256 };

export type CommandReceipt = {
  key: string;
  /** `commandDigest` of the command as decided. */
  digest: Sha256;
  /**
   * The digest of the request the command was built from, when its caller gave one (a worker's
   * report, which the coordinator enriches). A retry that gives one is compared with this.
   */
  request?: Sha256;
  actor: Actor;
  /** Worker commands: the lease holder whose fence admitted it. */
  worker?: NodeId;
  events: EventId[];
  /** Carried over from a Phase 1 receipt by the migration. */
  legacy?: true;
};

/** One delivery attempt of an outbox row, recorded before the receiver is called. */
export type EffectAttempt = {
  /** 1 for the row's first delivery. */
  n: number;
  /** The engine instance that took the row: new at every start. */
  incarnation: string;
  /** That instance's wall clock when it took the row. Never compared across processes. */
  at: number;
};

export type QueueRow = { kind: "effect" | "timer"; key: string; due: number; body: string };

export type QueueChange =
  | { op: "enqueue"; row: QueueRow }
  /** A delivery attempt, with when the row may be taken again. */
  | { op: "attempt"; kind: "effect"; key: string; attempt: EffectAttempt; due: number }
  | { op: "finish"; kind: "effect" | "timer"; key: string }
  | { op: "fail"; kind: "timer"; key: string };

/** What the migration of a Phase 1 store carried into the log. Zero for a new store. */
export type Baseline = { events: number; receipts: number; rows: number };

/** The log's first commit that isn't legacy: who writes it, and the baseline before it. */
export type AuthorityChange = {
  kind: "start";
  authority: CoordinatorAuthority;
  baseline: Baseline;
};

/**
 * One store transaction, as the coordinator committed it and as every replica stores it. A log
 * has one writer and one chain.
 *
 * `events` are the writer's own, with one exception Phase 1 left: a process that runs a second
 * engine on the store under another node id (`factory up` runs `workflow` and `local`), or that
 * ingested another node's events one by one, has events of other nodes in its log. They ride in
 * the store's commits like any other, each checked against its own node's sequence.
 */
export type LogCommit = {
  writer: NodeId;
  seq: number;
  chain: Sha256;
  /** Its last event's HLC, or a fresh tick by the writer for a commit with none. */
  hlc: string;
  events: EventEnvelope[];
  receipts?: CommandReceipt[];
  queue?: QueueChange[];
  authority?: AuthorityChange;
  /**
   * Phase 1 history, imported in one store transaction with the `start` commit that follows it:
   * one commit per event, then the receipts and the pending rows in as many commits as the size
   * limit needs.
   */
  legacy?: true;
};

/** A commit too large for a page, standing in its place. `commit(ref)` reads it alone. */
export type CommitStub = { stub: true; ref: CommitRef; sizeBytes: number };

export type IngestResult =
  | { ok: true; inserted: boolean }
  | {
      ok: false;
      error:
        | "invalid-commit"
        | "invalid-event"
        | "sequence-gap"
        | "chain-mismatch"
        | "clock-regression"
        | "clock-skew"
        | "id-conflict"
        /** The commit's writer, its sender or its `start` authority isn't the one followed. */
        | "not-followed"
        /** A `start` commit whose baseline doesn't match the legacy commits before it. */
        | "baseline-mismatch";
      /** For `clock-skew`: when the commit would be inside the skew, on this node's clock. */
      retryAt?: number;
    };

// ─── The chain ────────────────────────────────────────────────────────────────────────────────

/** What a log's first commit chains from. */
export const genesis = (writer: NodeId): Sha256 => sha256(`agentrail-commits/v1|${writer}`);

/**
 * Chains a commit to the one before it: `digest = sha256(canonical(commit without "chain"))`
 * and `chain = sha256(previous + "|" + digest)`. `bytes` is the size the limits measure: the
 * UTF-8 length of the canonical text that was hashed.
 */
export function chained(
  previous: Sha256,
  body: Omit<LogCommit, "chain">,
): { commit: LogCommit; bytes: number } {
  const text = canonical(body);
  return {
    commit: { ...body, chain: sha256(`${previous}|${sha256(text)}`) },
    bytes: Buffer.byteLength(text, "utf8"),
  };
}

/** The digest of a request as its caller sent it: any JSON value. */
export const requestDigest = (request: unknown): Sha256 => sha256(canonical(request));

/** The digest a `CommandReceipt` keeps instead of the command. */
export function commandDigest(command: {
  actor: Actor;
  body: unknown;
  correlationId?: string;
  stream: string;
}): Sha256 {
  const { actor, body, correlationId, stream } = command;
  return requestDigest({ actor, body, correlationId, stream });
}

// ─── Validation at the edge ───────────────────────────────────────────────────────────────────

const text = { type: "string", minLength: 1 };
const hash = { type: "string", pattern: "^sha256:[0-9a-f]{64}$" };
const count = { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const tally = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const kind = { enum: ["effect", "timer"] };
const authority = object({
  epoch: count,
  coordinator: nodeIdSchema,
  writer: nodeIdSchema,
  key: { type: "string" },
  how: { const: "initial" },
});
const commitSchema = object(
  {
    writer: nodeIdSchema,
    seq: count,
    chain: hash,
    hlc: text,
    // Each event is checked on its own (`validEnvelope`), so a bad one is `invalid-event`.
    events: { type: "array", items: { type: "object" } },
    receipts: {
      type: "array",
      items: object(
        {
          key: text,
          digest: hash,
          request: hash,
          actor: actorSchema,
          worker: nodeIdSchema,
          events: { type: "array", items: eventIdSchema },
          legacy: { const: true },
        },
        ["key", "digest", "actor", "events"],
      ),
    },
    queue: {
      type: "array",
      items: {
        oneOf: [
          object({
            op: { const: "enqueue" },
            row: object({
              kind,
              key: text,
              due: { type: "number", minimum: 0 },
              body: { type: "string" },
            }),
          }),
          object({
            op: { const: "attempt" },
            kind: { const: "effect" },
            key: text,
            attempt: object({ n: count, incarnation: text, at: tally }),
            due: { type: "number", minimum: 0 },
          }),
          object({ op: { const: "finish" }, kind, key: text }),
          object({ op: { const: "fail" }, kind: { const: "timer" }, key: text }),
        ],
      },
    },
    authority: object({
      kind: { const: "start" },
      authority,
      baseline: object({ events: tally, receipts: tally, rows: tally }),
    }),
    legacy: { const: true },
  },
  ["writer", "seq", "chain", "hlc", "events"],
);

const ajv = new Ajv();
const validateCommit = ajv.compile(commitSchema);
const validateAuthority = ajv.compile(authority);
const validateDigest = ajv.compile(hash);

/** A commit's shape. Its chain, its events and its place in the log are the engine's to check. */
export function validCommit(value: unknown): value is LogCommit {
  return validateCommit(value);
}

export function validAuthority(value: unknown): value is CoordinatorAuthority {
  return validateAuthority(value);
}

export function validDigest(value: unknown): value is Sha256 {
  return validateDigest(value);
}
