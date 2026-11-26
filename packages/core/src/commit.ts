/**
 * Commits: the unit of the log (ADR-0013).
 *
 * The shapes are `@agentrail/sync`'s `LogCommit`, `CommitRef`, `CommandReceipt`, `QueueRow`,
 * `QueueChange` and `IngestResult`, and `@agentrail/workflow`'s `CoordinatorAuthority` and
 * `AuthorityState`. Core can't import either package (both depend on it), so it declares them.
 *
 * Phase 3: Phase 2 has one coordinator for a team and replicas that never promote. So nothing
 * here changes who writes: there is no `LogCommit.authority`, and `AuthorityState` has no
 * `recovering`, `handing_off` or `retired`. Handoff, retirement and recovery come with promotion.
 */
import type {
  Actor,
  EventEnvelope,
  EventId,
  NodeId,
  Principal,
  Sha256,
} from "@agentrail/contracts";
import Ajv from "ajv";
import { canonical, sha256 } from "./canonical.ts";
import { actorSchema, eventIdSchema, nodeIdSchema, object } from "./envelope.ts";

/** `SYNC_LIMITS.commitBytes` and `legacyCommitBytes`, measured over a commit's canonical JSON. */
export const COMMIT_LIMITS = {
  /** Largest commit this engine writes. A transaction over it is refused, not committed. */
  commitBytes: 4 * 1024 * 1024,
  /** Largest commit imported from Phase 1 history, or ingested from a coordinator. */
  legacyCommitBytes: 64 * 1024 * 1024,
} as const;

export type FenceCheck = "old_coordinator_stopped" | "forge_key_rotated" | "model_keys_rotated";

/** Who writes a team's log. */
export type CoordinatorAuthority = {
  /** The coordinator epoch: the lease generation. */
  epoch: number;
  /** The coordinator's transport identity. In solo mode, the engine's node id. */
  coordinator: NodeId;
  /**
   * The node id the answering engine's events and commits carry. A writer id is always an event
   * node id, checked by `formatEventId`: nothing is ever appended to one, so it can't outgrow
   * the validator. A coordinator's log may hold other writers too (below).
   */
  writer: NodeId;
  /** The coordinator's stable transport key. */
  key: string;
  /** The last commit of the previous epoch this one builds on. Absent at epoch 1. */
  adopted?: { writer: NodeId; seq: number; chain: Sha256 };
  how: "initial" | "handoff" | "recovery";
  fencedBy?: { operator: Principal; confirmed: FenceCheck[]; at: string };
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
  /**
   * The digest of the request as its caller sent it (`requestDigest`), when the caller gave
   * one; otherwise `commandDigest` of the command. A worker's report is enriched before it is
   * decided, so the command isn't what a retry repeats: the request is.
   */
  digest: Sha256;
  actor: Actor;
  /** Worker commands: the lease holder whose fence admitted it. */
  worker?: NodeId;
  events: EventId[];
};

export type QueueRow = { kind: "effect" | "timer"; key: string; due: number; body: string };

export type QueueChange =
  | { op: "enqueue"; row: QueueRow }
  | { op: "finish"; kind: "effect" | "timer"; key: string }
  | { op: "fail"; kind: "timer"; key: string };

/**
 * One store transaction, as its writer committed it and as every replica stores it.
 *
 * Chains are per writer, and a writer is an engine's node id. One coordinator process may run
 * several engines on its store (Phase 1's `factory up` runs `workflow` and `local`), and Phase 1
 * could ingest another node's events one by one, so a log can hold several writers, each with
 * its own chain. A replica takes them all from the one coordinator it follows.
 */
export type LogCommit = {
  writer: NodeId;
  seq: number;
  chain: Sha256;
  /** The writer's HLC when it committed: its last event's, or a fresh tick for one with none. */
  hlc: string;
  events: EventEnvelope[];
  receipts?: CommandReceipt[];
  queue?: QueueChange[];
  /**
   * Phase 1 history, imported when the store first migrates: one commit per event, then the
   * stored receipts, then one commit with `queue` (every row still pending, possibly none),
   * which completes the baseline.
   */
  legacy?: true;
};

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
        | "id-conflict";
      /** For `clock-skew`: when the commit would be inside the skew, on this node's clock. */
      retryAt?: number;
    };

// ─── The chain ────────────────────────────────────────────────────────────────────────────────

/** What a writer's first commit chains from. */
export const genesis = (writer: NodeId): Sha256 => sha256(`agentrail-commits/v1|${writer}`);

/**
 * Chains a commit to its writer's previous one: `digest = sha256(canonical(commit without
 * "chain"))` and `chain = sha256(previous + "|" + digest)`. `bytes` is the size the limits
 * measure: the UTF-8 length of the canonical text that was hashed.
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

/** The digest a `CommandReceipt` keeps for a command whose caller gave no request. */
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
const kind = { enum: ["effect", "timer"] };
const ref = object({ writer: nodeIdSchema, seq: count, chain: hash });
const principal = object(
  { kind: { enum: ["user", "team", "bot", "system"] }, id: text, displayName: { type: "string" } },
  ["kind", "id"],
);
const authority = object(
  {
    epoch: count,
    coordinator: nodeIdSchema,
    writer: nodeIdSchema,
    key: { type: "string" },
    adopted: ref,
    how: { enum: ["initial", "handoff", "recovery"] },
    fencedBy: object({
      operator: principal,
      confirmed: {
        type: "array",
        items: { enum: ["old_coordinator_stopped", "forge_key_rotated", "model_keys_rotated"] },
      },
      at: text,
    }),
  },
  ["epoch", "coordinator", "writer", "key", "how"],
);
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
          actor: actorSchema,
          worker: nodeIdSchema,
          events: { type: "array", items: eventIdSchema },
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
          object({ op: { const: "finish" }, kind, key: text }),
          object({ op: { const: "fail" }, kind: { const: "timer" }, key: text }),
        ],
      },
    },
    legacy: { const: true },
  },
  ["writer", "seq", "chain", "hlc", "events"],
);

const ajv = new Ajv();
const validateCommit = ajv.compile(commitSchema);
const validateAuthority = ajv.compile(authority);

/** A commit's shape. Its chain, its events and its place in the log are the engine's to check. */
export function validCommit(value: unknown): value is LogCommit {
  return validateCommit(value);
}

export function validAuthority(value: unknown): value is CoordinatorAuthority {
  return validateAuthority(value);
}
