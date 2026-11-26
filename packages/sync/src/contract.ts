/**
 * The peer sync protocol (ADR-0013) and the transport the worker protocol rides on (ADR-0014).
 * Owned by the lead (docs/phase-2/plan.md, P2-00). Don't change it in a task branch; ask in your
 * report.
 *
 * | Piece                                   | Implemented by                                 |
 * | --------------------------------------- | ---------------------------------------------- |
 * | `SourceLog`, `ReplicaLog`               | P2-01, over @agentrail/core's engine           |
 * | `Replicator`, `ReplicaBlobs`            | P2-01                                          |
 * | `PeerTransport`, `PeerListener` (unix, tailnet) | P2-01 (https with device keys: Wave 2) |
 * | `PeerAuthenticator`                     | P2-01 (tailnet: WhoIs; unix: same OS user)     |
 * | the log and blob routes                 | P2-01                                          |
 * | the worker routes (`WorkerService`)     | P2-02, as a `SyncRoutes` group                 |
 * | `BlobAuthority`                         | P2-02 (leases) and P2-03 (roles), composed     |
 *
 * The rules:
 *
 * - **One writer per log.** The coordinator's log is the team's. Replicas never write it; workers
 *   never write events at all (they call `WorkerService`). A promoted replica writes under its own
 *   node id, never the old coordinator's.
 * - **Pull, not push.** A replica long-polls the coordinator for pages after its cursor, so no
 *   machine needs an inbound port and every replica owns its own progress.
 * - **Idempotent by event id.** Re-ingesting an identical event is a no-op; the same id with
 *   different content is a fork, and syncing stops until a person looks.
 * - **Identity from the transport.** A peer is who the transport proved it is (WhoIs on the
 *   tailnet, the socket's owner on a Unix socket), never what a header says. The node id a peer
 *   declares must match that proof.
 * - **Wire format.** HTTP/1.1. JSON bodies (UTF-8) for every route except blob bytes. Event
 *   envelopes travel exactly as the coordinator stored them. Errors are `SyncErrorBody` with a
 *   4xx or 5xx status.
 */
import type { EventEnvelope, NodeId, Principal, Sha256 } from "@agentrail/contracts";
import type { Fence } from "@agentrail/core";
import type { BlobStore, Result } from "@agentrail/workflow";

/** The protocol version every hello names. A peer that speaks another one is refused. */
export const SYNC_PROTOCOL = 1;

/** Every sync route is under this prefix, on a listener separate from the browser API. */
export const SYNC_PREFIX = "/sync/v1";

export const SYNC_ROUTES = {
  /** POST `SyncHello` → `SyncWelcome`. Every node answers it, replicas too. */
  hello: `${SYNC_PREFIX}/hello`,
  /** GET `?after=<cursor>&limit=<n>&waitMs=<ms>` → `LogPage`. Coordinator only. */
  log: `${SYNC_PREFIX}/log`,
  /** POST `BackfillRequest` → `LogPage`. Coordinator only. */
  backfill: `${SYNC_PREFIX}/backfill`,
  /**
   * GET: the blob's bytes, `x-factory-media-type` naming its media type. PUT (workers): upload
   * under the lease in `LEASE_HEADER`; 201 stored, 200 already held, 400 when the bytes don't hash
   * to `:hash`.
   */
  blob: `${SYNC_PREFIX}/blobs/:hash`,
  /** POST `/sync/v1/worker/<method>`: the worker protocol (ADR-0014), one route per method. */
  worker: `${SYNC_PREFIX}/worker/`,
} as const;

/** Request header: the node id the caller declares. Checked against the transport's proof. */
export const NODE_HEADER = "x-factory-node";
/** Request header on blob uploads and lease-scoped reads: the lease's `Fence`, as JSON. */
export const LEASE_HEADER = "x-factory-lease";
/** Header on blob bytes: the media type the blob was stored with. */
export const MEDIA_TYPE_HEADER = "x-factory-media-type";

/** The tailnet app capability that carries node roles (ADR-0005 finding 2; ADR-0013). */
export const FACTORY_CAPABILITY = "agentrail.dev/cap/factory";

/** Limits every implementation enforces on both ends. */
export const SYNC_LIMITS = {
  /** Most events in one page. */
  pageEvents: 500,
  /** Most bytes in one page's JSON body. A page stops early rather than exceed it. */
  pageBytes: 4 * 1024 * 1024,
  /** Longest a long-poll is held (`waitMs` is capped to this). */
  waitMs: 30_000,
  /** Largest blob uploaded or served. */
  blobBytes: 256 * 1024 * 1024,
  /** Largest JSON body of any other request (a worker report included). */
  requestBytes: 4 * 1024 * 1024,
  /** Default largest clock difference accepted from a peer (core's `maxPeerSkewMs`). */
  skewMs: 300_000,
} as const;

// ─── Identity ─────────────────────────────────────────────────────────────────────────────────

/** How a peer reached this node. `https` (device-key signed requests) arrives in Wave 2. */
export type TransportKind = "unix" | "tailnet" | "https";

/**
 * What a peer may do. A node can hold several.
 * - `worker`: claim leases in its pools, report, read the blobs its leases need, upload outputs.
 * - `replica`: read the log and the blobs its owner's roles allow.
 * - `standby`: a replica that may be promoted. It reads restricted blobs too, so it has the whole
 *   history if it takes over.
 */
export type NodeRole = "worker" | "replica" | "standby";

/**
 * One grant in a tailnet node's capability map under `FACTORY_CAPABILITY`, as the tailnet policy
 * writes it: `{"agentrail.dev/cap/factory": [{"role": "worker", "pools": ["laptop"]}]}`. A tagged
 * node with no grant may do nothing. A person's own node needs no grant to be a `replica`: its
 * owner's directory roles decide (viewer or more).
 */
export type NodeGrant = { role: NodeRole; pools?: string[] };

/** Who a request came from, as the transport proved it. */
export type PeerIdentity = {
  transport: TransportKind;
  /**
   * The peer's node id. On the tailnet it is the node's tailnet host name; on a Unix socket, the
   * declared `NODE_HEADER` (only the socket's owner can connect).
   */
  node: NodeId;
  /**
   * A stable key for the transport identity, for logs and for refusing a second machine that
   * claims the same node id: the tailnet's stable node id, a device key's fingerprint, or
   * `unix:<uid>`.
   */
  key: string;
  roles: NodeRole[];
  /** The pools a worker may serve. Absent: any pool. */
  pools?: string[];
  /** A person's own machine: the directory user its owner resolved to. Tagged nodes have none. */
  owner?: Principal;
};

/** What a transport knows about a caller before authentication. */
export type TransportCaller =
  | { transport: "unix"; declaredNode: string; uid?: number }
  /** `remoteAddr` is factory-net's `Factory-Net-Remote-Addr`, which it always overwrites. */
  | { transport: "tailnet"; declaredNode: string; remoteAddr: string };

export interface PeerAuthenticator {
  /**
   * Who sent a request. Refuses (`unauthenticated`) a caller the transport can't vouch for, and
   * (`forbidden`) one whose declared node id doesn't match the proof or that holds no role.
   */
  authenticate(caller: TransportCaller): Promise<Result<PeerIdentity, SyncError>>;
}

// ─── Errors ───────────────────────────────────────────────────────────────────────────────────

export type SyncErrorCode =
  /** 401: the transport couldn't prove who is calling. */
  | "unauthenticated"
  /** 403: the caller lacks the role, or the blob isn't theirs to read. */
  | "forbidden"
  /** 404: no such blob, or the log doesn't reference it. */
  | "not_found"
  /** 409: the cursor is from another coordinator or store; backfill with a version vector. */
  | "cursor_unknown"
  /** 409: this node follows a newer coordinator epoch than the caller offers. */
  | "stale_epoch"
  /** 409: the caller asked a replica for something only the coordinator serves. */
  | "not_coordinator"
  /** 409: the two clocks differ by more than the allowed skew. Fix the clock (NTP). */
  | "clock_skew"
  /** 409: an event id arrived with different content. Syncing stops until a person looks. */
  | "fork"
  /** 400: malformed request or event. */
  | "invalid"
  /** 413: over a `SYNC_LIMITS` bound. */
  | "too_large"
  /** 400: the peer speaks another protocol version. */
  | "protocol"
  /** 503: try again after `retryAfterMs`. */
  | "unavailable";

export type SyncError = {
  code: SyncErrorCode;
  message: string;
  retryAfterMs?: number;
  /** For `not_coordinator` and `stale_epoch`: whom to follow instead. */
  coordinator?: NodeId;
  epoch?: number;
};

export type SyncErrorBody = { ok: false; error: SyncError };

// ─── Handshake ────────────────────────────────────────────────────────────────────────────────

export type SyncHello = {
  protocol: typeof SYNC_PROTOCOL;
  /** The caller's `factory` version, for the node list. */
  version: string;
  /** The roles it wants. The answer says which it got. */
  roles: NodeRole[];
  /** The highest coordinator epoch the caller has seen (persisted on its side). */
  epochSeen: number;
  /** The caller's wall clock (ms since the epoch), to detect skew before any event moves. */
  clock: number;
  /**
   * What the caller's log holds, per origin node. A coordinator that finds a peer holding more of
   * its own node's events than it does was restored from an old copy: it stops writing and says
   * so, rather than reuse `seq`s its peers already hold (ADR-0013).
   */
  heads?: VersionVector;
};

export type SyncWelcome = {
  protocol: typeof SYNC_PROTOCOL;
  /** This node's id. */
  node: NodeId;
  /** What this node is. A replica names the coordinator it follows. */
  role: "coordinator" | "replica";
  coordinator: NodeId;
  /** The coordinator epoch this node is at. */
  epoch: number;
  /** The roles granted to the caller, a subset of what it asked for. */
  granted: NodeRole[];
  /** This node's wall clock when it answered. */
  serverTime: number;
  maxSkewMs: number;
};

// ─── The log ──────────────────────────────────────────────────────────────────────────────────

/**
 * An opaque position in one coordinator's log. Only the coordinator that minted it understands it
 * (it names that coordinator, its epoch and its store position); anyone else answers
 * `cursor_unknown`.
 */
export type LogCursor = string;

/** The highest `seq` held for each origin node. Empty: nothing held. */
export type VersionVector = Record<NodeId, number>;

export type LogPage = {
  /** In the coordinator's log order, which keeps each origin node's events in `seq` order. */
  events: EventEnvelope[];
  /** Where the next page starts. Store it once every event in this page is ingested. */
  cursor: LogCursor;
  /** More events are ready now: ask again without waiting. */
  more: boolean;
  coordinator: NodeId;
  epoch: number;
};

export type BackfillRequest = {
  /** What the replica holds. The answer is every event not covered by it, in log order. */
  have: VersionVector;
  /** Continue an earlier backfill from its last page's cursor. */
  after?: LogCursor;
  limit?: number;
};

/** The coordinator's log, as the sync routes serve it. P2-01 implements it over core. */
export interface SourceLog {
  readonly node: NodeId;
  epoch(): Promise<number>;
  /** Events after `after` (from the start when absent), at most `limit`. */
  page(after: LogCursor | undefined, limit: number): Promise<Result<LogPage, SyncError>>;
  /** Events `have` doesn't cover, in log order, at most `limit`, after `after`. */
  backfill(
    have: VersionVector,
    after: LogCursor | undefined,
    limit: number,
  ): Promise<Result<LogPage, SyncError>>;
  /** Resolves once the log holds an event after `after`, or when `signal` aborts. */
  appended(after: LogCursor | undefined, signal: AbortSignal): Promise<void>;
}

/** What core's `ingest` answers, with Phase 2's `clock-skew` split out of `invalid-event`. */
export type IngestResult =
  | { ok: true; inserted: boolean }
  | {
      ok: false;
      error: "invalid-event" | "sequence-gap" | "clock-regression" | "clock-skew" | "id-conflict";
    };

/**
 * A replica's local log, as the replicator writes it. P2-01 implements it over core's engine:
 * `ingest` in relayed mode (the sender is the coordinator, which vouches for every origin node)
 * and no intents run, so a replica never performs effects or fires timers.
 */
export interface ReplicaLog {
  heads(): Promise<VersionVector>;
  ingest(event: unknown, sender: NodeId): Promise<IngestResult>;
  /** The coordinator this log follows and its epoch, as persisted. Absent: none yet. */
  following(): Promise<{ coordinator: NodeId; epoch: number } | undefined>;
  /** Follows a coordinator. Refuses (`stale_epoch`) an epoch lower than the one followed now. */
  follow(coordinator: NodeId, epoch: number): Promise<Result<void, SyncError>>;
}

export type ReplicaStatus = {
  state: "connecting" | "backfilling" | "tailing" | "stopped" | "failed";
  coordinator?: NodeId;
  epoch?: number;
  /** When the last page arrived (ms since the epoch). */
  syncedAt?: number;
  /** Events the coordinator holds that this replica doesn't yet, when known. */
  lagEvents?: number;
  /** Why it is `failed` or retrying. `fork` and `clock_skew` stop it until a person acts. */
  error?: SyncError;
};

/**
 * Keeps a replica's log in step with the coordinator: hello to each candidate address, follow the
 * reachable coordinator with the highest epoch, tail its log from the stored cursor, and backfill
 * by version vector when the cursor is refused.
 */
export interface Replicator {
  /** Runs until `signal` aborts. Retries with backoff; never throws for network trouble. */
  run(signal: AbortSignal): Promise<void>;
  status(): ReplicaStatus;
}

// ─── Blobs ────────────────────────────────────────────────────────────────────────────────────

/**
 * Who may read and write which blob. The coordinator composes it from the log (a blob is served
 * only when an event references it), roles (restricted artifacts) and leases (a worker reads what
 * its attempt's request names and writes under its own live lease).
 */
export interface BlobAuthority {
  mayRead(peer: PeerIdentity, hash: Sha256, lease?: Fence): Promise<boolean>;
  mayWrite(peer: PeerIdentity, lease: Fence): Promise<boolean>;
}

/**
 * A replica's blob store: local first, then the coordinator on a miss, checked against the hash
 * and cached. Manifests travel in the log; bytes move the first time someone opens them (§2.5).
 */
export interface ReplicaBlobs extends BlobStore {
  /** Fetches each listed blob not yet cached, so a pinned run stays readable offline. */
  pin(
    hashes: readonly Sha256[],
    signal?: AbortSignal,
  ): Promise<{ fetched: number; missing: Sha256[] }>;
}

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
  signal?: AbortSignal;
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
   * (ADR-0005). `timeout`: no answer in time. `protocol`: an answer that isn't HTTP we expect.
   */
  code: "unreachable" | "timeout" | "protocol";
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
 * A group of routes the sync server mounts under `prefix`, after authentication. P2-01 serves
 * hello, log, backfill and blobs; P2-02 adds the worker routes. A group answers only paths under
 * its prefix.
 */
export interface SyncRoutes {
  readonly prefix: string;
  handle(peer: PeerIdentity, request: InboundPeerRequest): Promise<PeerResponse>;
}
