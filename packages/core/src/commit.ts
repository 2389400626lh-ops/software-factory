/**
 * Commits: the unit of the log (ADR-0013), and the one authority record (ADR-0018).
 *
 * The shapes are `@agentrail/sync`'s `LogCommit`, `CommitStub`, `CommitRef`, `CommandReceipt`,
 * `QueueRow`, `QueueChange`, `Baseline`, `AuthorityChange` and `IngestResult`, and
 * `@agentrail/workflow`'s `CoordinatorAuthority`, `AuthorityState` and `EffectAttempt`, field for
 * field. Core can't import either package (both depend on it), so it declares them.
 *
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

/** `SYNC_LIMITS.commitBytes`, measured over a commit's canonical JSON without its chain. */
export const COMMIT_LIMITS = {
  /**
   * Largest commit this engine writes. A transaction over it is refused, not committed. Only a
   * legacy commit can be larger: one Phase 1 event, which had no bound.
   */
  commitBytes: 4 * 1024 * 1024,
} as const;

/** Who writes a team's log. Written once, in the log's `start` commit. */
export type NodeRole = "worker" | "replica" | "standby" | "filtered_replica" | "mcp_client";
export type AuthorityTip = { writer: NodeId; seq: number; chain: Sha256 };
export type Successor = { node: NodeId; key: string };
export type FenceCheck = "old_coordinator_stopped" | "forge_key_rotated" | "model_keys_rotated";
export type OperatorFence = {
  operator: Principal;
  confirmed: FenceCheck[];
  at: string;
  burnedEpochs?: number[];
};
export type CapabilityAuthority = { epoch: number; coordinatorKey: string };
type AuthorityBase = { epoch: number; coordinator: NodeId; writer: NodeId; key: string };
export type CoordinatorAuthority = AuthorityBase &
  (
    | { how: "initial" }
    | { how: "handoff"; adopted: AuthorityTip }
    | { how: "recovery"; adopted: AuthorityTip; fencedBy: OperatorFence }
  );
export type AuthorityState =
  | { state: "coordinator"; authority: CoordinatorAuthority }
  | {
      state: "handing_off" | "retired";
      authority: CoordinatorAuthority;
      successor: Successor;
      following?: never;
    }
  | { state: "recovering"; authority: CoordinatorAuthority; following?: never }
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
export type AuthorityChange =
  | { kind: "start"; authority: CoordinatorAuthority; baseline: Baseline }
  | { kind: "retire"; epoch: number; successor: Successor; inFlight: string[] }
  | { kind: "promote"; authority: Extract<CoordinatorAuthority, { how: "handoff" | "recovery" }> }
  | { kind: "resume"; by: Principal };

/**
 * One store transaction, as the coordinator committed it and as every replica stores it. A log
 * has one chain across its successive writers.
 *
 * `events` are the writer's own, with one exception Phase 1 left: a process that runs a second
 * engine on the store under another node id (`factory up` runs `workflow` and `local`), or that
 * ingested another node's events one by one, has events of other nodes in its log. They ride in
 * the store's commits like any other, each checked against its own node's sequence.
 */
export type AcceptedPush = {
  runId: string;
  ref: string;
  sha: string;
  leaseId: `${string}:${string}:${number}:g${number}e${number}`;
  sessionId: string;
  push: {
    ref: string;
    oldSha: string;
    newSha: string;
    at: number;
    accepted: boolean;
    reason?: string;
  };
};
export type LogCommit = {
  acceptedHead?: AcceptedPush;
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
export function mintWriterId(epoch: number, key: string): NodeId {
  if (!Number.isInteger(epoch) || epoch < 1 || epoch > 999999 || !key)
    throw new RangeError("invalid writer epoch or key");
  return `e${epoch}-${sha256(key).slice(7, 19)}`;
}
export const isReservedWriterId = (id: string) => /^e[1-9][0-9]{0,5}-[0-9a-f]{12}$/.test(id);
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
const tip = object({ writer: nodeIdSchema, seq: count, chain: hash });
const successor = object({ node: nodeIdSchema, key: text });
const principal = object(
  { kind: { enum: ["user", "team", "bot", "system"] }, id: text, displayName: text },
  ["kind", "id"],
);
const fence = object(
  {
    operator: principal,
    at: text,
    confirmed: {
      type: "array",
      uniqueItems: true,
      contains: { const: "old_coordinator_stopped" },
      items: { enum: ["old_coordinator_stopped", "forge_key_rotated", "model_keys_rotated"] },
    },
    burnedEpochs: { type: "array", uniqueItems: true, items: count },
  },
  ["operator", "at", "confirmed"],
);
const base = {
  epoch: count,
  coordinator: nodeIdSchema,
  writer: nodeIdSchema,
  key: { type: "string" },
};
const initialAuthority = object({ ...base, epoch: { const: 1 }, how: { const: "initial" } });
const successorBase = {
  ...base,
  key: text,
  epoch: { type: "integer", minimum: 2, maximum: 999999 },
  adopted: tip,
};
const promotedAuthority = {
  oneOf: [
    object({ ...successorBase, how: { const: "handoff" } }),
    object({ ...successorBase, how: { const: "recovery" }, fencedBy: fence }),
  ],
};
const authority = { oneOf: [initialAuthority, promotedAuthority] };
const commitSchema = object(
  {
    acceptedHead: object({
      runId: text,
      ref: text,
      sha: text,
      leaseId: text,
      sessionId: text,
      push: object(
        {
          ref: text,
          oldSha: text,
          newSha: text,
          at: tally,
          accepted: { const: true },
          reason: text,
        },
        ["ref", "oldSha", "newSha", "at", "accepted"],
      ),
    }),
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
    authority: {
      oneOf: [
        object({
          kind: { const: "start" },
          authority: initialAuthority,
          baseline: object({ events: tally, receipts: tally, rows: tally }),
        }),
        object({ kind: { const: "promote" }, authority: promotedAuthority }),
        object({
          kind: { const: "retire" },
          epoch: count,
          successor,
          inFlight: { type: "array", items: text, uniqueItems: true },
        }),
        object({ kind: { const: "resume" }, by: principal }),
      ],
    },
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
