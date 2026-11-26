/**
 * The peer sync protocol (ADR-0013), the coordinator handoff (ADR-0018) and the transport the
 * worker protocol rides on (ADR-0014). Owned by the lead (docs/phase-2/plan.md, P2-00, revised
 * in P2-00b after the P2-R0 review). Don't change it in a task branch; ask in your report.
 *
 * | Piece                                         | Implemented by                           |
 * | --------------------------------------------- | ---------------------------------------- |
 * | `LogCommit` (the store's commit journal)      | P2-01a, in @agentrail/core and store     |
 * | `SourceLog`, `ReplicaLog` over core           | P2-01b                                   |
 * | `Replicator`, `ReplicaBlobs`, the handoff     | P2-01b                                   |
 * | `PeerTransport`, `PeerListener` (unix, tailnet) | P2-01b (https with device keys: Wave 2) |
 * | `PeerAuthenticator`                           | P2-01b (tailnet: WhoIs; unix: same user) |
 * | hello, log, handoff and blob routes           | P2-01b                                   |
 * | `WORKER_ROUTES` (`WorkerService`, lease blobs) | P2-02, as a `SyncRoutes` group          |
 * | `DATA_PLANE` (the relay's path mapping)       | P2-06, in go/factory-net                 |
 *
 * The rules:
 *
 * - **One writer per log.** The coordinator's log is the team's. Replicas never write it;
 *   workers never write events at all (they call `WorkerService`). Each epoch writes under its
 *   own writer id (`CoordinatorAuthority.writer`).
 * - **The unit is a commit.** One store transaction is one `LogCommit`: its events, the command
 *   receipts it wrote, its queue changes, and any authority change. Pages carry whole commits and
 *   a replica ingests each in one transaction, so a standby never holds half a decision.
 * - **Chained per writer.** Each commit carries a hash over its writer's previous commit, so two
 *   logs that hold the same commit with the same chain hold the same history before it.
 * - **Pull, not push.** A replica long-polls for commits after the last one it holds.
 * - **Trust is configured.** A node follows only the coordinators in its candidate list, and a
 *   new coordinator only through a handoff commit or an operator's command. A peer's claims
 *   (`epochSeen`, `last`) are diagnostics: they never stop a coordinator, except the standby's
 *   at startup (ADR-0018).
 * - **Identity from the transport.** A peer is who the transport proved it is (WhoIs on the
 *   tailnet, bound to the node's stable key; the socket's owner on a Unix socket), never what a
 *   header says.
 * - **Wire format.** HTTP/1.1. JSON bodies (UTF-8) for every route except blob bytes. Event
 *   envelopes travel exactly as stored. Errors are `SyncErrorBody` with a 4xx or 5xx status.
 *   Success bodies are `{ "ok": true, "value": … }`, with a JSON value, never `undefined`.
 */
import type {
  Actor,
  EventEnvelope,
  EventId,
  NodeId,
  Principal,
  Sha256,
} from "@agentrail/contracts";
import type { Fence } from "@agentrail/core";
import type {
  AuthorityState,
  BlobReferences,
  BlobStore,
  CoordinatorAuthority,
  LeaseId,
  Result,
} from "@agentrail/workflow";

/** The protocol version every hello names. A peer that speaks another one is refused. */
export const SYNC_PROTOCOL = 1;

/** Every sync route is under this prefix, on a listener separate from the browser API. */
export const SYNC_PREFIX = "/sync/v1";

export const SYNC_ROUTES = {
  /** POST `SyncHello` → `SyncWelcome`. Every node answers it, replicas and retired nodes too. */
  hello: `${SYNC_PREFIX}/hello`,
  /**
   * GET `?after=<writer>:<seq>&chain=<sha256>&limit=<n>&waitMs=<ms>` → `LogPage`: the commits
   * after that one. No `after`: from the start. Coordinator only (`not_coordinator` elsewhere).
   */
  log: `${SYNC_PREFIX}/log`,
  /**
   * POST `HandoffRequest` → `HandoffResult`. From the standby to the coordinator only: drain,
   * commit the retirement, answer the final commit. Idempotent for the same successor.
   */
  handoff: `${SYNC_PREFIX}/handoff`,
  /**
   * GET: the blob's bytes, `x-factory-media-type` naming its media type. Replicas and the standby,
   * for blobs the log references and no tombstone removed. Workers use `WORKER_ROUTES.blob`.
   */
  blob: `${SYNC_PREFIX}/blobs/:hash`,
  /** The worker protocol's prefix (`WORKER_ROUTES`). */
  worker: `${SYNC_PREFIX}/worker/`,
} as const;

/**
 * The worker protocol (ADR-0014), one POST route per `WorkerService` method, plus lease blobs.
 * Bodies are the method's arguments after `worker` (`{ hello }`, `{ claim }`, `{ fence }`,
 * `{ fence, report }`, `{ fence, reason }`); answers are its `Result`.
 */
export const WORKER_ROUTES = {
  hello: `${SYNC_PREFIX}/worker/hello`,
  claim: `${SYNC_PREFIX}/worker/claim`,
  renew: `${SYNC_PREFIX}/worker/renew`,
  report: `${SYNC_PREFIX}/worker/report`,
  release: `${SYNC_PREFIX}/worker/release`,
  /**
   * Under the lease in `LEASE_HEADER`, which must be current. GET: a blob the lease's request
   * names (inputs, the resume archive). PUT: an output, at most `SYNC_LIMITS.blobBytes`; 201
   * stored, 200 already held, 400 when the bytes don't hash to `:hash`. Every successful PUT,
   * including 200, records an `UploadReceipt` for the lease, which `report` checks.
   */
  blob: `${SYNC_PREFIX}/worker/blobs/:hash`,
} as const;

/**
 * The coordinator's data plane (ADR-0014): sandbox git and model traffic that a worker host's
 * relay (`factory-net relay`, P2-06) forwards over the tailnet. It is its own listener and tailnet
 * port, never the browser API or the sync listener, and it answers only worker nodes. The paths
 * are exact; anything else is 404 at the relay and again at the coordinator:
 *
 * | Relay path (worker host)                              | Coordinator target                     |
 * | ----------------------------------------------------- | -------------------------------------- |
 * | `/model/anthropic/<rest>`, `/model/openai/<rest>`     | the model proxy's `/anthropic/<rest>`, `/openai/<rest>` |
 * | `/git/<session>/<secret>/info/refs?service=git-upload-pack` or `git-receive-pack` | the git proxy's data listener, `/<session>/<secret>/info/refs?…` |
 * | `/git/<session>/<secret>/git-upload-pack`, `/git/<session>/<secret>/git-receive-pack` | the git proxy's data listener, `/<session>/<secret>/<service>` |
 *
 * The git proxy's session API (`/git/sessions…` on factory-net's Unix socket) is never reachable
 * through it: `/git/sessions` has too few segments to be a data path.
 */
export const DATA_PLANE = {
  model: "/model/",
  git: "/git/",
  modelProviders: ["anthropic", "openai"],
  gitServices: ["info/refs", "git-upload-pack", "git-receive-pack"],
} as const;

/** Request header: the node id the caller declares. Checked against the transport's proof. */
export const NODE_HEADER = "x-factory-node";
/** Request header on lease blob reads and uploads: the lease's `Fence`, as JSON. */
export const LEASE_HEADER = "x-factory-lease";
/** Header on blob bytes: the media type the blob was stored with. */
export const MEDIA_TYPE_HEADER = "x-factory-media-type";

/** The tailnet app capability that carries node roles (ADR-0005 finding 2; ADR-0013). */
export const FACTORY_CAPABILITY = "agentrail.dev/cap/factory";

/** Limits every implementation enforces on both ends. */
export const SYNC_LIMITS = {
  /** Most commits in one page. */
  pageCommits: 500,
  /**
   * Most bytes in one page's JSON body. A page stops before the commit that would cross it,
   * except that a page always carries its first commit, whatever its size.
   */
  pageBytes: 4 * 1024 * 1024,
  /** Largest commit core writes. A transaction over it is refused (`too-large`), not committed. */
  commitBytes: 4 * 1024 * 1024,
  /**
   * Largest commit served or ingested: Phase 1 history imported as one commit per event, with no
   * bound when it was written. A store holding a bigger one refuses to start syncing, and says
   * which event.
   */
  legacyCommitBytes: 64 * 1024 * 1024,
  /** Longest a long-poll is held (`waitMs` is capped to this). */
  waitMs: 30_000,
  /** Largest blob uploaded or served. */
  blobBytes: 256 * 1024 * 1024,
  /** Largest JSON body of any other request (a worker report included). */
  requestBytes: 4 * 1024 * 1024,
  /** Default largest clock difference accepted from a peer (core's `maxPeerSkewMs`). */
  skewMs: 300_000,
  /** Most nodes holding the `standby` role at once. */
  standbys: 1,
  /** Longest a handoff waits for effect deliveries already in flight before it retires anyway. */
  handoffDrainMs: 60_000,
} as const;

// ─── Identity ─────────────────────────────────────────────────────────────────────────────────

/** How a peer reached this node. `https` (device-key signed requests) arrives in Wave 2. */
export type TransportKind = "unix" | "tailnet" | "https";

/**
 * What a peer may do. A node can hold several.
 * - `worker`: claim leases in its pools, report, read and write its leases' blobs.
 * - `replica`: read the whole log and every referenced blob. Only trusted nodes: a tagged node
 *   with this grant, or a person's node whose owner may `read_restricted` (maintainers, admins).
 *   Anyone else reads through the coordinator's HTTP API (ADR-0013).
 * - `standby`: a replica that fetches every referenced blob as it ingests, may ask for a handoff,
 *   and may be promoted. At most `SYNC_LIMITS.standbys` at a time; always an explicit grant.
 */
export type NodeRole = "worker" | "replica" | "standby";

/**
 * One grant in a tailnet node's capability map under `FACTORY_CAPABILITY`, as the tailnet policy
 * writes it: `{"agentrail.dev/cap/factory": [{"role": "worker", "pools": ["laptop"], "tags":
 * ["macos"]}]}`. A tagged node with no grant may do nothing.
 */
export type NodeGrant = {
  role: NodeRole;
  /** The pools a worker may serve. Absent: none. */
  pools?: string[];
  /** The tags pools match against (`pool.worker_tags`). Only grants carry tags. */
  tags?: string[];
};

/** Who a request came from, as the transport proved it. */
export type PeerIdentity = {
  transport: TransportKind;
  /**
   * The peer's node id. On the tailnet it is the node's tailnet host name; on a Unix socket, the
   * declared `NODE_HEADER` (only the socket's owner can connect).
   */
  node: NodeId;
  /**
   * The stable key the transport proved: the tailnet's stable node id, a device key's
   * fingerprint, or `unix:<uid>`. The coordinator binds a node id to the first key it sees and
   * refuses (`forbidden`) another key under that id until an admin forgets the node.
   */
  key: string;
  roles: NodeRole[];
  /** Workers: the pools and tags from their grant. */
  pools?: string[];
  tags?: string[];
  /** A person's own machine: the directory user its owner resolved to. Tagged nodes have none. */
  owner?: Principal;
};

/** What a transport knows about a caller before authentication. */
export type TransportCaller =
  | { transport: "unix"; declaredNode: string; uid?: number }
  /**
   * `remoteAddr` is factory-net's `Factory-Net-Remote-Addr`. The sync listener behind factory-net
   * is a 0600 Unix socket only factory-net connects to, so the header can't come from anyone else
   * (ADR-0015, "isolated backends").
   */
  | { transport: "tailnet"; declaredNode: string; remoteAddr: string };

export interface PeerAuthenticator {
  /**
   * Who sent a request. Refuses (`unauthenticated`) a caller the transport can't vouch for, and
   * (`forbidden`) one whose declared node id doesn't match the proof, whose key differs from the
   * one bound to that id, or that holds no role.
   */
  authenticate(caller: TransportCaller): Promise<Result<PeerIdentity, SyncError>>;
}

// ─── Errors ───────────────────────────────────────────────────────────────────────────────────

export type SyncErrorCode =
  /** 401: the transport couldn't prove who is calling. */
  | "unauthenticated"
  /** 403: the caller lacks the role, its key doesn't match its node id, or the blob isn't served. */
  | "forbidden"
  /** 404: no such blob, or the log doesn't reference it. */
  | "not_found"
  /** 409: the caller asked a replica or a retired node for what only the coordinator serves. */
  | "not_coordinator"
  /** 409: this node and the caller hold different coordinators at the same epoch. Stop. */
  | "epoch_conflict"
  /** 409: the caller offers a lower epoch than the one this node follows. */
  | "stale_epoch"
  /**
   * 409: the caller's `after` commit is one this log doesn't hold, from a writer whose tenure
   * ended earlier in this log (`adopted` names the last commit of it kept). The caller's tail was
   * never adopted: it exports it as orphans, rebuilds from the start, and keeps its blob cache.
   */
  | "orphaned"
  /** 409: the caller's commit has a different chain here, or this log never had its writer. Stop. */
  | "fork"
  /**
   * 409: the caller claims commits of this coordinator's own writer beyond its head: a restored
   * store, or a forgery. Refused and logged. Only the standby's claim, at startup, stops the
   * coordinator (ADR-0018).
   */
  | "ahead"
  /** 409: a commit's events are more than the allowed skew in this node's future. Retry later. */
  | "clock_skew"
  /** 400: malformed request, commit or event. */
  | "invalid"
  /** 413: over a `SYNC_LIMITS` bound. */
  | "too_large"
  /** 400: the peer speaks another protocol version. */
  | "protocol"
  /** 503: try again after `retryAfterMs` (handing off, draining, starting). */
  | "unavailable";

export type SyncError = {
  code: SyncErrorCode;
  message: string;
  retryAfterMs?: number;
  /** For `not_coordinator`, `stale_epoch` and `epoch_conflict`: whom this node follows. */
  coordinator?: NodeId;
  epoch?: number;
  /** For `orphaned`: the last commit of the caller's writer that this log kept. */
  adopted?: CommitRef;
};

export type SyncErrorBody = { ok: false; error: SyncError };

// ─── Commits ──────────────────────────────────────────────────────────────────────────────────

/**
 * A commit by its writer and its per-writer sequence number (gapless from 1), with its chain
 * hash. Written `<writer>:<seq>` in a query string, with `chain` beside it.
 */
export type CommitRef = { writer: NodeId; seq: number; chain: Sha256 };

/**
 * A command the commit decided, so a retry gets the same answer on any node that holds the
 * commit: after a lease ends, after a restart, after a promotion (ADR-0018).
 */
export type CommandReceipt = {
  /** The command's idempotency key. */
  key: string;
  /**
   * `sha256:` + hex SHA-256 of the canonical JSON (sorted keys, no whitespace) of the command as
   * decided: `{ actor, body, correlationId?, stream }`. A retry with the same key and another
   * digest is `key-conflict`.
   */
  digest: Sha256;
  /** Who the command was decided for, as authenticated. */
  actor: Actor;
  /** Worker commands: the lease holder whose fence admitted it. */
  worker?: NodeId;
  /** The events it appended, in order. Empty: decided, and nothing needed recording. */
  events: EventId[];
};

/** One outbox or timer row, as core stores it. `body` is core's own JSON text. */
export type QueueRow = { kind: "effect" | "timer"; key: string; due: number; body: string };

/**
 * A change the commit made to the outbox or the timers. A replica applies them to dormant
 * queues it never runs; a promoted standby runs what is left. So every finished row has a
 * settlement, including a row that finished with no event (a revert watch that found nothing).
 */
export type QueueChange =
  | { op: "enqueue"; row: QueueRow }
  | { op: "finish"; kind: "effect" | "timer"; key: string }
  /** A timer whose event was invalid: never fires again. */
  | { op: "fail"; kind: "timer"; key: string };

/** A change of who writes, carried by the commit that made it (ADR-0018). */
export type AuthorityChange =
  /** The first commit of an epoch, with its `coordinator.epoch_bumped` event. */
  | { kind: "start"; authority: CoordinatorAuthority }
  /**
   * The last commit of a coordinator that handed off. `inFlight`: outbox keys whose delivery
   * hadn't ended when the drain gave up; the successor treats them as started.
   */
  | {
      kind: "retire";
      epoch: number;
      successor: { node: NodeId; key: string };
      inFlight: string[];
    }
  /** `factory coordinator resume`: a recovery promotion's dispatch may start. */
  | { kind: "resume"; by: Principal };

/**
 * One store transaction, as the coordinator committed it and as every replica stores it.
 *
 * The chain: `digest = sha256(canonical(commit without "chain"))`, and `chain =
 * sha256(utf8(previous chain + "|" + digest))`, where a writer's first commit takes as previous
 * `sha256(utf8("agentrail-commits/v1|" + writer))`. Every hash is `sha256:<hex>`, and canonical
 * JSON sorts object keys and has no whitespace.
 */
export type LogCommit = {
  writer: NodeId;
  seq: number;
  chain: Sha256;
  /** The writer's HLC when it committed: its last event's, or a fresh tick for one with none. */
  hlc: string;
  /** Every event the transaction appended, all by `writer`, with contiguous `seq`s. May be empty. */
  events: EventEnvelope[];
  receipts?: CommandReceipt[];
  queue?: QueueChange[];
  authority?: AuthorityChange;
  /**
   * Phase 1 history, imported when the store first migrates: one commit per event, without
   * receipts or queue changes, then one commit enqueueing every row still pending.
   */
  legacy?: true;
};

// ─── Handshake and handoff ────────────────────────────────────────────────────────────────────

export type SyncHello = {
  protocol: typeof SYNC_PROTOCOL;
  /** The caller's `factory` version, for the node list. */
  version: string;
  /** The roles it wants. The answer says which it got. */
  roles: NodeRole[];
  /** The highest coordinator epoch the caller has seen. A diagnostic. */
  epochSeen: number;
  /** The caller's wall clock (ms since the epoch), to detect skew before any commit moves. */
  clock: number;
  /** The last commit the caller holds. A diagnostic, except from the standby (ADR-0018). */
  last?: CommitRef;
};

export type SyncWelcome = {
  protocol: typeof SYNC_PROTOCOL;
  /** This node's id. */
  node: NodeId;
  /** What this node is now. */
  state: AuthorityState["state"];
  /** The authority this node holds or follows. Absent: a replica that follows no one yet. */
  authority?: CoordinatorAuthority;
  /** A retiring or retired coordinator: who to follow instead. */
  successor?: NodeId;
  /** The coordinator's last commit when it answered. */
  head?: CommitRef;
  /** The roles granted to the caller, a subset of what it asked for. */
  granted: NodeRole[];
  /** This node's wall clock when it answered. */
  serverTime: number;
  maxSkewMs: number;
};

export type HandoffRequest = {
  /** The epoch the standby saw the coordinator at. A coordinator at another epoch refuses. */
  epoch: number;
  /** The standby asking, which must be the caller. */
  successor: NodeId;
};

export type HandoffResult = {
  /** The retirement commit: the last of the old epoch. The standby promotes once it holds it. */
  final: CommitRef;
  epoch: number;
  /** Outbox keys still in flight when the drain ended (`AuthorityChange.retire.inFlight`). */
  inFlight: string[];
};

// ─── The log ──────────────────────────────────────────────────────────────────────────────────

export type LogPage = {
  /** In the coordinator's log order, which keeps each writer's commits in `seq` order. */
  commits: LogCommit[];
  /** The coordinator's last commit, read in the same transaction as the page. */
  head: CommitRef;
  /**
   * More commits are ready now: ask again without waiting. False exactly when the page's last
   * commit, or the request's `after` for an empty page, is `head`: the replica is tailing.
   */
  more: boolean;
  /** The authority the coordinator held when it read the page. */
  authority: CoordinatorAuthority;
};

/** The coordinator's log, as the sync routes serve it. P2-01b implements it over core. */
export interface SourceLog {
  readonly node: NodeId;
  authority(): Promise<AuthorityState>;
  /**
   * Commits after `after` (from the start when absent), at most `limit`, within the byte rule.
   * Refuses `orphaned`, `fork` or `ahead` as `SyncErrorCode` says.
   */
  page(after: CommitRef | undefined, limit: number): Promise<Result<LogPage, SyncError>>;
  /** Resolves once the log holds a commit after `after`, or when `signal` aborts. */
  appended(after: CommitRef | undefined, signal: AbortSignal): Promise<void>;
  /** Drains and retires in favour of `successor` (`SYNC_ROUTES.handoff`). */
  handoff(peer: PeerIdentity, request: HandoffRequest): Promise<Result<HandoffResult, SyncError>>;
}

/** What core's commit ingest answers. */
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
      /** For `clock-skew`: when the commit would be inside the skew, in this node's clock. */
      retryAt?: number;
    };

/**
 * A replica's local log, as the replicator writes it. P2-01b implements it over core's engine
 * (P2-01a): each commit in one local transaction, its events through the relayed ingest checks,
 * its receipts stored, its queue changes applied to dormant queues, its authority change
 * persisted. No intents run, so a replica never performs effects or fires timers.
 */
export interface ReplicaLog {
  /** The last commit held. Absent: none. */
  last(): Promise<CommitRef | undefined>;
  ingest(commit: unknown, sender: NodeId): Promise<IngestResult>;
  authority(): Promise<AuthorityState>;
  /**
   * Follows `authority`. Refuses `epoch_conflict` for another coordinator at the epoch followed
   * now, and `stale_epoch` for a lower epoch.
   */
  follow(authority: CoordinatorAuthority): Promise<Result<{ epoch: number }, SyncError>>;
  /**
   * For `orphaned`: exports the commits after `adopted` for `factory coordinator orphans`, then
   * empties the log so the replica rebuilds from the start. Blobs are kept.
   */
  quarantine(adopted: CommitRef): Promise<Result<{ exported: number; path: string }, SyncError>>;
}

/** A standby's readiness to take over (ADR-0018). */
export type StandbyReadiness = {
  /** Every commit up to the coordinator's head is ingested. */
  caughtUp: boolean;
  /** Blobs referenced by ingested commits (`BlobReferences`) not yet held and verified. */
  missingBlobs: number;
  /** The first few of them, for the error message. */
  missing?: Sha256[];
  /** `caughtUp` and no blob missing. A handoff promotes only when ready. */
  ready: boolean;
};

export type ReplicaStatus = {
  state: "connecting" | "tailing" | "stopped" | "failed" | "rebuilding";
  coordinator?: NodeId;
  epoch?: number;
  /** When the last page arrived (ms since the epoch). */
  syncedAt?: number;
  /** Commits the coordinator holds that this replica doesn't yet, when known. */
  lagCommits?: number;
  /** Standbys only. */
  readiness?: StandbyReadiness;
  /** Why it is `failed` or retrying. `fork` and `epoch_conflict` stop it until a person acts. */
  error?: SyncError;
};

/**
 * Keeps a replica's log in step with the coordinator. It hellos each candidate address, follows
 * the candidate with the highest epoch whose log extends its own, and tails it from its last
 * commit. It never follows a node outside its candidates, and switches coordinator only on a
 * `retire` commit naming a candidate or on an operator's command.
 */
export interface Replicator {
  /** Runs until `signal` aborts. Retries with backoff; never throws for network trouble. */
  run(signal: AbortSignal): Promise<void>;
  status(): ReplicaStatus;
}

/** What a replicator is built from (P2-01b). The composition root passes the domain's refs. */
export type ReplicatorOptions = {
  log: ReplicaLog;
  transport: PeerTransport;
  /** The coordinators this node may follow, in order of preference. */
  candidates: PeerAddress[];
  roles: NodeRole[];
  /** Standbys: what each event makes the coordinator read, fetched as it is ingested. */
  blobRefs?: BlobReferences;
  blobs?: ReplicaBlobs;
};

// ─── Blobs ────────────────────────────────────────────────────────────────────────────────────

/**
 * A replica's blob store: local first, then the coordinator on a miss, checked against the hash
 * and cached. Browsing replicas fetch on first view; a standby pins every referenced blob.
 */
export interface ReplicaBlobs extends BlobStore {
  /** Fetches each listed blob not yet cached. */
  pin(
    hashes: readonly Sha256[],
    signal?: AbortSignal,
  ): Promise<{ fetched: number; missing: Sha256[] }>;
}

/**
 * The coordinator's record of one successful lease upload (`WORKER_ROUTES.blob` PUT), kept in
 * its store by P2-02. `report` requires one for every blob an outcome names.
 */
export type UploadReceipt = {
  leaseId: LeaseId;
  fence: Fence;
  hash: Sha256;
  sizeBytes: number;
  mediaType: string;
  /** True when the coordinator already held the bytes. Still a receipt. */
  existing: boolean;
  at: number;
};

/** A worker's blob store for one lease: reads and uploads go to the coordinator under `fence`. */
export type LeaseBlobs = (fence: Fence) => BlobStore;

// ─── Transport ────────────────────────────────────────────────────────────────────────────────

export type PeerAddress =
  /** A Unix socket (0600) on this machine: a worker or replica process beside the coordinator. */
  | { transport: "unix"; socketPath: string }
  /** A tailnet peer, reached through this node's factory-net (`NetClient.fetch`). */
  | { transport: "tailnet"; host: string; port?: number };

export type PeerRequest = {
  method: "GET" | "POST" | "PUT";
  /** The path under `SYNC_PREFIX`, with its query string. */
  path: string;
  headers?: Record<string, string>;
  body?: Uint8Array;
  /** Aborts the request, long-polls included (`NetClient.fetch` gains it, P2-01b). */
  signal?: AbortSignal;
  /** Overrides the transport's default timeout; a long-poll sets `waitMs` plus a margin. */
  timeoutMs?: number;
};

export type PeerResponse = {
  status: number;
  /** Lowercased names. */
  headers: Record<string, string>;
  body: Uint8Array;
};

export type TransportError = {
  /**
   * `unreachable`: no route, offline, or (on a tailnet) a policy drop, which looks the same
   * (ADR-0005). `timeout`: no answer in time. `aborted`: the caller's signal. `protocol`: an
   * answer that isn't HTTP we expect.
   */
  code: "unreachable" | "timeout" | "aborted" | "protocol";
  message: string;
};

/** The client side. Adds `NODE_HEADER`; never retries on its own. */
export interface PeerTransport {
  request(peer: PeerAddress, request: PeerRequest): Promise<Result<PeerResponse, TransportError>>;
}

export type InboundPeerRequest = {
  method: string;
  /** Path and query string, as received. */
  path: string;
  headers: Record<string, string>;
  body: Uint8Array;
  signal: AbortSignal;
};

/** The server side: serves sync routes on one transport until `signal` aborts. */
export interface PeerListener {
  listen(
    handle: (caller: TransportCaller, request: InboundPeerRequest) => Promise<PeerResponse>,
    signal: AbortSignal,
  ): Promise<{ address: PeerAddress; closed: Promise<void> }>;
}

/**
 * A group of routes the sync server mounts under `prefix`, after authentication. P2-01b serves
 * hello, log, handoff and replica blobs; P2-02 adds `WORKER_ROUTES`. A group answers only paths
 * under its prefix.
 */
export interface SyncRoutes {
  readonly prefix: string;
  handle(peer: PeerIdentity, request: InboundPeerRequest): Promise<PeerResponse>;
}
