/**
 * The coordinator's side of the worker protocol (ADR-0014, ADR-0018): `WorkerService`, for
 * workers in this process and in others. Only the coordinator writes the log: a worker claims an
 * attempt, renews its lease, reads its own push records and reports, and the dispatcher records
 * what it reported after checking it against the request it kept and the git proxy's push
 * records.
 *
 * - **Every call names a lease the caller holds** (H1): the fence's holder is the worker the
 *   transport proved, and the lease's record matches every field of the fence. Another worker's
 *   lease is never renewed, reported, released or closed on its behalf.
 * - **Only a node that may write the log acts** (R1c): a replica, or a coordinator whose store was
 *   bound to another's identity, answers a claim, a replayed claim or a release `not_coordinator`
 *   before it touches anything. A release or a replayed claim records `lease.released` before any
 *   access goes, and a step the log refuses is passed on to the worker, never answered as done.
 * - **Claims** match a ready agent attempt to the worker's welcomed pools intersected with its
 *   grant as the transport proves it when the attempt is ready for it, and once more before the
 *   assignment is handed out (H8; a quiet worker's long-polled claim makes no other call that
 *   would carry a revocation), its tags, its sandbox providers and harnesses, and the pool's cap.
 *   A worker behind the relay (a tailnet peer) is assigned work only under its grant as proved
 *   then: admitted with no way to ask again, its claims are refused, never served from the grant
 *   its call carried (R1a-H8). A grant gone while the request was prepared hands the attempt back
 *   (`lease.released`, `not_allowed`). Admission reads a pool's count and reserves its slot with
 *   no other admission between the two (H5). The grant claims core's lease (holder = the worker),
 *   records `lease.granted` with a lease id naming the full fence, builds the request as the
 *   one-process scheduler did, and opens the lease's access: a git session, a model token, and
 *   for a worker behind the relay a data-plane grant, each lapsing at the lease's expiry (the
 *   session one TTL later) and never past the hard cap.
 * - **Request preparation** has its own monotonic deadline (120 s by default). If it runs out,
 *   the claim is refused and the attempt fails retryably (`request_timeout`).
 * - **The handover** (R1e) has half the TTL, at most 10 s, from the end of preparation. The lease
 *   is renewed every heartbeat throughout preparation, the grant re-check and access setup. Each
 *   access operation (the git session's open, the model token's mint, the data-plane grant's
 *   install, each grant's move) runs just after writer authority and the fence are checked, in
 *   the transaction that records it (P2-F27): the git session's id (`gs:<leaseId>`, P2-20
 *   blocker 5), the model token's and the data-plane grant's are ours, scoped to the lease, so the
 *   node that may write the store can revoke one whose answer this node never saw. The record
 *   is written, and core's lease bounded by the hard cap it names, in one transaction under
 *   writer authority and the fence (P2-F38): from then on nothing moves the lease past the cap,
 *   a lease claimed for longer than its attempt may run included. The handover ends with one
 *   commit: the lease renewed, each grant moved
 *   to it and every move confirmed (the git session, the model token, the data-plane grant, and
 *   the broker's deadline, which says what it did: `renewed`, `no_token` or `ended`), then one
 *   store transaction under writer authority that reads the lease without moving it, checks the
 *   fence, and checks the run's current attempt and lease id are still the lease's (a cancel
 *   during setup is never handed out); the assignment goes out only if, by the clock read once
 *   that answered, the deadline hasn't passed and the lease and each grant, the broker's deadline
 *   among them, have a quarter of the TTL left, in milliseconds, and it names the expiries
 *   confirmed. Anything else hands nothing out, and who cleans up depends on why: lost authority
 *   (`not-authority` from a renewal, a check, the commit or the log) answers `not_coordinator`
 *   and touches nothing, since the node that may write the store owns the cleanup; a fence gone
 *   (`stale_fence`) closes what was opened, and the sweep records the stall; a passed deadline,
 *   too little time left, a grant gone, access that failed or an attempt no longer the run's
 *   hands the attempt back (`lease.released` first, then the lease closed). A release the log
 *   refuses stops there and is passed on: the lease runs out, and the sweep records the stall.
 *   Renewals stop at the deadline, and a grant that arrives after it is recorded, by the node that
 *   may write the store at that moment, and revoked on arrival if the lease's cleanup has begun
 *   (its record closed, its release recorded or its fence gone); after a release the log refused,
 *   the lease still stands, and the grant goes when the lease is closed (P2-20 blocker 8).
 * - **A close never holds capacity** (P2-F27): the lease's record is marked closed, owing every
 *   grant it holds, before any adapter is asked, so the pool's count drops at once; a handover's
 *   reserved slot is freed and core's lease released before the adapters too (after a live
 *   lease's head). Each grant's revocation settles its own debt as its adapter answers, callers
 *   wait at most one heartbeat (a stalled freeze included, P2-20 blocker 7), and the sweep
 *   retries what is owed, never one still in flight.
 * - **Retried claims** (problem 6) are answered from memory, by authenticated worker and claim id,
 *   until the lease's first renewal: only while the lease is live and held by that worker, and
 *   only through a handover's checks, under a deadline of their own (R1e): the grant and pool as
 *   they stand now (a grant that no longer allows the attempt hands it back), and the commit,
 *   which reads the lease and never moves it (core's leases never shorten either), and refuses a
 *   replay whose assignment a renewal took up meanwhile (P2-F27). The answer is installed before
 *   anything is awaited, so a retry racing its original gets the same assignment (H5). After a
 *   restart the reply is gone; a retried claim whose lease was never renewed records its release,
 *   closes it (`stale_fence`, `released`). The worker may have had the first answer after all, so
 *   a retry's hand-back, here or after a restart, is conditional (P2-20 blocker 1): one
 *   transaction checks the assignment was never taken up (no renewal or report wrote `renewed`,
 *   which each writes in the transaction that renews core's lease) and marks it `handingBack`,
 *   which refuses every renewal and report after it; one taken up first is left as it is.
 * - **Renewals** move the access with the lease, later only and within the cap, and the lease
 *   itself never past the attempt's hard cap (ADR-0018): core enforces the cap as an absolute
 *   deadline in the transaction that renews or confirms the fence, on the clock that transaction
 *   reads (P2-F38), so a renewal that waited for the store can't pass it, and the stored fence,
 *   a renewal's answer and report admission all end there. Near it a renewal gives less than the
 *   TTL, and says so (`LeaseRenewal.ttlMs`); at it the lease is over (`stale_fence`,
 *   `expired`). The first renewal writes `renewed` in its transaction. A renewal
 *   of an attempt that is no longer the run's (a cancel) closes the lease (`stale_fence`,
 *   `canceled`); a closed lease, or one being handed back, is renewed no more.
 * - **Reports** (problem 7) are answered from their receipt first: the same bytes get the first
 *   answer (`duplicate`) even after the lease ended, other bytes are `invalid_report`. A new
 *   report needs a live fence. The dispatcher freezes the lease's git session, snapshots its push
 *   records, checks every named blob's upload receipt (a remote worker's), rebuilds a `git/change`
 *   from the request and the snapshot (or the run's accepted head when this session accepted no
 *   push), and records `agent_outcome` with the digest of `{ worker, fence, report }`. A head is
 *   taken only from evidence the coordinator holds, frozen and complete (H6): a remote worker
 *   with no coordinator session, a proxy that can't freeze, or records cut short (`record_limit`)
 *   make a `git/change` `invalid_report`. The coordinator keeps and serves at most 256 records per
 *   session (`PUSH_RECORDS`, factory-net's own limit), and marks a longer list cut, so evidence
 *   past it is refused, never truncated silently. A report under a lease that ended while another
 *   was granted for the attempt records `lease.conflict_detected`, once.
 * - **A live lease's close** (a hand-back, a cancel) takes its last pushed head only from frozen,
 *   complete evidence, and writes it in the transaction that checks the lease is still live (H7)
 *   and marks the close's head taken (`closing.headAt`), so a close resumed after it never takes
 *   it again. Only a hand-back the log took makes it the run's accepted head: a cancel's pushes
 *   are kept as evidence in the lease's snapshot, and accepted as no head (R3f M1). The head is
 *   owed in the record from the transaction that marks it closed
 *   (`closing`, P2-20 blocker 3), and core's lease is released and the session revoked only after
 *   it, so neither a restart nor a stalled freeze loses it: the next sweep resumes it while the
 *   fence is live, and drops it once the lease has ended. The snapshot is kept with what it
 *   proves (the session it was read from, the freeze before it, whether every record is there:
 *   P2-F38), so a close resumed after a restart takes its head from the snapshot it kept, even
 *   once factory-net has lost the session; one cut at `PUSH_RECORDS` never gives a head.
 * - **The sweep** (every scheduler round, and at startup before the data plane opens) waits one
 *   heartbeat in all, from its start, for the adapters of every close and retry it starts (P2-F38,
 *   M1): a stalled freeze holds it, and startup, no longer than that. It reclaims
 *   attempts whose lease ran out (`lease.expired`: the run is `stalled`), revokes the access of
 *   every lease that is no longer live or whose attempt is no longer the run's (a cancel whose
 *   worker stopped renewing), and retries every revocation not yet confirmed (H7, R1c): one that
 *   failed (a refusal, or the broker's count of failed upstream revocations), or whose adapter this
 *   process wasn't started with, stays in the lease's record until its own adapter confirms it or
 *   the grant has lapsed: the hard cap and one TTL, except the broker's, whose upstream tokens
 *   outlive the cap. A broker revocation is kept until the broker confirms it, or until the
 *   `pendingUntil` it gave for its tokens (R1a-H7, R1c-H3). One that left only tokens no upstream
 *   can revoke (`failed: 0, pending: n`) keeps an expiry-only entry until their `pendingUntil`,
 *   never asked again (R1e).
 * - **Fanout branches** (P2-37) are attempts like any other, each under a lease of its own: core
 *   keys a lease by stream and a run has one, so a branch's lease is claimed under its own key
 *   (`run:<id>/b<n>`, `branchLeaseStream`), with its own epoch, git session, model token and
 *   records, while every command it leads to is recorded on the run's stream. Core admits a
 *   fenced command only on its fence's own stream, so a branch's report is admitted by its fence
 *   here instead: the lease is checked live, under this dispatcher's hold, just before the report
 *   is recorded, and the decider records it only while the run's branch still names that lease
 *   (checked in the recording transaction), so a report under a lease the run has replaced is
 *   never recorded. Its receipt names no worker; its request digest names the worker and fence.
 * - **A claim for one run** (`claimRun`, the Factory MCP's `work.claim`, P2-32b) is a claim whose
 *   candidates are cut to that run before any pool slot is reserved or lease granted, with every
 *   other check the same. Its claim id answers that run only: a retry for another run, or for any
 *   run, is refused. A fanout's branches are the run's attempts, one leased per claim. The lease's
 *   record keeps the scope the claim asked for (P2-R3a M2), so after a restart too a retry with
 *   another scope is refused before anything is handed back.
 * - **Live sessions** (ADR-0020 §5, P2-40b). A renewal's answer carries the live guidance people
 *   sent the lease's attempt (`session.guidance_sent`) that no report has said delivered yet,
 *   oldest first, again on every renewal until `guidanceDelivered` records what the executor did
 *   with it: `session.guidance_delivered`, once per guidance, under the lease's fence in the
 *   transaction that records it, receipt first, so a retry changes nothing and a stale fence
 *   records nothing. Guidance still waiting when the lease ends is recorded `not_delivered` by the
 *   decider, in the transaction that ends it. `sessionEvents` appends an attempt's harness events
 *   to the coordinator's in-memory ring (`DispatcherOptions.sessions`) only under a live lease
 *   that is still the run's, and the ring's stream for a lease ends where the lease's record is
 *   closed (`close`): a report, a release, an expiry, a reclaim, a cancel, and the sweep after a
 *   restart. An append reads the record last, so none lands after its stream ended. A ring that
 *   has `open` is told each lease when its assignment is handed out, under the same rule.
 * - **Previews** (ADR-0020 §3–§4, P2-40b). `previewOpened` records `preview.opened` under the
 *   lease's fence, once per `pv:<leaseId>:<port>`, for a port and a plain `http(s)` origin that
 *   carries no credential, path or query. The origin must be the reporting worker's own (P2-R2
 *   L3), since the Run detail links to it: in team mode a name the transport proved for the node
 *   (`WorkerGrant.tailnetNames`; without them, a relay worker's node id, its tailnet host name),
 *   in solo mode `http://127.0.0.1`, and in both a port of the preview range. Anything else is
 *   refused with the reason, and nothing is recorded. `previewClosed` records a preview's failure
 *   (`preview.closed`, `failed`), once. The decider closes whatever is still open in the
 *   transaction that ends the lease. `previewViewer` answers a worker's preview gate: allowed
 *   only for a person's tailnet identity that the team's directory, read with the run in one
 *   transaction, resolves to a principal who may `read`, while the preview is open under the
 *   caller's live lease, which is checked last. A tagged node, an identity the directory gives no
 *   role, a closed preview and solo mode (no directory: the gate asks nothing there) are refused;
 *   an ended lease is `stale_fence`.
 * - **Path reservations** (P2-40b, reservations.ts). A branch of a partitioned fanout takes its
 *   partition's paths through `PathReservations` once core's lease is claimed and before the
 *   lease is recorded, under the lease's id. Held: the lease's record names it, each renewal of
 *   the lease renews it (the handover's and the worker's), and `close` releases it, as does a
 *   grant that ends before any record exists. A conflict gives core's lease back with nothing
 *   recorded but the conflict (`reservation_conflict`: the run blocks as `conflict` and the
 *   branch is offered again when the other reservation ends), and the claim looks on. A context
 *   service that can't be reached refuses the claim `unavailable`. Every call to the port is
 *   given up after one heartbeat; a reservation nothing released lapses on its own.
 *   **A lease never outlives its reservation** (P2-F77, M2): the record keeps the deadline the
 *   context domain last confirmed (`reservationUntil`), and the lease is bounded by it. **Core
 *   holds the lease to that deadline itself** (P2-F81): every transaction that renews or confirms
 *   the lease names it as the lease's limit (`LeaseBound.limit` in core), an absolute time
 *   applied on the clock that transaction reads and kept in core's lease row, so the row's
 *   expiry never passes it, whoever renews (a worker's heartbeat, a report's hold, a handover)
 *   and however late the store runs it. Whatever reads the row ends there with the paths: a
 *   fence check, report admission, the sweep, and the expiry each grant is opened with or moved
 *   to (the model token, the data-plane grant and the broker's deadline at it; the git session
 *   one TTL after it, as always). The limit moves later only, as a heartbeat confirms the paths
 *   further. An assignment goes out only once the heartbeat of its last renewal confirmed the
 *   paths, and names the lease's deadline, which is theirs. A worker's renewal and a report renew
 *   the paths first, and so does each renewal of a handover and of a report's hold: while the
 *   context service can't be reached the lease isn't moved, and it runs out with the
 *   reservation. A renewal after that deadline, with nothing confirmed since, ends the lease as
 *   an expiry (`stale_fence`, `expired`); a report then is refused; the sweep records the stall
 *   and the attempt is offered again, to take its paths afresh or wait for whoever holds them
 *   now.
 * - **MCP** (Wave 3b, `WorkerHello.mcp`): an attempt whose task profile names MCP servers goes
 *   only to a worker whose hello says its sandboxes reach the coordinator's MCP gateway, or to the
 *   coordinator's own local worker. For any other it waits as any attempt no worker fits does.
 */
import { isIPv4 } from "node:net";
import type { Identity, NodeId, Sha256, StageInstance } from "@agentrail/contracts";
import { type Command, type Fence, type Json, requestDigest } from "@agentrail/core";
import type { HarnessEvent } from "@agentrail/harness";
import type { StoreTransaction } from "@agentrail/store";
import { createSecretGuard, sessionUrlSecrets } from "../../agent-stage/src/secrets.ts";
import { canonical, gitChangeHash, hashBytes, sha256Hex } from "./canonical.ts";
import type {
  AgentStageOutcome,
  AgentStageRequest,
  AttemptAccess,
  AttemptAssignment,
  AttemptReport,
  GitChange,
  GitProxy,
  GitPushRecord,
  GitSession,
  GuidanceDelivery,
  LeaseGrant,
  LeaseId,
  LeaseRenewal,
  LiveGuidance,
  PathReservations,
  PreviewViewer,
  ProducedArtifact,
  PushEvidence,
  ReleaseAccepted,
  ReportAccepted,
  Result,
  WorkClaim,
  WorkerHello,
  WorkerRefusal,
  WorkerService,
  WorkerWelcome,
} from "./contract.ts";
import {
  type GuidanceOutcome,
  LEASE_LAPSED,
  LIVE_GUIDANCE_PENDING,
  MCP_PROVIDER,
  poolRunsMcp,
} from "./decide.ts";
import {
  type AccessRecord,
  acceptHeadIn,
  accessIn,
  type GrantKind,
  grantedIn,
  handedBackIn,
  type LeaseUpload,
  leaseRecords,
  leaseState,
  releasedIn,
  sameFence,
  updateIn,
} from "./dispatch-records.ts";
import {
  type AgentCurrent,
  AgentIOTimeout,
  type AttemptRequestOptions,
  agentIO,
  agentPool,
  buildRequest,
  errorText,
  outcomeBlobs,
  type RepoInfo,
  type RequestBuildError,
  requestBlobs,
  toBody,
} from "./dispatch-request.ts";
import { SYSTEM } from "./domain.ts";
import { runStream, type WorkflowEngine } from "./engine.ts";
import {
  type BlackboardNote,
  blackboardPage,
  isBranchLease,
  leaseStreamOf,
  runStreamOfLease,
} from "./fanout.ts";
import { conflictBlock, type HeldReservation, pathsToReserve } from "./reservations.ts";
import {
  type AgentAttempt,
  agentAttempt,
  agentAttempts,
  openPreviews,
  parsePreviewId,
  pendingGuidance,
  previewIdOf,
  type RunView,
  sameStageInstance,
  TERMINAL,
} from "./state.ts";
import type { SessionEventRing } from "./worker-session.ts";

/**
 * What the transport proved about a worker (`PeerIdentity` in `@agentrail/sync`, cut down). The
 * routes admit it before every call; the one-process path admits its own worker.
 */
export type WorkerGrant = {
  /** The stable key the transport proved (the tailnet's stable node id, `unix:<uid>`, `local`). */
  key: string;
  /** The pools its grant allows. `*`: every pool (the one-process worker). */
  pools: readonly string[] | "*";
  /** The tags pools' `worker_tags` match against, from the grant. `*`: any. */
  tags: readonly string[] | "*";
  /** Its sandboxes reach the coordinator through the relay, so a lease needs a data-plane grant. */
  relay: boolean;
  /** It writes the coordinator's own blob store (the one-process path): no upload receipts. */
  trusted: boolean;
  /**
   * A person's own machine (its identity has an owner), not a tagged node. It may offer only
   * sandbox providers that enforce default-deny egress (ADR-0014 "Joining", rule 5).
   */
  person?: boolean;
  /**
   * The names the transport proved this node answers to on the tailnet (P2-R2 L3): its tailnet
   * host name and, when the tailnet gives it one, its MagicDNS name, from WhoIs for the call that
   * carried the grant. A worker's preview is recorded only on one of them. Absent: the transport
   * passed none. A worker behind the relay is then known by its node id alone, which the tailnet
   * transport proves is its tailnet host name; any other worker has no tailnet name here.
   */
  tailnetNames?: readonly string[];
};

/**
 * The tailnet ports a worker publishes its previews on unless it is told others
 * (`--preview-ports`, ADR-0020 §3).
 */
export const PREVIEW_PORTS: { readonly first: number; readonly last: number } = {
  first: 7400,
  last: 7449,
};

/**
 * How to ask the transport for a worker's grant as it stands now, when one of its claims is about
 * to be assigned (R1a-H8): a long-polled claim outlives the authentication its request started
 * with, and a quiet worker makes no other call that would carry a revocation.
 *
 * The dispatcher keeps one per worker, from its latest call, so it is plain data (R1d): `proof`
 * is what the transport proves the worker again from (its identity and the transport fields its
 * call carried, never the call, whose body may be a 256 MiB upload), and `ask` is the transport's
 * check, one for every call, so it holds nothing of any one call. `ask` answers undefined when
 * the worker holds no worker grant now, and `unavailable` when that can't be told now
 * (factory-net didn't answer).
 */
export type GrantCheck<P = unknown> = {
  proof: P;
  ask(proof: P): Promise<WorkerGrant | undefined | "unavailable">;
};

/** Timers, for tests that drive time. Default `setTimeout`/`clearTimeout`. */
export type DispatchTimers = {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
};

const REAL_TIMERS: DispatchTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** The providers whose sandboxes can reach only the relay (Docker's egress gateway; SSH, ADR-0012). */
const DEFAULT_DENY = new Set(["docker", "ssh"]);

/** The worker of the one-process path: every pool, every tag, the coordinator's own store. */
export const LOCAL_GRANT: WorkerGrant = {
  key: "local",
  pools: "*",
  tags: "*",
  relay: false,
  trusted: true,
};

/**
 * What a lease gets, each lapsing on the clock of the process that enforces it (ADR-0018). All
 * optional: without `git` the executor opens its own session, as in Phase 1, and no push evidence
 * is checked.
 */
export type LeaseAccess = {
  /** Current credentials registered by the coordinator, for scrubbing client-authored text. */
  credentials?: () => Iterable<string>;
  git?: {
    proxy: GitProxy;
    /** The upstream credential the proxy fetches when it needs one. Never sent to a worker. */
    credential(
      repo: string,
      signal: AbortSignal,
    ): Promise<Result<{ token: string; expiresAt: number }>>;
    /** Where the attempt's sandbox connects from. */
    reach(request: AgentStageRequest, worker: WorkerGrant): "loopback" | "docker";
    /**
     * Whether a lease for this worker gets a git session at all (Wave 3b, P2-F49). Default: every
     * worker. Solo mode's trusted in-process executor opens its own session, so only an untrusted
     * worker (a Factory MCP session) needs the dispatcher to open one and keep its push records.
     */
    enabledFor?(worker: WorkerGrant): boolean;
  };
  /**
   * Model-proxy tokens per lease (P2-20). `id` is the dispatcher's, scoped to the lease
   * (`mt:<leaseId>`), and recorded under writer authority before the mint (P2-F27): the proxy
   * keys the token by it, so the node that may write the store can revoke a token whose mint's
   * answer it never saw. A proxy should keep a revoked id, so a mint that arrives after its
   * revocation mints nothing.
   */
  model?: {
    mint(lease: {
      id: string;
      runId: string;
      leaseId: LeaseId;
      stage: StageInstance;
      expiresAt: number;
      cap: number;
    }): Promise<Result<{ token: string; expiresAt: number }>>;
    renew?(id: string, expiresAt: number): Promise<Result<void>>;
    revoke(id: string): Promise<void>;
  };
  /** factory-net's data plane (P2-06): a remote worker's relay traffic, per lease. */
  dataPlane?: {
    installGrant(grant: {
      id: string;
      peerId: string;
      expiresAt: number;
      /** The latest a renewal may move it to, fixed at install: the lease's hard cap. */
      maxExpiresAt?: number;
      gitSessionId?: string;
      modelToken?: string;
    }): Promise<Result<void>>;
    renewGrant(id: string, expiresAt: number): Promise<Result<void>>;
    revokeGrant(id: string): Promise<Result<void>>;
  };
  /**
   * The broker's lease deadline per run token (P2-07), in epoch seconds. `renewLease` says what it
   * did (`BrokerRenewal`, P2-F27): a claim's handover needs `renewed` or `no_token` before the
   * assignment is handed out, as it needs every other grant moved, and a `renewed` deadline counts
   * in the time the assignment has left.
   */
  broker?: {
    renewLease(
      runId: string,
      leaseId: string,
      expiresAt: number,
    ): BrokerRenewal | Promise<BrokerRenewal>;
    revokeLease(runId: string, leaseId: string): Promise<unknown>;
  };
};

/**
 * The broker's answer to a lease renewal (`LeaseRenewal` in `@agentrail/broker`). `renewed`: its
 * deadline for the lease is now `expiresAt` (epoch seconds), which its tokens are checked against.
 * `no_token`: no token was registered under the lease yet, so it holds no deadline for it (the
 * first token brings the lease's own). `ended`: the lease is over at the broker.
 */
export type BrokerRenewal =
  | { status: "renewed"; expiresAt: number }
  | { status: "no_token" }
  | { status: "ended" };

export type DispatcherOptions = {
  engine: WorkflowEngine;
  resolveRepo(slug: string, signal: AbortSignal): Promise<Result<RepoInfo>>;
  /**
   * What the coordinator adds to an attempt's request when it builds it (P2-46, ADR-0019 §7–§8):
   * the resolved task profile's archive (`resources`) and the attempt's context (`context`).
   * Absent: requests carry neither, as before Wave 4.
   */
  requestOptions?: AttemptRequestOptions;
  /**
   * The coordinator's in-memory ring of live harness events (ADR-0020 §5, P2-41): the dispatcher
   * appends what `sessionEvents` reports under a live fence, and ends a lease's stream wherever
   * the lease ends (P2-40b). The server reads the same ring (P2-47). Absent: no live session is
   * kept.
   *
   * `open`, when the ring has it (`factory up`'s, P2-48): told the run's live agent lease when
   * its assignment is handed out, so a viewer finds the stream before its first event. Never
   * called for a lease that has ended, as nothing is appended for one: either would register
   * the lease again after its `end`.
   */
  sessions?: SessionEventRing & { open?(lease: { runId: string; leaseId: string }): void };
  /**
   * The tailnet ports the team's workers publish previews on (`--preview-ports`): a preview's
   * URL is recorded only on one of them. Default `PREVIEW_PORTS` (7400–7449). `previewsOn`
   * sets it once the dispatcher exists.
   */
  previewPorts?: { first: number; last: number };
  /**
   * The context domain's path reservations (P2-40b): what a partitioned fanout's branch takes
   * for its partition's paths before its lease is recorded, holds with the lease and gives back
   * where the lease ends. Absent: nothing is reserved, as before. `reserveThrough` sets it once
   * the dispatcher exists.
   */
  reservations?: PathReservations;
  /** This coordinator's node id, for the welcome. Default: the engine's. */
  node?: NodeId;
  leaseTtlMs?: number;
  heartbeatMs?: number;
  access?: LeaseAccess;
  /** How often a long-polled claim looks again when nothing wakes it. Default 250 ms. */
  pollMs?: number;
  /** How long a claimed attempt has to prepare its request. Default 120 s. */
  requestPrepareMs?: number;
  /**
   * Told when a claim was granted a lease and starts preparing its request (the repository's
   * base, the inputs), which may take a while: the scheduler stops waiting for its own worker's
   * claim then (M7).
   */
  onPreparing?(worker: NodeId): void;
  /**
   * The timers a lease is renewed with while the dispatcher holds it for its worker: from a
   * claim until its assignment is handed out, and while a report is checked. A claim's
   * preparation and handover deadlines are watched on them too.
   */
  timers?: DispatchTimers;
  /**
   * This process's monotonic clock, in ms, for the preparation and handover deadlines.
   * Default `performance.now`.
   */
  monotonic?: () => number;
  /**
   * R3e N1: the worker a run is held for, or undefined when it is held for none. A held run's
   * attempts (its agent attempt, and each fanout branch) go only to that worker's `claimRun` for
   * that run: never to another worker, never to the coordinator's own local worker, and never to
   * an unrestricted `claim`, the held worker's included. Asked when a claim picks its candidates
   * (no `tx`), and again in the transaction that finally admits the lease (`tx`: read the hold in
   * it), so a hold placed while a claim was being prepared still wins: that claim hands its lease
   * back, and the attempt is offered again at once. A hold that ends (its session expired or was
   * revoked) frees the run at once. A lookup that throws holds the run for nobody: it is reported,
   * and the run is skipped for every claim until the lookup answers. `factory up` passes the live
   * Factory MCP sessions' lookup (P2-F60, `factorySessions(store, clock).heldFor`).
   */
  heldFor?(runId: string, tx?: StoreTransaction): NodeId | undefined | Promise<NodeId | undefined>;
  onError?(error: unknown): void;
};

/** What core's lease renewal and confirmation check in their transaction (`LeaseCheck` in core). */
type LeaseCheck = (tx: StoreTransaction) => Promise<string | undefined>;

/** The longest a claim is held (`SYNC_LIMITS.waitMs`). */
const MAX_WAIT_MS = 30_000;
/** The largest report (`SYNC_LIMITS.requestBytes`). */
const REPORT_BYTES = 4 * 1024 * 1024;
/** The holder core's lease takes while the sweep records an attempt's stall. */
const SWEEPER = "coordinator-sweep";
/** The longest a claim's handover may take, whatever the lease's TTL (R1e). */
const HANDOVER_CAP_MS = 10_000;
const GRANT_KINDS: readonly GrantKind[] = ["git", "model", "dataPlane", "broker"];
/** The most harness events or guidance outcomes one call carries (the worker's batch size). */
const SESSION_BATCH = 64;
const GUIDANCE_OUTCOMES: ReadonlySet<string> = new Set([
  "interrupted",
  "next_turn",
  "injected",
  "unsupported",
] satisfies GuidanceOutcome[]);

type Refused = { ok: false; error: WorkerRefusal };

/** Why a claim's handover ended before its assignment was handed out (R1e). */
type Ended = "deadline" | "stale" | "authority";

/** What a lease's grants were opened with or moved to, as their adapters confirmed (R1e). */
type Confirmed = {
  git?: GitSession;
  model?: { id: string; token: string; expiresAt: number };
  dataPlane?: { grantId: string; expiresAt: number };
  /**
   * The broker's deadline for the lease as it answered a renewal (`renewed`), in ms; absent while
   * it holds none (`no_token`) (P2-F27).
   */
  broker?: { expiresAt: number };
  /**
   * The deadline the context domain confirmed for the lease's path reservation, in ms (P2-F77,
   * M2): absent for a lease that holds none.
   */
  paths?: { expiresAt: number };
};
const refuse = (
  code: WorkerRefusal["code"],
  message: string,
  extra: Partial<WorkerRefusal> = {},
): Refused => ({ ok: false, error: { code, message, ...extra } });
const ok = <T>(value: T) => ({ ok: true as const, value });

/**
 * `<runId>:<stage id>:<attempt>:g<generation>e<epoch>`. A fanout branch's names its branch in the
 * stage part (`<fanout id>.b<n>`), since each branch's lease counts its own epochs.
 */
export const leaseIdOf = (runId: string, stage: StageInstance, fence: Fence): LeaseId =>
  `${runId}:${stage.branch === undefined ? stage.id : `${stage.id}.${stage.branch}`}:${stage.attempt}:g${fence.generation}e${fence.epoch}`;

/** One admission slot per attempt: a run's, or one of its fanout branches'. */
const slotOf = (runId: string, stage: StageInstance) =>
  stage.branch === undefined ? runId : `${runId}/${stage.branch}`;

/** `GitSessionRequest.id`'s grammar. */
const SESSION_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * The id a lease's git session is opened with (P2-20 blocker 5): `gs:<leaseId>`, chosen here and
 * recorded before the open, so the node that may write the store can close a session whose open
 * answer it never saw (a timeout, a restart). A lease id too long for the id's grammar (a long
 * stage id and a large epoch) gives `gs:` and its SHA-256 instead.
 */
export const gitSessionIdOf = (leaseId: string): string => {
  const id = `gs:${leaseId}`;
  return SESSION_ID.test(id) ? id : `gs:${sha256Hex(leaseId)}`;
};

/**
 * The most push records the coordinator keeps in a lease's snapshot or serves its worker
 * (`WorkerService.pushes`): factory-net's own limit per session (`maxPushRecords`), past which it
 * refuses every push (`record_limit`) and keeps only a count of them, in a last record marked
 * `record_limit`. Evidence past it is refused, never truncated silently: a proxy that answers more
 * is cut to this many with a `record_limit` marker of the coordinator's, so a `git/change` checked
 * against it is `invalid_report`, no head is taken from it on close, and the worker's executor
 * sees a refused push (P2-20).
 */
export const PUSH_RECORDS = 256;

const same = sameStageInstance;

/**
 * ADR-0018's hard cap: the attempt's time limit plus ten minutes, or six hours without one, as the
 * whole epoch millisecond core's lease takes (R2d N7). A fractional limit (`max_hours: 0.333333`
 * is 1,199,998.8 ms) is rounded down, never up, so the cap is never later than the limit allows;
 * a limit too large to add to the clock safely gives the latest safe millisecond, and one that
 * isn't a number at all (NaN, negative) counts as no time left, never as no limit.
 */
const hardCap = (from: number, request: AgentStageRequest) => {
  const minutes = request.limits.maxMinutes;
  const span =
    minutes === undefined
      ? 6 * 3_600_000
      : (minutes >= 0 ? Math.floor(minutes * 60_000) : 0) + 600_000;
  const at = Math.floor(from) + span;
  return Number.isSafeInteger(at) ? at : Number.MAX_SAFE_INTEGER;
};

/** A frozen session's push records, and what they prove. */
type Evidence = { pushes: GitPushRecord[]; frozen: boolean; complete: boolean };

/** factory-net's sign that it stopped keeping records (`record_limit: N updates omitted`). */
const omitted = (p: GitPushRecord) =>
  p.ref === "[omitted]" || (p.reason ?? "").startsWith("record_limit");

/** Evidence a head may be taken from: frozen, so nothing lands after it, and with every record. */
const trustworthy = (e: Evidence) => e.frozen && e.complete;

/**
 * A session's push records as the coordinator keeps and serves them: at most `PUSH_RECORDS`, and
 * factory-net's `record_limit` marker after them. Anything past that is cut, and the cut marked,
 * so evidence past the limit is always seen to be incomplete.
 */
export function boundedPushes(pushes: readonly GitPushRecord[]): GitPushRecord[] {
  const last = pushes.at(-1);
  const kept = last && omitted(last) ? pushes.length - 1 : pushes.length;
  if (kept <= PUSH_RECORDS) return [...pushes];
  const past = pushes.slice(PUSH_RECORDS);
  return [
    ...pushes.slice(0, PUSH_RECORDS),
    {
      ref: "[omitted]",
      oldSha: "",
      newSha: "",
      at: past.at(-1)?.at ?? 0,
      accepted: false,
      reason: `record_limit: ${past.length} records past the coordinator's ${PUSH_RECORDS} omitted`,
    },
  ];
}

const lastPush = (pushes: readonly GitPushRecord[], ref: string) =>
  [...pushes].reverse().find((p) => p.ref === ref && p.accepted);

/** A host name as names are compared: lower case, without the root's trailing dot. */
const hostName = (name: string) => name.trim().toLowerCase().replace(/\.$/, "");

/** A range of ports a preview may be published on; undefined when `range` isn't one. */
function portRange(
  range: { first: number; last: number } | undefined,
): { first: number; last: number } | undefined {
  if (!range) return undefined;
  const { first, last } = range;
  return Number.isInteger(first) &&
    Number.isInteger(last) &&
    first >= 1024 &&
    last <= 65535 &&
    first <= last
    ? { first, last }
    : undefined;
}

export function createDispatcher(options: DispatcherOptions) {
  const { engine } = options;
  const core = engine.core;
  const store = engine.options.store;
  const records = leaseRecords(store);
  const clock = engine.clock;
  const ttl = options.leaseTtlMs ?? 60_000;
  const heartbeatMs = options.heartbeatMs ?? Math.max(1000, Math.floor(ttl / 3));
  const access = options.access ?? {};
  const timers = options.timers ?? REAL_TIMERS;
  const mono = options.monotonic ?? (() => performance.now());
  const requestPrepareMs = options.requestPrepareMs ?? 120_000;
  /** The time from prepared request to completed handover (R1e). */
  const handoverMs = Math.max(1, Math.min(Math.floor(ttl / 2), HANDOVER_CAP_MS));
  /**
   * The least an assignment may have left, of its lease and of each grant, when handed out: a
   * quarter of the lease's term, which is the TTL, or the attempt's whole run when its hard cap
   * comes sooner (a TTL longer than the attempt may run, which the cap now cuts, P2-F38).
   */
  const minLeft = (record: AccessRecord) =>
    Math.ceil(Math.min(ttl, record.cap - record.grantedAt) / 4);
  const onError = (e: unknown) => options.onError?.(e);
  /** The path reservations attempts take (`DispatcherOptions.reservations`, `reserveThrough`). */
  let reservations = options.reservations;
  /** The ports a preview's URL may name (`DispatcherOptions.previewPorts`). */
  let previewPorts = portRange(options.previewPorts) ?? PREVIEW_PORTS;
  /** Each worker's grant as its latest call proved it, and how to ask for it again. */
  const grants = new Map<NodeId, { grant: WorkerGrant; check?: GrantCheck }>();
  const welcomed = new Map<NodeId, { hello: WorkerHello; pools: readonly string[] }>();
  /**
   * Assignments answered, by worker and claim id, until the lease's first renewal, with the run
   * the claim was cut to (`claimRun`; undefined: any run): a retry is answered only for that.
   */
  const replies = new Map<
    string,
    {
      answer: Promise<Result<AttemptAssignment | null, WorkerRefusal>>;
      target: string | undefined;
    }
  >();
  /** Confirmed grants for claim replay and note redaction. Keep until close, including after
   * the first heartbeat drops the assignment reply. No raw capability goes to durable storage. */
  const handedOut = new Map<string, Confirmed>();
  /**
   * Runs with a grant in progress, so two claims never grant one attempt: each a pool's slot
   * reserved, released by the reservation that holds it only (principle 3: before a handover
   * that hands nothing out waits on any adapter).
   */
  const granting = new Map<string, { pool: string }>();
  /**
   * Revocations in flight in this process, by lease and grant: the sweep doesn't ask an adapter
   * again while one is still answering (P2-F27), and retries what it leaves owed once it has.
   */
  const revoking = new Map<string, number>();
  /** Reports in progress, by lease id: one at a time per lease. */
  const reporting = new Map<string, Promise<unknown>>();
  /** A live lease's close finishing in this process (its head, then core's lease, then git). */
  const finishing = new Map<string, Promise<"closed" | "not-authority">>();
  const waiters = new Set<() => void>();

  /**
   * The bounds core's lease takes, each an absolute time applied in the transaction that renews
   * or confirms the fence, on the clock that transaction reads, and kept in the lease's row:
   *
   * - the hard cap (P2-F38), a deadline. None while a claim's request is still being prepared
   *   (`Infinity`: the cap isn't known yet).
   * - `paths` (P2-F81): the deadline the lease's path reservation is confirmed for, the lease's
   *   limit. Undefined for a lease that holds no paths, and for a caller that has nothing newer
   *   to say: core keeps the latest limit it was given, and holds every renewal to it.
   */
  const within = (cap: number, paths?: number) => {
    const until = Number.isFinite(cap) ? { until: cap } : undefined;
    if (paths === undefined) return until;
    // A deadline that isn't a time core can take counts as passed.
    const limit = Number.isSafeInteger(Math.floor(paths)) ? Math.max(0, Math.floor(paths)) : 0;
    return { ...until, limit };
  };

  /**
   * Renews a lease by the TTL, never past its hard cap (ADR-0018, P2-F38) or the deadline its
   * paths are confirmed for (`paths`, P2-F81): core cuts the expiry to each in the renewal's own
   * transaction, so a renewal that waited for the store can't move the lease past either, and at
   * one the lease is over (`stale-fence`). `check` runs in that transaction.
   */
  const renewCapped = (fence: Fence, cap: number, check?: LeaseCheck, paths?: number) =>
    core.leases.renew(fence, ttl, check, within(cap, paths));

  /** Reads a lease without renewing it, its bounds applied as `renewCapped` applies them. */
  const confirmCapped = (fence: Fence, cap: number, check?: LeaseCheck, paths?: number) =>
    core.leases.confirm(fence, check, within(cap, paths));

  /**
   * Keeps the deadline a lease's paths are confirmed for in its record (`reservationUntil`),
   * inside the transaction that names it to core as the lease's limit: later only, as core keeps
   * it.
   */
  const keptUntil =
    (leaseId: string, paths: number): LeaseCheck =>
    async (tx) => {
      const r = await accessIn(tx, leaseId);
      if (r && (r.reservationUntil ?? -1) < paths)
        await updateIn(tx, leaseId, (x) => ({ ...x, reservationUntil: paths }));
      return undefined;
    };

  function kick() {
    for (const wake of [...waiters]) wake();
  }

  /** A lease that ended or was renewed needs its assignment reply no more. */
  const forgetReply = (record: AccessRecord) => {
    replies.delete(JSON.stringify([record.worker, record.claimId]));
  };

  // ── Leases ─────────────────────────────────────────────────────────────────────────────────

  /**
   * Whether `fence` is the stream's current lease, without renewing it: core's lease row, read
   * as core's `permits` reads it (`packages/core/src/leases.ts`).
   */
  function live(fence: Fence): Promise<{ live: boolean; expires: number }> {
    return store.transaction((tx) => leaseState(tx, fence, clock()));
  }

  /**
   * Records an attempt's outcome under its lease, admitted in the transaction that records it.
   * The run's own lease admits it in core. A fanout branch's lease has its own key (P2-37), which
   * core takes for the run's stream through the run domain's `fencedBy` (P2-R3d H3): the branch
   * lease's exact fence and its current expiry, read in that transaction, and the run's branch
   * still naming the lease there. A report that no longer holds its lease gets no receipt, so its
   * pending head is dropped, never accepted.
   */
  async function recordOutcome(command: Command<Json>, fence: Fence, request?: { digest: Sha256 }) {
    if (!isBranchLease(fence.stream)) return engine.handle(command, fence, request);
    return engine.handleBranch(command, fence, request);
  }

  /**
   * Holds a lease for its worker while a report is checked: renewed every heartbeat
   * (each renewal armed when the last one answered, so two never overlap) until `stop`. `renew`
   * renews it now as well. Once a renewal is refused the lease is `lost`, and `signal` aborts.
   * `expires`: the latest expiry a renewal gave. Never renewed past `cap`, the attempt's hard cap.
   * `rec`: the lease's record when it holds paths (P2-F81): each renewal renews them first, and
   * gives the lease no time past the deadline they are confirmed for, so a report that takes
   * long to check keeps its paths, and one whose paths nothing confirms runs out with them.
   */
  function hold(fence: Fence, expiresAt: number, cap: number, rec?: AccessRecord) {
    const controller = new AbortController();
    let lost = false;
    let stopped = false;
    let expires = expiresAt;
    let timer: unknown;
    const renew = async () => {
      if (lost) return false;
      const paths = rec ? await pathsUntil(rec) : undefined;
      // The report ended while its paths were asked after: its close has the lease from here.
      if (rec && stopped) return !lost;
      const renewed = await renewCapped(
        fence,
        cap,
        rec && paths !== undefined ? keptUntil(rec.leaseId, paths) : undefined,
        paths,
      );
      if (!renewed.ok) {
        lost = true;
        controller.abort();
        return false;
      }
      expires = Math.max(expires, renewed.lease.expires);
      return true;
    };
    const arm = () => {
      timer = timers.set(() => {
        void renew()
          .catch(onError)
          .finally(() => {
            if (!stopped && !lost) arm();
          });
      }, heartbeatMs);
    };
    arm();
    return {
      signal: controller.signal,
      renew,
      get lost() {
        return lost;
      },
      get expires() {
        return expires;
      },
      stop() {
        stopped = true;
        timers.clear(timer);
      },
    };
  }

  /**
   * Holds a claim's lease through preparation and handover, with a monotonic deadline for each
   * phase. The lease is renewed every heartbeat (each renewal armed when the last one answered).
   * It ends early when the deadline passes (`deadline`), a renewal finds the fence gone (`stale`),
   * or this node may not renew it (`authority`, which overrides any other reason): renewals stop,
   * `signal` aborts, and a `step` in progress answers at once. What such a step yields when it
   * does arrive goes to its `late`, once the handover is `done` (its own cleanup finished), so a
   * grant opened after the deadline is revoked on arrival. `free` releases the pool's slot the
   * claim reserved, if it reserved one. Once the lease's record names its hard cap (`capAt`), no
   * renewal moves the lease past it.
   *
   * `paths`: the lease's path reservation (P2-F77, P2-F81): the deadline it was taken with (0:
   * none that could be read) and its heartbeat (`keepPaths`). Each renewal renews the paths
   * first, then core's lease with the latest deadline confirmed as its limit, so the lease, and
   * every grant opened at its expiry, stands no further than its paths are confirmed for.
   */
  function handover(
    fence: Fence,
    expiresAt: number,
    initialMs = handoverMs,
    free: () => void = () => {},
    paths?: { until: number; keep: () => Promise<number | undefined> },
  ) {
    let until = mono() + initialMs;
    let cap = Number.POSITIVE_INFINITY;
    /** The latest deadline the context domain confirmed for the paths; 0: none yet. */
    let pathsTo = Math.max(0, paths?.until ?? 0);
    /** Whether the latest renewal's heartbeat confirmed them. */
    let pathsKept = false;
    const controller = new AbortController();
    const state: { why?: Ended; renewing: boolean } = { renewing: true };
    let expires = expiresAt;
    let renewTimer: unknown;
    let deadlineTimer: unknown;
    let finished = () => {};
    const cleanedUp = new Promise<void>((resolve) => {
      finished = resolve;
    });
    const aborted = new Promise<undefined>((resolve) =>
      controller.signal.addEventListener("abort", () => resolve(undefined), { once: true }),
    );
    const quiet = () => {
      state.renewing = false;
      timers.clear(renewTimer);
    };
    const end = (why: Ended) => {
      if (state.why !== undefined && why !== "authority") return;
      state.why = why;
      quiet();
      timers.clear(deadlineTimer);
      controller.abort();
    };
    const over = () => {
      if (state.why === undefined && mono() >= until) end("deadline");
      return state.why !== undefined;
    };
    const renew = async () => {
      if (over()) return false;
      if (paths) {
        const confirmed = await paths.keep();
        pathsKept = confirmed !== undefined;
        pathsTo = Math.max(pathsTo, confirmed ?? 0);
        if (over()) return false;
      }
      const renewed = await renewCapped(fence, cap, undefined, pathsTo > 0 ? pathsTo : undefined);
      if (!renewed.ok) {
        end(renewed.error === "not-authority" ? "authority" : "stale");
        return false;
      }
      // Core's own word: the later of what the lease had and the TTL, cut to its bounds.
      expires = Math.min(renewed.lease.expires, cap);
      return !over();
    };
    const arm = () => {
      renewTimer = timers.set(() => {
        void renew()
          .catch(onError)
          .finally(() => {
            if (state.renewing) arm();
          });
      }, heartbeatMs);
    };
    const watch = () => {
      deadlineTimer = timers.set(
        () => {
          if (!over()) watch();
        },
        Math.max(1, Math.ceil(until - mono())),
      );
    };
    arm();
    watch();
    return {
      signal: controller.signal,
      /** Why it ended early; undefined while it runs, and once its assignment is handed out. */
      get why() {
        return state.why;
      },
      /** The lease's expiry as its latest renewal left it. */
      get expires() {
        return expires;
      },
      /**
       * The deadline the lease's paths are confirmed for (P2-F81); undefined for a lease that
       * holds none, and while none is confirmed.
       */
      get pathsUntil() {
        return paths && pathsTo > 0 ? pathsTo : undefined;
      },
      /** Whether the latest renewal's heartbeat confirmed the paths (a lease with none: true). */
      get pathsKept() {
        return !paths || pathsKept;
      },
      over,
      end,
      renew,
      /** Releases the pool's slot this claim reserved (principle 3): its record counts it no more. */
      free,
      /** The lease's hard cap, once its record names it: nothing moves the lease past it. */
      capAt(at: number) {
        cap = at;
        expires = Math.min(expires, at);
      },
      /** Starts the handover while keeping the same renewal loop and fence. */
      startHandover() {
        if (over()) return false;
        timers.clear(deadlineTimer);
        until = mono() + handoverMs;
        watch();
        return true;
      },
      /** Runs `work` under the deadline: its value, or undefined when the handover ended first. */
      async step<T>(
        work: () => Promise<T>,
        late?: (value: T) => unknown,
      ): Promise<{ value: T } | undefined> {
        if (over()) return undefined;
        const running = Promise.resolve().then(work);
        const first = await Promise.race([
          running.then(
            (value) => ({ value }),
            (error: unknown) => ({ error }),
          ),
          aborted,
        ]);
        if (first !== undefined && !over()) {
          if ("error" in first) throw first.error;
          return { value: first.value };
        }
        running
          .then(async (value) => {
            await cleanedUp;
            await late?.(value);
          }, onError)
          .catch(onError);
        return undefined;
      },
      /** Renewals stop: the final commit renews the lease last. The deadline still holds. */
      quiet,
      /** It is over and cleaned up: what arrives late may be revoked now. */
      done() {
        quiet();
        timers.clear(deadlineTimer);
        finished();
      },
    };
  }

  /**
   * Refuses when this node may not write the log (a replica, a store copied to another machine):
   * checked before a call touches anything, so such a node never closes a lease's access, marks
   * its record closed, or answers that a lease was handed back while its durable lease stays live.
   */
  async function writer(message: string): Promise<Refused | undefined> {
    const authority = await core.authority();
    if (authority.state === "coordinator") return undefined;
    return refuse("not_coordinator", message, {
      ...(authority.following ? { coordinator: authority.following.coordinator } : {}),
    });
  }

  /** A command the log didn't take, as the worker's refusal: passed on, never answered as done. */
  function unrecorded(error: string, what: string): Refused {
    if (error === "not-authority")
      return refuse("not_coordinator", `This node may not write the log, so ${what}.`);
    return refuse("unavailable", `The log can't take it now (${error}), so ${what}.`, {
      retryAfterMs: heartbeatMs,
    });
  }

  /** Whether the run still holds the lease's attempt under that lease (a branch's included). */
  function current(v: RunView | null, record: AccessRecord) {
    const cur = agentAttempt(v, record.stage);
    return !!cur && same(cur.stage, record.stage) && cur.lease?.leaseId === record.leaseId;
  }

  /** Why a lease isn't current any more, for `stale_fence`. */
  async function staleReason(record: AccessRecord): Promise<NonNullable<WorkerRefusal["reason"]>> {
    if (record.closed?.why === "released" || record.closed?.why === "failed") return "released";
    if (record.handingBack && !record.closed) return "released";
    if (record.closed?.why === "canceled") return "canceled";
    const leases = await records.attempt(record.runId, record.stage);
    if (leases.indexOf(record.leaseId) < leases.length - 1) return "reclaimed";
    const v = await engine.view(record.runId);
    if (!v || TERMINAL.has(v.status) || !agentAttempt(v, record.stage)) return "canceled";
    return "expired";
  }

  async function stale(record: AccessRecord | undefined, message: string): Promise<Refused> {
    if (!record) return refuse("stale_fence", message, { reason: "expired" });
    return refuse("stale_fence", message, { reason: await staleReason(record) });
  }

  /**
   * Renews a lease this dispatcher granted, for its worker, which takes its assignment up: the
   * `renewed` marker is written in the transaction that renews core's lease (P2-20 blocker 1), so
   * a replayed claim's cleanup, which checks the marker in a transaction of its own, sees either
   * the renewal or none of it. A lease closed or being handed back is refused (`refused`), and
   * left to whoever is closing it. Never past the attempt's hard cap (`renewCapped`).
   *
   * `pathsUntil`: the deadline the lease's path reservation is confirmed for (P2-F77, M2). It is
   * named to core as the lease's limit (P2-F81): an absolute time, applied in the renewal's own
   * transaction on the clock that transaction reads, and kept in core's row, so the lease gets
   * the TTL or the time to that deadline, whichever is less, however late the store runs the
   * renewal; and the deadline is kept in the lease's record in the same transaction. A lease is
   * never moved past paths nothing confirmed it holds. `lapsed`: that deadline has passed, and
   * nothing is renewed; a renewal the store runs after it finds the lease over (`stale-fence`).
   *
   * `expires`: the deadline the worker is given, core's own, which is within its reservation's.
   * `granted`: the time to it, the TTL or less (near the cap, or with a reservation confirmed
   * for less), which the renewal's answer names so the worker's own deadline stays within it.
   */
  async function takeUp(rec: AccessRecord, pathsUntil?: number) {
    if (pathsUntil !== undefined && pathsUntil <= clock())
      return { ok: false, error: "lapsed" } as const;
    const renewed = await core.leases.renew(
      rec.fence,
      ttl,
      async (tx) => {
        const r = await accessIn(tx, rec.leaseId);
        if (!r) return undefined;
        if (r.closed || r.handingBack) return "ended";
        // Later only, as core keeps the limit: a slower caller's older deadline moves nothing.
        const kept = pathsUntil === undefined || (r.reservationUntil ?? -1) >= pathsUntil;
        if (!r.renewed || !kept)
          await updateIn(tx, rec.leaseId, (x) => ({
            ...x,
            renewed: true,
            ...(kept ? {} : { reservationUntil: pathsUntil }),
          }));
        return undefined;
      },
      within(rec.cap, pathsUntil),
    );
    if (!renewed.ok) return renewed;
    const expires = renewed.lease.expires;
    const granted = Math.max(0, Math.min(ttl, expires - clock()));
    return { ...renewed, expires, granted };
  }

  /**
   * A replayed claim's cleanup, made conditional on the assignment still being unclaimed (P2-20
   * blocker 1): in one transaction under writer authority and the fence, the lease's record is
   * checked open and never renewed (`takeUp` writes that marker with its renewal), and marked
   * `handingBack`, which refuses every renewal and report from then on. `ours`: the cleanup may go
   * on; `taken`: a heartbeat or a report took the assignment up first, and nothing is touched;
   * `closed`: someone else is closing it; `stale`: the fence is gone; `not-authority`: this node
   * may not write the store.
   */
  async function takeBack(
    record: AccessRecord,
  ): Promise<"ours" | "taken" | "closed" | "stale" | "not-authority"> {
    const r = await confirmCapped(record.fence, record.cap, async (tx) => {
      const x = await accessIn(tx, record.leaseId);
      if (!x || x.closed) return "closed";
      if (x.renewed) return "taken";
      if (!x.handingBack)
        await updateIn(tx, record.leaseId, (y) => ({ ...y, handingBack: { at: clock() } }));
      return undefined;
    });
    if (r.ok) return "ours";
    if (r.error === "refused") return r.reason === "taken" ? "taken" : "closed";
    return r.error === "not-authority" ? "not-authority" : "stale";
  }

  // ── Access ─────────────────────────────────────────────────────────────────────────────────

  /**
   * Before an access operation of a handover (principle 5, P2-F27): writer authority and the
   * fence, checked in the transaction that records what the operation will open (`patch`: the
   * grant's id, ours and lease-scoped), so the node that may write the store can reconcile a
   * grant whose answer this node never saw. False: the handover ended (a lost authority ends it
   * so, and touches nothing).
   */
  async function before(
    h: Handover,
    record: AccessRecord,
    patch?: (r: AccessRecord) => AccessRecord,
  ): Promise<boolean> {
    const checked = await h.step(() =>
      confirmCapped(
        record.fence,
        record.cap,
        patch
          ? async (tx) => {
              await updateIn(tx, record.leaseId, patch);
              return undefined;
            }
          : undefined,
      ),
    );
    if (!checked) return false;
    if (!checked.value.ok) {
      h.end(checked.value.error === "not-authority" ? "authority" : "stale");
      return false;
    }
    return true;
  }

  /**
   * Opens the lease's access under its handover (R1e), each grant only under writer authority and
   * the fence, checked just before it is asked for (`before`). The model token's id and the
   * data-plane grant's are ours, scoped to the lease, and recorded in that check, so one whose
   * answer was lost is revoked too; so is the git session's (`gs:<leaseId>`, P2-20 blocker 5),
   * unless the proxy picks its own (Phase 1's), which is recorded under writer authority when it
   * answers. On a failure the caller closes the lease, which revokes what the
   * record names. Each grant lapses at the lease's expiry as it stands when that grant is opened
   * (the session one TTL later). Undefined: the handover ended first, and a grant that arrives
   * after that is recorded and revoked when it does, by the node that may write the store then
   * (`revokeLate`).
   */
  async function openAccess(
    record: AccessRecord,
    grant: WorkerGrant,
    h: Handover,
  ): Promise<Result<Confirmed> | undefined> {
    const { request, leaseId, cap } = record;
    const opened: Confirmed = {};
    const failed = (step: string, error: { code: string; message: string }) => ({
      ok: false as const,
      error: { code: error.code, message: `${step}: ${error.message}` },
    });
    try {
      if (access.git && (access.git.enabledFor?.(grant) ?? true)) {
        const g = access.git;
        // Ours, scoped to the lease, and recorded before the open (P2-20 blocker 5): a session
        // whose open answer is lost is closed by it.
        const id = gitSessionIdOf(leaseId);
        if (!(await before(h, record, (r) => ({ ...r, git: { sessionId: id, frozen: false } }))))
          return undefined;
        const step = await h.step(
          () =>
            g.proxy.open({
              id,
              runId: request.runId,
              stage: request.stage,
              repo: request.repo.slug,
              upstream: request.repo.cloneUrl,
              pushRefs: request.pushRef ? [request.pushRef] : [],
              credential: (signal) => g.credential(request.repo.slug, signal),
              expiresAt: Math.min(h.expires + ttl, cap),
              maxExpiresAt: cap,
              reach: g.reach(request, grant),
            }),
          (r) =>
            r.ok
              ? revokeLate(leaseId, "git", (x) => ({
                  ...x,
                  git: { sessionId: r.value.id, frozen: false },
                }))
              : undefined,
        );
        if (!step) return undefined;
        if (!step.value.ok) return failed("open the git session", step.value.error);
        const session = step.value.value;
        opened.git = session;
        // A proxy that picks its own id (Phase 1's): the session it opened is that one.
        if (session.id !== id) {
          const noted = await core.leases.under((tx) =>
            updateIn(tx, leaseId, (r) => ({ ...r, git: { sessionId: session.id, frozen: false } })),
          );
          if (!noted.ok) {
            h.end("authority");
            return undefined;
          }
        }
      }
      if (access.model) {
        const m = access.model;
        const id = `mt:${leaseId}`;
        if (!(await before(h, record, (r) => ({ ...r, model: { id } })))) return undefined;
        const step = await h.step(
          () =>
            m.mint({
              id,
              runId: request.runId,
              leaseId,
              stage: request.stage,
              expiresAt: Math.min(h.expires, cap),
              cap,
            }),
          // Whatever it answered: a mint that answered failed may have minted.
          () => revokeLate(leaseId, "model"),
        );
        if (!step) return undefined;
        if (!step.value.ok) return failed("mint the model token", step.value.error);
        const { token, expiresAt } = step.value.value;
        opened.model = { id, token, expiresAt };
      }
      if (grant.relay && access.dataPlane) {
        const plane = access.dataPlane;
        const id = `dp:${leaseId}`;
        if (!(await before(h, record, (r) => ({ ...r, dataPlane: { grantId: id } }))))
          return undefined;
        const expiresAt = Math.min(h.expires, cap);
        const git = opened.git;
        const model = opened.model;
        const step = await h.step(
          () =>
            plane.installGrant({
              id,
              peerId: grant.key,
              expiresAt,
              // Without it factory-net fixes the grant's expiry, and no renewal could move it.
              maxExpiresAt: cap,
              ...(git ? { gitSessionId: git.id } : {}),
              ...(model ? { modelToken: model.token } : {}),
            }),
          // Whatever it answered: an install that answered failed may have landed.
          () => revokeLate(leaseId, "dataPlane"),
        );
        if (!step) return undefined;
        if (!step.value.ok) return failed("install the data-plane grant", step.value.error);
        opened.dataPlane = { grantId: id, expiresAt };
      }
    } catch (error) {
      return failed("open the lease's access", {
        code: "access_failed",
        message: errorText(error),
      });
    }
    return ok(opened);
  }

  /**
   * Moves each grant of a lease in handover that lags the lease as it stands (`h.expires`) to it
   * (the session one TTL later), within the cap (R1e), and the broker's deadline with them: every
   * move must be confirmed, or nothing is handed out, and what each grant was moved to is what
   * the assignment names. The broker says what it did (P2-F27): `renewed` with the deadline in
   * force, which counts in the time left; `no_token` when it holds none for the lease yet, which
   * the handover may pass; `ended` fails it. A grant whose adapter can't move it keeps the expiry
   * it was opened with. The lease's path reservation is checked with them (P2-F77, M2; P2-F81):
   * core holds the lease to the deadline its paths are confirmed for, so the lease never stands
   * past them, and a fresh claim's last renewal renewed them first: unless that heartbeat was
   * confirmed, nothing is handed out. The caller checked writer authority just before
   * (principle 5). Undefined: the handover ended.
   */
  async function follow(
    h: Handover,
    record: AccessRecord,
    c: Confirmed,
  ): Promise<Result<Confirmed> | undefined> {
    const until = Math.min(h.expires, record.cap);
    const session = Math.min(h.expires + ttl, record.cap);
    const next: Confirmed = { ...c };
    const moves: (() => Promise<string | undefined>)[] = [];
    const { git, model, dataPlane: plane, broker } = access;
    const s = c.git;
    const extend = git?.proxy.extend?.bind(git.proxy);
    if (s && s.expiresAt < session && extend)
      moves.push(async () => {
        const r = await extend(s.id, session);
        if (!r.ok) return `the git session: ${r.error.message}`;
        next.git = { ...s, expiresAt: r.value.expiresAt };
        return undefined;
      });
    const token = c.model;
    const renewToken = model?.renew?.bind(model);
    if (token && token.expiresAt < until && renewToken)
      moves.push(async () => {
        const r = await renewToken(token.id, until);
        if (!r.ok) return `the model token: ${r.error.message}`;
        next.model = { ...token, expiresAt: until };
        return undefined;
      });
    const dp = c.dataPlane;
    if (dp && dp.expiresAt < until && plane)
      moves.push(async () => {
        const r = await plane.renewGrant(dp.grantId, until);
        if (!r.ok) return `the data-plane grant: ${r.error.message}`;
        next.dataPlane = { ...dp, expiresAt: until };
        return undefined;
      });
    if (broker)
      moves.push(async () => {
        // The broker counts in epoch seconds: the deadline asked for is never past the lease's.
        const r = await broker.renewLease(record.runId, record.leaseId, Math.floor(until / 1000));
        if (r?.status === "no_token") {
          delete next.broker;
          return undefined;
        }
        if (r?.status === "renewed" && Number.isSafeInteger(r.expiresAt)) {
          next.broker = { expiresAt: r.expiresAt * 1000 };
          return undefined;
        }
        return r?.status === "ended"
          ? "the broker's lease has ended"
          : "the broker's lease deadline wasn't moved";
      });
    // Its path reservation (P2-F77, M2; P2-F81): the handover's last renewal renewed it before
    // the lease, and nothing is handed out on paths that heartbeat didn't confirm. A replayed
    // claim renews nothing: its lease stands where core's limit left it, within its paths.
    if (record.reservation) {
      if (h.pathsKept)
        next.paths = { expiresAt: Math.max(c.paths?.expiresAt ?? 0, h.pathsUntil ?? 0) };
      else moves.push(async () => "the path reservation wasn't renewed");
    }
    const results = await Promise.all(
      moves.map((move) =>
        h.step(async () => {
          try {
            return await move();
          } catch (error) {
            return errorText(error);
          }
        }),
      ),
    );
    if (results.some((r) => r === undefined)) return undefined;
    const failures = results.flatMap((r) => (r?.value === undefined ? [] : [r.value]));
    if (failures.length > 0)
      return {
        ok: false,
        error: { code: "access_failed", message: failures.join("; ") },
      };
    return ok(next);
  }

  /**
   * Moves every grant of a renewed lease later, within the cap, right after the renewal that
   * checked writer authority. Failures are reported only.
   */
  async function extendAccess(record: AccessRecord, expiresAt: number) {
    const until = Math.min(expiresAt, record.cap);
    const steps: Promise<unknown>[] = [];
    if (record.git && access.git?.proxy.extend)
      steps.push(
        access.git.proxy.extend(record.git.sessionId, Math.min(expiresAt + ttl, record.cap)),
      );
    if (record.dataPlane && access.dataPlane)
      steps.push(access.dataPlane.renewGrant(record.dataPlane.grantId, until));
    if (record.model && access.model?.renew) steps.push(access.model.renew(record.model.id, until));
    const broker = access.broker;
    if (broker)
      steps.push(
        Promise.resolve()
          .then(() => broker.renewLease(record.runId, record.leaseId, Math.floor(until / 1000)))
          .then((r) =>
            r?.status === "ended"
              ? { ok: false, error: { code: "ended", message: "the broker's lease has ended" } }
              : undefined,
          ),
      );
    for (const r of await Promise.allSettled(steps)) {
      if (r.status === "rejected") onError(r.reason);
      else if (r.value && typeof r.value === "object" && "ok" in r.value && r.value.ok === false)
        onError(
          new Error(`${record.leaseId}: a grant wasn't extended: ${JSON.stringify(r.value)}`),
        );
    }
  }

  /**
   * A revocation's answer that doesn't confirm it: a refusal (`not_found`: it is gone already),
   * or the broker's count of upstream revocations that failed (`RevocationResult.failed`; it keeps
   * those tokens and retries them when asked again). Tokens whose upstream can't revoke at all
   * (`pending` beyond `failed`) lapse on their own: asking again wouldn't revoke them.
   */
  const unconfirmed = (value: unknown) => {
    if (!value || typeof value !== "object") return false;
    if ("ok" in value && value.ok === false)
      return (value as { error?: { code?: unknown } }).error?.code !== "not_found";
    const failed = (value as { failed?: unknown }).failed;
    return typeof failed === "number" && failed > 0;
  };

  /** The broker's own word on when its failed tokens lapse (epoch seconds), in ms. */
  const brokerLapse = (value: unknown) => {
    const until = (value as { pendingUntil?: unknown } | undefined)?.pendingUntil;
    return typeof until === "number" && Number.isFinite(until) ? until * 1000 : undefined;
  };

  /**
   * A revocation that reached every token it could, with tokens left that no upstream can revoke
   * (`failed: 0, pending: n > 0`) and a time they lapse that hasn't come: kept as an expiry-only
   * entry until then (R1e). Undefined: nothing is left.
   */
  const lapsingUntil = (value: unknown) => {
    const v = value as { failed?: unknown; pending?: unknown } | undefined;
    if (!v || typeof v !== "object" || v.failed !== 0) return undefined;
    if (typeof v.pending !== "number" || v.pending <= 0) return undefined;
    const until = brokerLapse(value);
    return until !== undefined && until > clock() ? until : undefined;
  };

  /** The grants a lease holds, whatever adapters this process was started with. */
  function holds(record: AccessRecord): GrantKind[] {
    const kinds: GrantKind[] = [];
    if (record.git) kinds.push("git");
    if (record.model) kinds.push("model");
    if (record.dataPlane) kinds.push("dataPlane");
    if (record.broker ?? access.broker !== undefined) kinds.push("broker");
    return kinds;
  }

  /** How to revoke one grant here; undefined: this process has no adapter for it (yet). */
  function revocation(record: AccessRecord, kind: GrantKind): (() => Promise<unknown>) | undefined {
    const { git, model, dataPlane: plane, broker } = access;
    switch (kind) {
      case "git": {
        const id = record.git?.sessionId;
        return git && id !== undefined ? () => git.proxy.close(id) : undefined;
      }
      case "model": {
        const id = record.model?.id;
        return model && id !== undefined ? () => model.revoke(id) : undefined;
      }
      case "dataPlane": {
        const id = record.dataPlane?.grantId;
        return plane && id !== undefined ? () => plane.revokeGrant(id) : undefined;
      }
      case "broker":
        return broker ? () => broker.revokeLease(record.runId, record.leaseId) : undefined;
    }
  }

  /**
   * A revocation's result: the grants it `tried`, those whose revocation isn't confirmed
   * (`kinds`), the broker's word on when their tokens lapse, and the grants revoked as far as they
   * can be whose tokens left lapse on their own (`lapsing`, R1e).
   */
  type Pending = {
    tried: GrantKind[];
    kinds: GrantKind[];
    lapses: Partial<Record<GrantKind, number>>;
    lapsing: Partial<Record<GrantKind, number>>;
  };

  const flight = (leaseId: string, kind: GrantKind) => JSON.stringify([leaseId, kind]);
  /** Whether a revocation of the lease's grant is in flight in this process. */
  const flying = (leaseId: string, kind: GrantKind) =>
    (revoking.get(flight(leaseId, kind)) ?? 0) > 0;
  const take = (leaseId: string, kind: GrantKind) => {
    const key = flight(leaseId, kind);
    revoking.set(key, (revoking.get(key) ?? 0) + 1);
  };
  const land = (leaseId: string, kind: GrantKind) => {
    const key = flight(leaseId, kind);
    const n = (revoking.get(key) ?? 1) - 1;
    if (n > 0) revoking.set(key, n);
    else revoking.delete(key);
  };

  /**
   * Revokes one grant of the lease by its own adapter, and says what it leaves owed: a
   * revocation that failed, or one this process has no adapter for (a restart without the data
   * plane, say). Each lapses on its own clock anyway, but until then it is kept and retried, by
   * its own adapter only (H7, R1c).
   */
  async function revokeOne(record: AccessRecord, kind: GrantKind): Promise<Pending> {
    const pending: Pending = { tried: [kind], kinds: [], lapses: {}, lapsing: {} };
    const step = revocation(record, kind);
    if (!step) {
      pending.kinds.push(kind);
      return pending;
    }
    try {
      const value = await step();
      if (unconfirmed(value)) {
        onError(new Error(`${record.leaseId}: ${kind} wasn't revoked: ${JSON.stringify(value)}`));
        pending.kinds.push(kind);
        const lapse = kind === "broker" ? brokerLapse(value) : undefined;
        if (lapse !== undefined) pending.lapses[kind] = lapse;
      } else {
        const until = kind === "broker" ? lapsingUntil(value) : undefined;
        if (until !== undefined) pending.lapsing[kind] = until;
      }
    } catch (error) {
      onError(error);
      pending.kinds.push(kind);
    }
    return pending;
  }

  /**
   * Revokes each of `kinds`, each settling its own debt on the lease's record, under writer
   * authority, as its adapter answers (principle 3, P2-F27): one that stalls holds back none of
   * the others. `held`: the caller already counts these revocations in flight.
   */
  function revokeEach(record: AccessRecord, kinds: readonly GrantKind[], held = false) {
    return Promise.all(
      kinds.map(async (kind) => {
        if (!held) take(record.leaseId, kind);
        try {
          const pending = await revokeOne(record, kind);
          await core.leases.under((tx) => updateIn(tx, record.leaseId, (r) => owe(r, pending)));
        } finally {
          land(record.leaseId, kind);
        }
      }),
    ).then(() => undefined);
  }

  /**
   * Waits for adapter work at most one heartbeat (principle 3): a worker's answer and the sweep
   * never wait longer on a stalled adapter. `until`: the monotonic deadline the wait ends at, one
   * heartbeat from now by default; the sweep passes the one it took when it began, so all of its
   * closes and retries share one heartbeat (P2-F38, M1). What is still in flight then settles its
   * own debt when it answers, and the sweep retries what it leaves owed.
   */
  function awhile(work: Promise<unknown>, until = mono() + heartbeatMs): Promise<void> {
    const left = Math.ceil(until - mono());
    if (left <= 0) {
      void work.catch(onError);
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const timer = timers.set(resolve, left);
      void work.catch(onError).finally(() => {
        timers.clear(timer);
        resolve();
      });
    });
  }

  /**
   * `r` as it owes now (R1e): what it owed, less the grants just tried, plus those whose
   * revocation `pending` didn't confirm, each with the broker's word on when it lapses; and the
   * grants whose tokens left lapse on their own, each kept until its time (a grant just tried
   * keeps only what this revocation said). Another grant's debt, added meanwhile (one that arrived
   * after its handover ended), is never dropped.
   */
  function owe(r: AccessRecord, pending: Pending): AccessRecord {
    const { unrevoked: _u, lapses: _l, lapsing: _g, ...rest } = r;
    const now = clock();
    const kinds = [
      ...new Set([
        ...(r.unrevoked ?? []).filter((k) => !pending.tried.includes(k)),
        ...pending.kinds,
      ]),
    ];
    const lapses: Partial<Record<GrantKind, number>> = {};
    for (const kind of kinds) {
      const until = Math.max(r.lapses?.[kind] ?? 0, pending.lapses[kind] ?? 0);
      if (until > 0) lapses[kind] = until;
    }
    const lapsing: Partial<Record<GrantKind, number>> = {};
    for (const kind of GRANT_KINDS) {
      if (kinds.includes(kind)) continue;
      const until = pending.tried.includes(kind)
        ? pending.lapsing[kind]
        : Math.max(r.lapsing?.[kind] ?? 0, pending.lapsing[kind] ?? 0);
      if (until !== undefined && until > now) lapsing[kind] = until;
    }
    return {
      ...rest,
      ...(kinds.length > 0 ? { unrevoked: kinds } : {}),
      ...(Object.keys(lapses).length > 0 ? { lapses } : {}),
      ...(Object.keys(lapsing).length > 0 ? { lapsing } : {}),
    };
  }

  /**
   * When a pending grant has lapsed on its own clock: past the hard cap and the session's one TTL
   * after it, or the later time its adapter gave. Never the broker's on the cap alone (R1a-H7,
   * R1c-H3): its upstream tokens keep their own expiry, past the lease's cap, so a broker
   * revocation is owed until the broker confirms it, or gave the time its tokens lapse
   * (`pendingUntil`) and that time has come. A broker absent at the close is asked when it is back.
   */
  const lapsed = (r: AccessRecord, kind: GrantKind, now: number) => {
    const until = r.lapses?.[kind];
    if (kind === "broker") return until !== undefined && now >= until;
    return now >= Math.max(r.cap + ttl, until ?? 0);
  };

  /**
   * A grant that arrived after its handover ended (R1e): recorded on the lease (`patch`), by the
   * node that may write the store at that moment (principle 5: writer authority checked now, in
   * the transaction that records it, never taken from why the handover ended). The release state
   * is read in that transaction too (P2-20 blocker 8): only a lease whose cleanup has begun (its
   * record closed, its release recorded, or its fence gone) has the grant owed and revoked on
   * arrival. A release the log refused (its clock ahead, R1f-M2) left the lease standing, so its
   * late grant is only noted, and goes with the lease's other grants when the lease is closed (the
   * sweep, once it runs out). Owed to the sweep if the revocation isn't confirmed.
   */
  async function revokeLate(
    leaseId: string,
    kind: GrantKind,
    patch: (r: AccessRecord) => AccessRecord = (r) => r,
  ) {
    take(leaseId, kind);
    try {
      const noted = await core.leases.under(async (tx) => {
        const r = await accessIn(tx, leaseId);
        if (!r) return undefined;
        const over =
          r.closed !== undefined ||
          (await releasedIn(tx, leaseId)) ||
          !(await leaseState(tx, r.fence, clock())).live;
        const next = await updateIn(tx, leaseId, (x) => {
          const y = patch(x);
          return over ? { ...y, unrevoked: [...new Set([...(y.unrevoked ?? []), kind])] } : y;
        });
        return over ? next : undefined;
      });
      if (!noted.ok || !noted.value) return;
      const pending = await revokeOne(noted.value, kind);
      await core.leases.under((tx) => updateIn(tx, leaseId, (r) => owe(r, pending)));
    } finally {
      land(leaseId, kind);
    }
  }

  /**
   * Retries the revocations not yet confirmed, each by its own adapter, and none still in flight
   * here (P2-F27). A grant this process has no adapter for stays pending; one that has lapsed on
   * its own clock is dropped, since nothing is left to revoke. An expiry-only entry is never asked
   * again, and goes at its time (R1e). A live lease's close that still owes its head (a restart, a
   * stalled freeze: P2-20 blockers 3 and 7) is resumed (`finish`), and its session revoked only
   * after it. Returns the adapters' work, which the sweep waits for with its own (M1).
   */
  async function retryRevocations(): Promise<Promise<unknown>[]> {
    const work: Promise<unknown>[] = [];
    for (const rec of await records.unrevoked()) {
      const now = clock();
      const owed = (rec.unrevoked ?? []).filter(
        (kind) => !flying(rec.leaseId, kind) && !(rec.closing && kind === "git"),
      );
      const gone = owed.filter((kind) => lapsed(rec, kind, now));
      const due = owed.filter((kind) => !lapsed(rec, kind, now));
      // The lapsed ones go, with the expiry-only entries whose time has come; and writer
      // authority is checked just before the adapters are asked (principle 5).
      const checked = await core.leases.under((tx) =>
        updateIn(tx, rec.leaseId, (r) =>
          owe(r, { tried: gone, kinds: [], lapses: {}, lapsing: {} }),
        ),
      );
      if (!checked.ok) break;
      if (due.length > 0) work.push(revokeEach(rec, due));
      if (rec.closing) work.push(finish(rec));
    }
    return work;
  }

  /**
   * Reads the lease's evidence: freezes its session (no push lands after it) and keeps its push
   * records, with what they are worth: `frozen` only when the proxy froze the session, `complete`
   * only when the proxy kept every record (factory-net keeps 256 per session and then appends one
   * marked `record_limit`, so a later push could be missing and an older head look like the last
   * one; a proxy that answers more is cut to `PUSH_RECORDS` and marked so, `boundedPushes`). Not
   * read: `gone` when the proxy no longer knows the session (nothing is left to read), otherwise
   * it didn't answer or refused, and may answer later.
   */
  async function evidenceOf(
    record: AccessRecord,
  ): Promise<
    { ok: true; value: Evidence | undefined } | { ok: false; gone: boolean; message: string }
  > {
    const proxy = access.git?.proxy;
    if (!record.git || !proxy) return ok(undefined);
    const sessionId = record.git.sessionId;
    const failed = (what: string, error: { code: string; message: string }) => ({
      ok: false as const,
      gone: error.code === "not_found",
      message: `can't ${what}: ${error.message}`,
    });
    try {
      let frozen = record.git.frozen;
      if (!frozen && proxy.freeze) {
        const done = await proxy.freeze(sessionId);
        if (!done.ok) return failed("freeze the git session", done.error);
        frozen = true;
        await records.update(record.leaseId, (r) =>
          r.git ? { ...r, git: { ...r.git, frozen: true } } : r,
        );
      }
      const read = await proxy.pushes(sessionId);
      if (!read.ok) return failed("read the push records", read.error);
      const pushes = boundedPushes(read.value);
      const complete = !pushes.some(omitted);
      const at = clock();
      // Kept with what it proves (P2-F38, H5): the session it was read from, whether that session
      // was frozen first, and whether every record is there, so a close resumed after a restart
      // takes its head from it even when factory-net no longer has the session.
      await records.update(record.leaseId, (r) => ({
        ...r,
        snapshot: { pushes, at, sessionId, frozen, complete },
      }));
      return ok({ pushes, frozen, complete });
    } catch (error) {
      return failed("read the git session", { code: "access_failed", message: errorText(error) });
    }
  }

  /** The lease's evidence before a report is checked; a proxy that can't answer now is `unavailable`. */
  async function freezeAndSnapshot(
    record: AccessRecord,
  ): Promise<Result<Evidence | undefined, WorkerRefusal>> {
    const read = await evidenceOf(record);
    if (read.ok) return read;
    return refuse("unavailable", read.message, { retryAfterMs: heartbeatMs });
  }

  /**
   * The evidence the lease's record already holds, when it can stand for the session's (P2-F38,
   * H5): a snapshot read from the lease's own session after that session was frozen, so no push
   * landed after it. Its completeness is what was kept with it, and the records it holds must
   * still show it: a snapshot cut at `PUSH_RECORDS` is incomplete wherever it is read from.
   * Undefined: none kept so (none yet, one read before the freeze, or one of a record from before
   * P2-F38, which kept no proof): the proxy is asked.
   */
  function kept(record: AccessRecord): Evidence | undefined {
    const snapshot = record.snapshot;
    if (snapshot?.frozen !== true || !record.git || snapshot.sessionId !== record.git.sessionId)
      return undefined;
    const complete = snapshot.complete === true && !snapshot.pushes.some(omitted);
    return { pushes: snapshot.pushes, frozen: true, complete };
  }

  /**
   * A live lease's last head (R1a-H7, P2-20 blocker 3, P2-F38 H5). The evidence is the frozen
   * snapshot the record already keeps (`kept`), or else the session is frozen and snapshotted
   * now. Its last accepted push becomes the run's head only if the evidence is frozen and
   * complete, and only under the live fence, in one transaction with writer authority, the fence
   * (core's `confirm`, within the hard cap) and the close's own step marked done (`headAt`), so a
   * close resumed after it never takes it again: a slow freeze can outlast the lease, and a lease
   * granted after it may have accepted a head of its own meanwhile. And only for a hand-back: the
   * log committed the lease's `lease.released` with its release (`release:<leaseId>`, read in
   * that transaction), so the attempt is offered again and resumes on the head (a release, or a
   * sweep that resumes one a restart interrupted). A lease whose attempt ended without one (a
   * cancel) makes no head (R3f M1), even when its worker hands it back at shutdown afterwards: that
   * release's receipt commits no transition (R3h M1). Its report would have been refused, so its
   * pushes are only the evidence its record keeps (the frozen snapshot, which a close resumed
   * after a restart reads), never the run's or a branch's accepted head. `retry`: the evidence
   * couldn't be read now (the proxy didn't answer, or this process has no git adapter), so the
   * step stays owed while the fence is live (P2-20 blocker 3); `done`: the head was taken, there
   * is none to take, or the fence is gone and none may be; `not-authority`: this node may not
   * write the store.
   */
  async function takeHead(record: AccessRecord): Promise<"done" | "retry" | "not-authority"> {
    const ref = record.request.pushRef;
    if (!ref || !record.git || record.closing?.headAt !== undefined) return "done";
    let evidence = kept(record);
    if (!evidence) {
      if (!access.git) return "retry";
      const read = await evidenceOf(record);
      if (!read.ok) {
        if (!read.gone)
          onError(new Error(`${record.leaseId}: the head wasn't taken: ${read.message}`));
        return read.gone ? "done" : "retry";
      }
      evidence = read.value;
    }
    const push = evidence && trustworthy(evidence) ? lastPush(evidence.pushes, ref) : undefined;
    const sessionId = record.git.sessionId;
    const taken = await confirmCapped(record.fence, record.cap, async (tx) => {
      const r = await accessIn(tx, record.leaseId);
      // Finished meanwhile (another process resumed it): its head is taken or dropped already.
      if (!r?.closing || r.closing.headAt !== undefined) return "finished";
      if (push && (await handedBackIn(tx, record.leaseId)))
        await acceptHeadIn(tx, {
          runId: record.runId,
          ref: push.ref,
          sha: push.newSha,
          leaseId: record.leaseId,
          sessionId,
          push,
        });
      await updateIn(tx, record.leaseId, (x) =>
        x.closing ? { ...x, closing: { ...x.closing, headAt: clock() } } : x,
      );
      return undefined;
    });
    return !taken.ok && taken.error === "not-authority" ? "not-authority" : "done";
  }

  /**
   * The rest of a live lease's close, after its record was marked closed with the step owed
   * (`closing`, P2-20 blockers 3 and 7): its head, under the live fence (`takeHead`); then core's
   * lease released, when the close releases it; then the step cleared, and only then the session
   * revoked. A head that can't be read yet leaves the step owed, while the fence is live, for the
   * next sweep; once the lease has ended the head can't be accepted any more, and the rest goes on
   * without it. One at a time per lease in this process, except that a step still in flight (a
   * stalled freeze) is waited for only while the fence is live. Callers wait for it at most one
   * heartbeat (`awhile`).
   */
  function finish(rec: AccessRecord): Promise<"closed" | "not-authority"> {
    const running = finishing.get(rec.leaseId);
    if (running)
      return live(rec.fence).then((state) => (state.live ? running : finishAgain(rec.leaseId)));
    return finishAgain(rec.leaseId);
  }

  function finishAgain(leaseId: string): Promise<"closed" | "not-authority"> {
    const run: Promise<"closed" | "not-authority"> = finishClose(leaseId)
      .catch((error: unknown) => {
        onError(error);
        return "closed" as const;
      })
      .finally(() => {
        if (finishing.get(leaseId) === run) finishing.delete(leaseId);
      });
    finishing.set(leaseId, run);
    return run;
  }

  async function finishClose(leaseId: string): Promise<"closed" | "not-authority"> {
    const rec = await records.get(leaseId);
    const step = rec?.closing;
    if (!rec || !step) return "closed";
    if ((await live(rec.fence)).live) {
      const head = await takeHead(rec);
      if (head === "not-authority") return "not-authority";
      if (head === "retry") return "closed";
    }
    if (step.release) {
      const given = await core.leases.release(rec.fence);
      if (!given.ok && given.error === "not-authority") return "not-authority";
      if (given.ok) kick();
    }
    const done = await core.leases.under((tx) =>
      updateIn(tx, leaseId, ({ closing: _done, ...r }) => r),
    );
    if (!done.ok) return "not-authority";
    const now = done.value;
    if (now?.unrevoked?.includes("git") && !flying(leaseId, "git")) await revokeEach(now, ["git"]);
    return "closed";
  }

  /**
   * How a lease is closed. `live`: it was live, so its head is taken before its session goes
   * (`finish`); an ended lease's pushes never count. `release`: core's lease is released too
   * (after the head), so the attempt is offered again. `freed`: runs once the record is closed,
   * before any adapter is asked (a claim's pool slot). `into`: the adapters' work goes there
   * instead of being waited for (the sweep waits for all of its own at once).
   */
  type Closing = {
    live?: boolean;
    release?: boolean;
    freed?: () => void;
    into?: Promise<unknown>[];
  };

  /**
   * Closes a lease's access (principle 3, P2-F27). The record is marked closed first, owing every
   * grant it holds, under writer authority, before any adapter is asked: a pool's count, a
   * reservation and the sweep never wait on one. A live lease with a session to push to is marked
   * owing its head too (`closing`, P2-20 blocker 3), in that transaction, so a restart can't lose
   * it: the head, then core's lease (`release`), then the session go in `finish`, which the next
   * sweep resumes. Each other grant's revocation goes at once (and, with no head owed, core's lease
   * is released at once), each settling its own debt as its adapter answers. This waits at most
   * one heartbeat for all of it, a stalled freeze included (blocker 7), and the sweep retries what
   * is left owed. Closed once, its first reason kept: closing it again revokes what it still owes,
   * and resumes a head still owed. `not-authority`: this node may not write the store, and touched
   * nothing (a release it may not make leaves the revocations to the node that may).
   */
  async function close(
    record: AccessRecord,
    why: NonNullable<AccessRecord["closed"]>["why"],
    how: Closing = {},
  ): Promise<"closed" | "not-authority"> {
    const { leaseId } = record;
    // Counted in flight before the record names them, so the sweep never revokes one between the
    // mark and its revocation here; those another close is revoking are left to it.
    const busy = GRANT_KINDS.filter((kind) => flying(leaseId, kind));
    for (const kind of GRANT_KINDS) take(leaseId, kind);
    let held: GrantKind[] = [...GRANT_KINDS];
    const drop = (kinds: readonly GrantKind[]) => {
      for (const kind of kinds) if (held.includes(kind)) land(leaseId, kind);
      held = held.filter((kind) => !kinds.includes(kind));
    };
    let first = false;
    try {
      const marked = await core.leases.under((tx) =>
        updateIn(tx, leaseId, (r) => {
          if (r.closed) return r;
          first = true;
          const debt = [...new Set([...(r.unrevoked ?? []), ...holds(r)])];
          const head = how.live === true && r.git !== undefined && r.request.pushRef !== undefined;
          return {
            ...r,
            ...(debt.length > 0 ? { unrevoked: debt } : {}),
            closed: { at: clock(), why },
            ...(head ? { closing: { release: how.release === true } } : {}),
          };
        }),
      );
      if (!marked.ok) return "not-authority";
      forgetReply(record);
      handedOut.delete(leaseId);
      // The lease is over, however it ended: so is its live stream (ADR-0020 §5).
      options.sessions?.end(leaseId);
      how.freed?.();
      const rec = marked.value;
      const owed = (rec?.unrevoked ?? []).filter((kind) => !busy.includes(kind));
      drop(GRANT_KINDS.filter((kind) => !owed.includes(kind)));
      const work: Promise<unknown>[] = [];
      let finished: "closed" | "not-authority" | undefined;
      // Its paths are free with the lease (P2-40b): once, by the close that ended it.
      if (first && rec?.reservation) work.push(releasePaths(rec.reservation, why));
      // The session waits for the head (in `finish`); the others go at once.
      const now = rec?.closing ? owed.filter((kind) => kind !== "git") : owed;
      if (rec?.closing) drop(["git"]);
      if (rec && now.length > 0) {
        // Each lands as its own revocation settles.
        held = held.filter((kind) => !now.includes(kind));
        work.push(revokeEach(rec, now, true));
      }
      if (rec?.closing)
        work.push(
          finish(rec).then((outcome) => {
            finished = outcome;
          }),
        );
      else if (how.release) {
        const given = await core.leases.release(record.fence);
        if (!given.ok && given.error === "not-authority") return "not-authority";
        kick();
      }
      const adapters = Promise.all(work).then(() => undefined);
      if (how.into) how.into.push(adapters);
      else await awhile(adapters);
      return finished === "not-authority" ? "not-authority" : "closed";
    } finally {
      drop(held);
    }
  }

  /** The run's accepted head for `ref`: a recorded report's, or a live lease's close. */
  function acceptedHead(runId: string, ref: string) {
    return records.head(
      runId,
      ref,
      async (leaseId) => (await core.receipt(`outcome:${leaseId}`)) !== undefined,
    );
  }

  // ── Claims ─────────────────────────────────────────────────────────────────────────────────

  type MatchingGrant = Pick<WorkerGrant, "pools" | "tags" | "trusted">;

  function offeredPools(hello: WorkerHello, grant: MatchingGrant) {
    const offered = Array.isArray(hello.pools) ? hello.pools : [];
    return grant.pools === "*" ? offered : offered.filter((p) => grant.pools.includes(p));
  }

  /**
   * Whether `pool` is one this worker may serve now: the pools it was welcomed for, intersected
   * with the grant the transport proved for this very call (H8), so a pool removed from its grant
   * after hello is never claimed from. An MCP attempt also needs a worker whose hello says `mcp`,
   * or the local worker (`LOCAL_GRANT`, the only trusted grant: it shares the coordinator's
   * process and so its MCP bindings). And MCP runs only in a Docker sandbox behind the egress
   * gateway (P2-R3d M6): the pool must offer Docker, and so must the worker. A worker's `mcp`
   * says its Docker front started; a machine offering SSH as well never runs MCP over SSH.
   */
  function mismatch(
    grant: MatchingGrant,
    said: { hello: WorkerHello; pools: readonly string[] },
    pool: ReturnType<typeof agentPool>,
  ): string | undefined {
    const pools = said.pools;
    if (!pools.includes("*") && !pools.includes(pool.name))
      return `Worker does not offer pool ${pool.name}.`;
    if (grant.pools !== "*" && !grant.pools.includes(pool.name))
      return `Worker grant does not include pool ${pool.name}.`;
    const tags = pool.spec?.worker_tags ?? [];
    if (grant.tags !== "*" && !tags.every((t) => grant.tags.includes(t)))
      return `Pool ${pool.name} requires worker tags: ${tags.join(", ")}.`;
    const providers = said.hello.providers;
    if (
      !providers.includes("*") &&
      !(pool.spec?.providers ?? []).some((p) => providers.includes(p.type))
    )
      return `Pool ${pool.name} needs a provider in common with the worker (${providers.join(", ")}).`;
    const harnesses = said.hello.harnesses;
    if (!harnesses.includes("*") && !harnesses.includes(pool.harness))
      return `Worker does not offer harness ${pool.harness}.`;
    if (!pool.mcp) return;
    // An attempt whose profile names MCP servers (Wave 3b): only a worker whose sandboxes reach
    // the coordinator's MCP gateway, as its hello says, or the coordinator's own local worker,
    // and only through Docker, in a pool and on a worker that both offer it (P2-R3d M6).
    const docker = providers.includes("*") || providers.includes(MCP_PROVIDER);
    if (!(poolRunsMcp(pool.spec) && docker && (said.hello.mcp === true || grant.trusted)))
      return "The stage profile names MCP servers and requires an MCP-enabled Docker worker.";
  }

  function fits(
    grant: WorkerGrant,
    said: { hello: WorkerHello; pools: readonly string[] },
    pool: ReturnType<typeof agentPool>,
  ) {
    return mismatch(grant, said, pool) === undefined;
  }

  /** Check the current attempts (including a pinned pool), or the next agent stage while
   * waiting. A hold is rechecked against the actual attempts as the run advances. */
  async function ineligibleFor(view: RunView, grant: MatchingGrant, hello: WorkerHello) {
    if (!(await engine.loadConfig(view.configDigest))) return "Run configuration is unavailable.";
    const said = { hello, pools: offeredPools(hello, grant) };
    const attempts = agentAttempts(view);
    if (attempts.length === 0) {
      const stages = engine.config(view.configDigest)?.definition.spec.stages ?? [];
      const current = ("stage" in view.current && view.current.stage?.id) || view.cursor;
      const start = Math.max(
        0,
        stages.findIndex((s) => s.id === current),
      );
      const stage = stages.slice(start).find((s) => s.kind === "agent" || s.kind === "fanout");
      if (!stage) return "The run has no remaining agent stage.";
      attempts.push({
        kind: "agent",
        phase: "ready",
        stage: {
          id: stage.id,
          attempt: 1,
          ...(stage.kind === "fanout" && { branch: "b1" }),
        },
      });
    }
    for (const attempt of attempts) {
      const reason = mismatch(grant, said, agentPool(engine, view, attempt));
      if (reason) return reason;
    }
  }

  /** Leases open per pool, with the grants in progress that have no record yet. */
  async function openPerPool() {
    const counts = new Map<string, number>();
    const open = await records.open();
    const recorded = new Set(open.map((r) => slotOf(r.runId, r.stage)));
    for (const r of open) counts.set(r.pool, (counts.get(r.pool) ?? 0) + 1);
    for (const [slot, { pool }] of granting)
      if (!recorded.has(slot)) counts.set(pool, (counts.get(pool) ?? 0) + 1);
    return counts;
  }

  /**
   * Admission, one at a time: the pool's count is read and its slot reserved (`granting`) with no
   * other admission between the two (H5), so two claims never both take a pool's last slot. The
   * slot stays reserved until the grant's record counts it, and is released if the grant fails.
   */
  let admitting: Promise<unknown> = Promise.resolve();
  function reserve(
    key: string,
    pool: ReturnType<typeof agentPool>,
  ): Promise<(() => void) | undefined> {
    const run = admitting.then(async () => {
      if (granting.has(key)) return undefined;
      if (pool.limit !== undefined && ((await openPerPool()).get(pool.name) ?? 0) >= pool.limit)
        return undefined;
      const slot = { pool: pool.name };
      granting.set(key, slot);
      // Released once, by this reservation only: a later one for the attempt is never dropped.
      return () => {
        if (granting.get(key) === slot) granting.delete(key);
      };
    });
    admitting = run.catch(() => {});
    return run;
  }

  /**
   * The worker's grant as it stands now (H8): asked again through the transport (`GrantCheck`).
   * Only a worker that isn't behind the relay (this process's own, a Unix socket's: the grant is
   * the listener's configuration) may be admitted without one, and keeps the grant its call
   * proved. A tailnet peer's grant is the directory's, which changes with no call of its own, so
   * without a check its claims are refused, never assigned under a cached grant (R1a-H8).
   */
  async function grantNow(worker: NodeId): Promise<Result<WorkerGrant, WorkerRefusal>> {
    const admitted = grants.get(worker);
    if (!admitted) return refuse("not_allowed", `${worker} holds no worker grant here.`);
    const { check } = admitted;
    if (!check) {
      if (!admitted.grant.relay) return ok(admitted.grant);
      return refuse(
        "not_allowed",
        `${worker} reaches this coordinator over the tailnet, and its grant can't be proved again here, so it is assigned nothing.`,
      );
    }
    let now: WorkerGrant | undefined | "unavailable";
    try {
      now = await check.ask(check.proof);
    } catch (error) {
      onError(error);
      now = "unavailable";
    }
    if (now === "unavailable")
      return refuse("unavailable", `${worker}'s grant can't be checked now.`, {
        retryAfterMs: heartbeatMs,
      });
    if (now === undefined)
      return refuse("not_allowed", `${worker} no longer holds a worker grant.`);
    return ok(now);
  }

  /**
   * Grants one ready attempt to `worker`, or says why it can't; undefined: none is ready.
   * `target`: only that run's attempts are candidates (`claimRun`), cut before any pool slot is
   * reserved or any lease granted, so no other run's attempt is ever looked at.
   */
  async function grantOne(
    worker: NodeId,
    said: { hello: WorkerHello; pools: readonly string[] },
    claimId: string,
    target?: string,
  ): Promise<Result<AttemptAssignment, WorkerRefusal> | undefined> {
    if (!grants.has(worker)) return refuse("not_allowed", `${worker} holds no worker grant here.`);
    const gate = await writer("This node is a replica; claim from its coordinator.");
    if (gate) return gate;
    // The grant as it stands when an attempt is ready for it, asked once per look (H8): a
    // long-polled claim waits with no other call from its worker that would carry a revocation.
    let grant: WorkerGrant | undefined;
    const active = await engine.active();
    for (const runId of target === undefined ? active : active.filter((id) => id === target)) {
      // A run held for a worker (R3e N1) is that worker's, through `claimRun` for it, alone.
      if (heldAway(await holderOf(runId), runId, worker, target)) continue;
      let v = await engine.view(runId);
      if (v && !engine.config(v.configDigest)) v = await engine.prepare(runId);
      if (!v || TERMINAL.has(v.status)) continue;
      // The run's agent attempt, or each of its fanout's branches that waits for a worker.
      for (const cur of agentAttempts(v)) {
        if (cur.phase !== "ready") continue;
        const slot = slotOf(runId, cur.stage);
        if (granting.has(slot)) continue;
        let pool: ReturnType<typeof agentPool>;
        try {
          pool = agentPool(engine, v, cur);
        } catch {
          continue;
        }
        if (!grant) {
          const now = await grantNow(worker);
          if (!now.ok) return now;
          grant = now.value;
        }
        if (!fits(grant, said, pool)) continue;
        const free = await reserve(slot, pool);
        if (!free) continue;
        try {
          const granted = await grantAttempt(worker, said, claimId, target, v, cur, pool, free);
          if (granted) return granted;
        } finally {
          free();
        }
      }
    }
    return undefined;
  }

  /**
   * The worker `runId` is held for (`heldFor`, R3e N1), read in `tx` when one is given: undefined
   * when none, `null` when the lookup failed, which holds it for nobody.
   */
  async function holderOf(
    runId: string,
    tx?: StoreTransaction,
  ): Promise<NodeId | null | undefined> {
    if (!options.heldFor) return undefined;
    try {
      return (await (tx ? options.heldFor(runId, tx) : options.heldFor(runId))) ?? undefined;
    } catch (error) {
      onError(error);
      return null;
    }
  }

  /**
   * Whether a hold keeps `worker`'s claim (cut to `target`, or for any run) from `runId`'s
   * attempts (R3e N1): only the held worker's `claimRun` for that run takes them.
   */
  const heldAway = (
    holder: NodeId | null | undefined,
    runId: string,
    worker: NodeId,
    target: string | null | undefined,
  ) => holder !== undefined && (holder === null || target !== runId || worker !== holder);

  /** Handovers given up to a hold placed while they were prepared (R3e N1): no answer at all. */
  const yielded = new WeakSet<Refused>();

  const notCoordinator = () => refuse("not_coordinator", "This node no longer grants leases.");
  const tooSlow = () =>
    refuse("unavailable", `The assignment couldn't be handed over within ${handoverMs} ms.`, {
      retryAfterMs: heartbeatMs,
    });
  const ranOut = () =>
    refuse("stale_fence", "The lease ran out before its assignment was handed out.", {
      reason: "expired",
    });
  const notTheRuns = () =>
    refuse("stale_fence", "The attempt is no longer the run's.", { reason: "canceled" });

  type Handover = ReturnType<typeof handover>;
  /** The lease a handover is for. */
  type Ours = { fence: Fence; leaseId: LeaseId; stage: StageInstance };
  const ours = (r: AccessRecord): Ours => ({ fence: r.fence, leaseId: r.leaseId, stage: r.stage });

  /**
   * A handover that hands nothing out (R1e). Lost authority (`not-authority` from a renewal, the
   * final commit, the log or a close) touches nothing more: the node that may write the store now
   * owns the cleanup. Only a refusal on this node's own authority cleans up: a lease whose fence
   * is gone (`stale`) closes what was opened for it, and the sweep records its stall; any other
   * (the deadline passed, too little was left, the grant went, the access failed, the attempt is
   * no longer the run's) is handed back, its release recorded before anything else, then the
   * lease closed (`close`: the record and the pool's slot first, core's lease released, and only
   * then the adapters), so the attempt is offered again at once. A release the log refuses (its
   * clock ahead, say) stops there, and is passed on (P2-F27): the lease runs out, and the sweep
   * records its stall.
   *
   * A replayed claim (`replay`) may be racing a worker that got the first answer after all, so its
   * hand-back is conditional (P2-20 blocker 1): first, in one transaction, the assignment is
   * checked still unclaimed and marked `handingBack` (`takeBack`), so no heartbeat takes it up
   * after; a heartbeat or a report that got there first leaves everything as it is.
   */
  async function abandon(
    h: Handover,
    lease: Ours,
    how: { stale: true } | { why: "released" | "failed" | "canceled"; refusal: Refused },
    replay = false,
  ): Promise<Refused> {
    h.quiet();
    if (h.why === "authority") return notCoordinator();
    const lost = () => {
      h.end("authority");
      return notCoordinator();
    };
    const record = await records.get(lease.leaseId);
    let gone = "stale" in how;
    if (!gone && replay && record) {
      const back = await takeBack(record);
      if (back === "not-authority") return lost();
      if (back === "taken" || back === "closed")
        return stale(
          await records.get(lease.leaseId),
          back === "taken"
            ? "That claim was answered, and its lease renewed, before this retry: it isn't handed out again."
            : "The lease was closed before its assignment was handed out.",
        );
      gone = back === "stale";
    }
    if (gone || "stale" in how) {
      if (record) {
        if ((await close(record, "expired", { freed: h.free })) === "not-authority") return lost();
        return ranOut();
      }
      const gate = await writer("This node no longer grants leases.");
      if (gate) {
        h.end("authority");
        return gate;
      }
      return ranOut();
    }
    const released = await engine.handle({
      key: `release:${lease.leaseId}`,
      stream: runStreamOfLease(lease.fence.stream),
      actor: SYSTEM.scheduler,
      body: { type: "lease_released", stage: lease.stage, leaseId: lease.leaseId },
    });
    if (!released.ok) {
      if (released.error === "not-authority") return lost();
      return unrecorded(released.error, "the attempt isn't handed back");
    }
    if (record) {
      const closing = await close(record, how.why, { release: true, freed: h.free });
      if (closing === "not-authority") return lost();
    } else {
      h.free();
      const given = await core.leases.release(lease.fence);
      if (!given.ok && given.error === "not-authority") return lost();
      kick();
    }
    return how.refusal;
  }

  /** A handover that ended early (`h.why`), cleaned up as `abandon` says. */
  const ended = (h: Handover, lease: Ours, replay = false) =>
    abandon(
      h,
      lease,
      h.why === "stale" ? { stale: true } : { why: "released", refusal: tooSlow() },
      replay,
    );

  /** The run's view as core's projection row holds it, inside the caller's transaction. */
  async function runIn(tx: StoreTransaction, runId: string): Promise<RunView | null> {
    // The row `engine.view` reads: core keys a per-stream projection `[name, stream]`, and this
    // domain's `run` projection is per run stream (`runDomain`).
    const raw = await tx.get("projection", JSON.stringify(["run", runStream(runId)]));
    return raw === undefined ? null : (JSON.parse(raw) as RunView | null);
  }

  /**
   * What the final commit checks beside the fence, in the same transaction (P2-F27): the lease's
   * record is open, the run's current attempt is the lease's (its stage, attempt and lease id:
   * not canceled, not released), and, for a replayed claim, no renewal has taken its assignment
   * up yet. Undefined: it may be handed out.
   */
  const handable =
    (record: AccessRecord, replay: boolean) =>
    async (tx: StoreTransaction): Promise<"closed" | "taken" | "canceled" | "held" | undefined> => {
      const r = await accessIn(tx, record.leaseId);
      if (!r || r.closed || r.handingBack) return "closed";
      if (replay && r.renewed) return "taken";
      if (!current(await runIn(tx, record.runId), record)) return "canceled";
      // The run held for another worker meanwhile (R3e N1), read in this transaction.
      const holder = await holderOf(record.runId, tx);
      return heldAway(holder, record.runId, record.worker, record.claimTarget) ? "held" : undefined;
    };

  /**
   * The end of a handover (R1e, P2-F27). Writer authority and the fence are checked just before
   * the grants move (a fresh claim's lease is renewed; a replayed claim's keeps the time it has),
   * and each grant moved to the lease, every move confirmed; then the final commit: one store
   * transaction under writer authority that reads the lease (`confirm`: it never moves the
   * lease's expiry), checks the fence, and checks the run still holds the attempt and, for a
   * replay, that no renewal has taken the assignment up (`handable`). The assignment is handed
   * out only if, by the clock read once that answered, the deadline hasn't passed and the lease
   * and each grant, the broker's deadline among them, have at least a quarter of the TTL left;
   * it names the expiries confirmed. A refusal has been cleaned up (`abandon`), except where
   * another owns it: a lease closed meanwhile, or a replay whose assignment was taken up.
   */
  async function commit(
    h: Handover,
    record: AccessRecord,
    opened: Confirmed,
    fresh: boolean,
  ): Promise<
    Result<{ lease: LeaseGrant; access: AttemptAccess; confirmed: Confirmed }, WorkerRefusal>
  > {
    const lease = ours(record);
    const replay = !fresh;
    if (fresh ? !(await h.renew()) : !(await before(h, record))) return ended(h, lease, replay);
    const moved = await follow(h, record, opened);
    if (moved === undefined) return ended(h, lease, replay);
    if (!moved.ok)
      return abandon(
        h,
        lease,
        {
          why: "failed",
          refusal: refuse(
            "unavailable",
            `The attempt's access couldn't be moved with its lease: ${moved.error.message}`,
            { retryAfterMs: heartbeatMs },
          ),
        },
        replay,
      );
    h.quiet();
    const paths = moved.value.paths;
    const final = await h.step(() =>
      confirmCapped(
        record.fence,
        record.cap,
        async (tx) => {
          const no = await handable(record, !fresh)(tx);
          if (no !== undefined) return no;
          // The deadline its paths are confirmed for goes out with the assignment, and bounds
          // the lease's renewals from here (P2-F77, M2).
          if (paths)
            await updateIn(tx, record.leaseId, (r) => ({
              ...r,
              reservationUntil: Math.max(r.reservationUntil ?? 0, paths.expiresAt),
            }));
          return undefined;
        },
        // Core's limit, in the transaction that reads the lease for the hand-out (P2-F81): the
        // expiry it answers, and the fence it keeps, end with the paths.
        paths?.expiresAt,
      ),
    );
    if (final === undefined) return ended(h, lease, replay);
    if (!final.value.ok) {
      const refused = final.value;
      if (refused.error !== "refused") {
        h.end(refused.error === "not-authority" ? "authority" : "stale");
        return ended(h, lease, replay);
      }
      if (refused.reason === "canceled")
        return abandon(h, lease, { why: "canceled", refusal: notTheRuns() }, replay);
      // Held for another worker while this was prepared (R3e N1): handed back, so the attempt is
      // offered again at once, to the worker it is held for. A fresh claim gets no assignment
      // (`yielded`); a replay is told its lease was released.
      if (refused.reason === "held") {
        const refusal = refuse(
          "stale_fence",
          "The run is held for another worker: this assignment isn't handed out.",
          { reason: "released" },
        );
        yielded.add(refusal);
        return abandon(h, lease, { why: "released", refusal }, replay);
      }
      // Someone else's to clean up: whoever closed the lease, or the worker that renewed it.
      return stale(
        await records.get(record.leaseId),
        refused.reason === "taken"
          ? "That claim was answered, and its lease renewed, before this retry: it isn't handed out again."
          : "The lease was closed before its assignment was handed out.",
      );
    }
    const now = clock();
    const c = moved.value;
    // The lease's deadline as the worker is given it: core's, which is within its reservation's
    // (P2-F77, M2; P2-F81).
    const expiresAt = Math.min(
      final.value.lease.expires,
      c.paths?.expiresAt ?? Number.POSITIVE_INFINITY,
    );
    if (final.value.lease.expires <= now) {
      h.end("stale");
      return ended(h, lease, replay);
    }
    const ends = [
      expiresAt,
      c.git?.expiresAt,
      c.model?.expiresAt,
      c.dataPlane?.expiresAt,
      c.broker?.expiresAt,
    ];
    const left = Math.min(...ends.filter((t): t is number => t !== undefined)) - now;
    if (left < minLeft(record))
      return abandon(
        h,
        lease,
        {
          why: "released",
          refusal: refuse(
            "unavailable",
            `Only ${left} ms of the lease would be left when its assignment was handed out.`,
            { retryAfterMs: heartbeatMs },
          ),
        },
        replay,
      );
    return ok({
      lease: {
        leaseId: record.leaseId,
        fence: record.fence,
        expiresAt,
        ttlMs: ttl,
        remainingMs: left,
        heartbeatMs,
      },
      access: {
        ...(c.git ? { git: c.git } : {}),
        ...(c.model ? { model: { token: c.model.token, expiresAt: c.model.expiresAt } } : {}),
      },
      confirmed: c,
    });
  }

  /**
   * As in Phase 1: an attempt whose request can't be built fails, and may be retried. A failure
   * the log refuses (its clock ahead, say) stops there, and is passed on (P2-F27): core's lease
   * is left to run out, and the sweep records the stall.
   */
  async function failRequest(
    h: Handover,
    lease: Ours,
    error: RequestBuildError,
  ): Promise<Refused | undefined> {
    h.quiet();
    // A request that can't be built is retried, unless its builder says retrying can't help: a
    // resolved profile that doesn't match its lock (`lock_mismatch`) ends the attempt before any
    // sandbox starts (ADR-0019 §7).
    const { retryable = true, ...info } = error;
    const outcome = { kind: "failed", error: info, retryable, usage: { costUsd: 0 } };
    const recorded = await recordOutcome(
      {
        key: `outcome:${lease.leaseId}`,
        stream: runStreamOfLease(lease.fence.stream),
        actor: SYSTEM.scheduler,
        body: {
          type: "agent_outcome",
          stage: lease.stage,
          leaseId: lease.leaseId,
          outcome,
        } as unknown as Json,
      },
      lease.fence,
    );
    if (!recorded.ok) {
      if (recorded.error === "not-authority") {
        h.end("authority");
        return notCoordinator();
      }
      onError(new Error(`outcome for ${lease.leaseId} not recorded: ${recorded.error}`));
      // The lease ran out meanwhile: nothing is ours to release, and the sweep records the stall.
      if (recorded.error === "stale-fence") return undefined;
      return unrecorded(recorded.error, "the attempt's failure isn't recorded");
    }
    await core.leases.release(lease.fence);
    return undefined;
  }

  /**
   * Prepares the request under its own deadline. The grant re-check (H8), access setup and final
   * commit then share the handover deadline. The lease renews throughout both phases. `free`
   * releases the pool's slot the claim reserved.
   */
  async function grantAttempt(
    worker: NodeId,
    said: { hello: WorkerHello; pools: readonly string[] },
    claimId: string,
    target: string | undefined,
    v: RunView,
    cur: AgentCurrent,
    spec: ReturnType<typeof agentPool>,
    free: () => void,
  ): Promise<Result<AttemptAssignment, WorkerRefusal> | undefined> {
    const pool = spec.name;
    const stream = runStream(v.runId);
    // A fanout branch's lease is its own, under its own key (P2-37); its events are the run's.
    const leaseStream = leaseStreamOf(v.runId, cur.stage);
    const claimed = await core.leases.claim(leaseStream, worker, ttl);
    if (!claimed.ok) return claimed.error === "not-authority" ? notCoordinator() : undefined;
    const lease = claimed.lease;
    const fence: Fence = {
      stream: leaseStream,
      holder: lease.holder,
      epoch: lease.epoch,
      generation: lease.generation,
    };
    const leaseId = leaseIdOf(v.runId, cur.stage, fence);
    // A partitioned fanout's branch takes its partition's paths before its lease is recorded
    // (P2-40b): found in someone else's hands, the lease goes back and nothing but the conflict
    // is recorded.
    const paths = await reservePaths(v, cur.stage, leaseId);
    if (!paths.ok) {
      const given = await core.leases.release(fence);
      if (!given.ok && given.error === "not-authority") return notCoordinator();
      return paths.refusal;
    }
    const held = paths.held;
    /** Whether the lease's record names the reservation, so its close releases it. */
    let recorded = false;
    const h = handover(
      fence,
      lease.expires,
      requestPrepareMs,
      free,
      held ? { until: paths.until, keep: () => keepPaths(held) } : undefined,
    );
    try {
      const granted = await engine.handle({
        key: `lease:${leaseId}`,
        stream,
        actor: SYSTEM.scheduler,
        body: {
          type: "lease_granted",
          stage: cur.stage,
          leaseId,
          epoch: lease.epoch,
          worker,
          expiresAt: lease.expires,
          // lease.granted requires at least one second.
          heartbeatSeconds: Math.max(1, Math.round(heartbeatMs / 1000)),
        },
      });
      if (!granted.ok || granted.ids.length === 0) {
        h.quiet();
        if (!granted.ok && granted.error === "not-authority") return notCoordinator();
        await core.leases.release(fence);
        return undefined;
      }
      const fresh = (await engine.view(v.runId)) ?? v;
      const attempt: AgentAttempt = agentAttempt(fresh, cur.stage) ?? cur;
      const it: Ours = { fence, leaseId, stage: attempt.stage };
      options.onPreparing?.(worker);
      let built: Result<AgentStageRequest, RequestBuildError> | undefined;
      try {
        built = (
          await h.step(() =>
            buildRequest(
              engine,
              options.resolveRepo,
              fresh,
              attempt,
              h.signal,
              options.requestOptions,
            ),
          )
        )?.value;
      } catch (error) {
        built = {
          ok: false,
          error: {
            code: error instanceof AgentIOTimeout ? error.code : "request_failed",
            message: errorText(error),
          },
        };
      }
      if (built === undefined || !h.startHandover()) {
        if (h.why === "authority") return notCoordinator();
        // The lease ran out meanwhile: nothing of this attempt is the run's; the sweep reclaims it.
        if (h.why === "stale") return undefined;
        const error = {
          code: "request_timeout",
          message: `The attempt's request wasn't prepared within ${requestPrepareMs} ms.`,
        };
        return (
          (await failRequest(h, it, error)) ??
          refuse("unavailable", error.message, { retryAfterMs: heartbeatMs })
        );
      }
      // Asked once more before anything is handed out (H8): the grant may have gone while the
      // request was prepared. The attempt is offered again at once.
      const still = await h.step(() => grantNow(worker));
      if (still === undefined) return ended(h, it);
      if (!still.value.ok || !fits(still.value.value, said, spec))
        return abandon(h, it, {
          why: "released",
          refusal: still.value.ok
            ? refuse("not_allowed", `${worker}'s grant no longer allows pool ${pool}.`)
            : still.value,
        });
      const grant = still.value.value;
      if (!built.ok) return failRequest(h, it, built.error);
      // The fence before anything is opened: the grant check may have outlasted the lease.
      if (!(await h.renew())) return ended(h, it);
      const request = built.value;
      const now = clock();
      const record: AccessRecord = {
        leaseId,
        fence,
        worker,
        claimId,
        claimTarget: target ?? null,
        runId: v.runId,
        stage: attempt.stage,
        pool,
        request,
        grantedAt: now,
        cap: hardCap(now, request),
        trusted: grant.trusted,
        renewed: false,
        broker: access.broker !== undefined,
        // Its paths, and the deadline they are confirmed for so far: no renewal passes the last
        // one the context domain confirmed (P2-F77, M2).
        ...(held ? { reservation: held, reservationUntil: h.pathsUntil ?? 0 } : {}),
      };
      // The record, and core's lease bounded by the cap it names, in one transaction under writer
      // authority and the fence (P2-F38): a lease claimed for longer than its attempt may run
      // ends at the cap from here on, whatever renews or confirms it. And by the deadline its
      // paths are confirmed for (P2-F81), before any access is opened at the lease's expiry.
      const bounded = await confirmCapped(
        fence,
        record.cap,
        async (tx) => {
          await grantedIn(tx, record);
          return undefined;
        },
        h.pathsUntil,
      );
      if (!bounded.ok) {
        h.end(bounded.error === "not-authority" ? "authority" : "stale");
        return ended(h, it);
      }
      recorded = true;
      h.capAt(record.cap);
      const opened = await openAccess(record, grant, h);
      if (opened === undefined) return ended(h, it);
      if (!opened.ok)
        return abandon(h, it, {
          why: "failed",
          refusal: refuse(
            "unavailable",
            `The attempt's access couldn't be granted: ${opened.error.message}`,
            { retryAfterMs: heartbeatMs },
          ),
        });
      // The reservation is confirmed as far as the handover's renewals took it; the commit renews
      // it once more with the lease, as it moves each grant.
      const confirmed: Confirmed = held
        ? { ...opened.value, paths: { expiresAt: h.pathsUntil ?? 0 } }
        : opened.value;
      const done = await commit(h, record, confirmed, true);
      // A hold placed while this was prepared took the attempt (R3e N1): this claim gets none.
      if (!done.ok) return yielded.has(done) ? undefined : done;
      handedOut.set(leaseId, done.value.confirmed);
      await openSession(record);
      return ok({ claimId, lease: done.value.lease, request, access: done.value.access });
    } finally {
      h.done();
      // No record names it, so no close will free it: the grant ended before one was written.
      if (held && !recorded) await awhile(releasePaths(held, "not_granted"));
    }
  }

  /** The pool a lease's attempt is in, as the run stands now; `gone`: it is no longer the run's. */
  async function poolNow(
    rec: AccessRecord,
  ): Promise<ReturnType<typeof agentPool> | undefined | "gone"> {
    let v = await engine.view(rec.runId);
    if (v && !engine.config(v.configDigest)) v = await engine.prepare(rec.runId);
    if (!v || !current(v, rec)) return "gone";
    try {
      return agentPool(engine, v, agentAttempt(v, rec.stage) as AgentCurrent);
    } catch {
      return undefined;
    }
  }

  /**
   * A claim retried with an id this process answered (R1e): its assignment again, only through
   * the checks its handover made, under a deadline of its own: the lease live and the worker's,
   * not yet renewed (a renewal takes the assignment up, P2-F27), the grant and the pool as they
   * stand now (R1a-H8; one that no longer allows the attempt hands it back), and the end of a
   * handover (`commit`), which reads the lease without moving it, checks all of that again in
   * one transaction, and names the expiries confirmed now.
   */
  async function answerAgain(
    worker: NodeId,
    key: string,
    answer: Result<AttemptAssignment | null, WorkerRefusal>,
  ): Promise<Result<AttemptAssignment | null, WorkerRefusal>> {
    if (!answer.ok || answer.value === null) return answer;
    const a = answer.value;
    const rec = await records.get(a.lease.leaseId);
    const state = await live(a.lease.fence);
    // The live fence first: an ended lease's credentials are never handed out again.
    const confirmed = handedOut.get(a.lease.leaseId);
    if (
      !rec ||
      rec.closed ||
      rec.handingBack ||
      !confirmed ||
      !state.live ||
      a.lease.fence.holder !== worker
    )
      return stale(rec, "The claimed lease has ended.");
    if (rec.renewed)
      return stale(rec, "That claim was answered before; its lease isn't claimable again.");
    const it = ours(rec);
    const h = handover(rec.fence, state.expires);
    h.capAt(rec.cap);
    // Every hand-back from here is conditional on the assignment still being unclaimed (P2-20
    // blocker 1): the worker may have had the first answer after all, and be renewing it.
    const replay = true;
    try {
      const still = await h.step(() => grantNow(worker));
      if (still === undefined) return ended(h, it, replay);
      if (!still.value.ok) return abandon(h, it, { why: "released", refusal: still.value }, replay);
      const pool = await poolNow(rec);
      if (pool === "gone")
        return abandon(h, it, { why: "canceled", refusal: notTheRuns() }, replay);
      const said = welcomed.get(worker);
      if (!said || !pool || !fits(still.value.value, said, pool))
        return abandon(
          h,
          it,
          {
            why: "released",
            refusal: refuse("not_allowed", `${worker}'s grant no longer allows pool ${rec.pool}.`),
          },
          replay,
        );
      const done = await commit(h, rec, confirmed, false);
      if (!done.ok) return done;
      handedOut.set(rec.leaseId, done.value.confirmed);
      const again = ok({ ...a, lease: done.value.lease, access: done.value.access });
      const kept = replies.get(key);
      if (kept) replies.set(key, { answer: Promise.resolve(again), target: kept.target });
      return again;
    } finally {
      h.done();
    }
  }

  /**
   * A claim retried with an id answered before this process started: its reply (with the
   * session's and token's secrets) didn't survive. If the worker never renewed the lease it never
   * had the assignment, so nothing ran: record the release, close the lease (its record first,
   * core's lease released, then its access revoked), and the attempt is offered again at once. The
   * worker may have had the reply after all and be renewing it, so the hand-back is conditional
   * on the assignment still being unclaimed, checked and marked in one transaction (`takeBack`,
   * P2-20 blocker 1). A node that may not write the log touches nothing (R1c): the release is
   * recorded before any access goes, and a refusal is passed on.
   */
  async function claimedBefore(record: AccessRecord): Promise<Refused> {
    const gate = await writer("This node may not write the log; claim from its coordinator.");
    if (gate) return gate;
    const taken = "That claim was answered before; its lease isn't claimable again.";
    if (record.renewed || record.closed) return stale(record, taken);
    const back = await takeBack(record);
    if (back === "not-authority")
      return unrecorded("not-authority", "the claim's lease isn't released");
    if (back === "taken" || back === "closed")
      return stale(await records.get(record.leaseId), taken);
    const live = back === "ours";
    if (live) {
      const released = await engine.handle({
        key: `release:${record.leaseId}`,
        stream: runStream(record.runId),
        actor: SYSTEM.scheduler,
        body: { type: "lease_released", stage: record.stage, leaseId: record.leaseId },
      });
      if (!released.ok) return unrecorded(released.error, "the claim's lease isn't released");
    }
    if ((await close(record, "released", { release: live })) === "not-authority")
      return unrecorded("not-authority", "the claim's lease isn't released");
    return refuse("stale_fence", "The coordinator restarted before this claim's reply arrived.", {
      reason: "released",
    });
  }

  async function longPoll(
    worker: NodeId,
    said: { hello: WorkerHello; pools: readonly string[] },
    claim: WorkClaim,
    signal: AbortSignal,
    target?: string,
  ): Promise<Result<AttemptAssignment | null, WorkerRefusal>> {
    const waitMs = Math.max(0, Math.min(Number(claim.waitMs) || 0, MAX_WAIT_MS));
    const until = Date.now() + waitMs;
    // A claim may ask for fewer pools than the welcome's, never more.
    const asked = Array.isArray(claim.pools)
      ? {
          ...said,
          pools: said.pools.includes("*")
            ? claim.pools
            : said.pools.filter((p) => claim.pools?.includes(p)),
        }
      : said;
    for (;;) {
      if (!(claim.free >= 1)) return ok(null);
      const granted = await grantOne(worker, asked, claim.claimId, target);
      if (granted) return granted;
      const left = until - Date.now();
      if (signal.aborted || left <= 0) return ok(null);
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          waiters.delete(done);
          signal.removeEventListener("abort", done);
          resolve();
        };
        const timer = setTimeout(done, Math.min(left, options.pollMs ?? 250));
        waiters.add(done);
        signal.addEventListener("abort", done, { once: true });
      });
    }
  }

  // ── Reports ────────────────────────────────────────────────────────────────────────────────

  /** A stale report: recorded as a conflict when another lease ran the attempt meanwhile. */
  async function staleReport(record: AccessRecord): Promise<Refused> {
    const leases = await records.attempt(record.runId, record.stage);
    const at = leases.indexOf(record.leaseId);
    const later = at < 0 ? undefined : leases.slice(at + 1).at(-1);
    if (later !== undefined) {
      const conflict = await engine.handle({
        key: `conflict:${record.leaseId}:${later}`,
        stream: runStream(record.runId),
        actor: SYSTEM.coordinator,
        body: {
          type: "lease_conflict",
          stage: record.stage,
          leaseIds: [record.leaseId, later],
        } as unknown as Json,
      });
      if (!conflict.ok)
        onError(new Error(`conflict for ${record.leaseId} not recorded: ${conflict.error}`));
      return refuse("stale_fence", "Another lease ran this attempt; the report is refused.", {
        reason: "reclaimed",
      });
    }
    return stale(record, "The lease has ended; the report is refused.");
  }

  /**
   * The `git/change` the coordinator builds itself, or why the reported one differs. Its head
   * comes from the coordinator's own evidence, never from the report (H6): the lease's frozen,
   * complete push records, or, when they show this session accepted no push at all, the run's
   * accepted head. Only the one-process worker without a coordinator-held session (Phase 1's
   * path, where the executor opened its own) is taken at its word.
   */
  async function checkChange(
    record: AccessRecord,
    artifact: ProducedArtifact,
    evidence: Evidence | undefined,
  ): Promise<Result<ProducedArtifact, WorkerRefusal>> {
    const { request } = record;
    const git = artifact.git;
    if (!git) return refuse("invalid_report", `${artifact.name} has no git pointer.`);
    if (!request.pushRef)
      return refuse("invalid_report", `${artifact.name}: this attempt may not push a change.`);
    let headSha = git.headSha;
    if (evidence === undefined) {
      if (!record.trusted)
        return refuse(
          "invalid_report",
          `${artifact.name}: this lease has no git session at the coordinator, so its head can't be checked.`,
        );
    } else {
      if (!evidence.frozen)
        return refuse(
          "invalid_report",
          `${artifact.name}: the git proxy can't freeze this lease's session, so its push records can't be trusted.`,
        );
      if (!evidence.complete)
        return refuse(
          "invalid_report",
          `${artifact.name}: this session's push records stop at the limit of ${PUSH_RECORDS} (record_limit), so its last push isn't known and the change can't be checked.`,
        );
      const push = lastPush(evidence.pushes, request.pushRef);
      // This session accepted no push: the head an earlier lease pushed (Phase 1's resume path,
      // where the agent's head is unchanged and the executor confirmed the remote tip).
      const fresh = !evidence.pushes.some((p) => p.accepted);
      const head =
        push?.newSha ??
        (fresh ? (await acceptedHead(record.runId, request.pushRef))?.sha : undefined);
      if (head === undefined)
        return refuse(
          "invalid_report",
          `${artifact.name}: nothing was pushed to ${request.pushRef}, and the run has no accepted head there.`,
        );
      headSha = head;
    }
    const expected: GitChange = {
      repo: request.repo.slug,
      ref: request.pushRef,
      baseRef: request.repo.baseRef,
      baseSha: request.repo.baseSha,
      headSha,
    };
    for (const field of ["repo", "ref", "baseRef", "baseSha", "headSha"] as const)
      if (git[field] !== expected[field])
        return refuse(
          "invalid_report",
          `${artifact.name}'s ${field} is ${String(git[field]).slice(0, 200)}, not ${expected[field]}.`,
        );
    return ok({ ...artifact, git: expected, hash: gitChangeHash(expected) });
  }

  async function checkBlobs(record: AccessRecord, outcome: AgentStageOutcome) {
    if (record.trusted) return undefined;
    for (const blob of outcomeBlobs(outcome)) {
      const upload = await records.uploaded(record.leaseId, blob.hash);
      if (!upload || (blob.sizeBytes !== undefined && upload.sizeBytes !== blob.sizeBytes))
        return refuse(
          "blob_missing",
          `${blob.what} (${blob.hash}) has no upload under this lease.`,
        );
    }
    return undefined;
  }

  async function record(
    rec: AccessRecord,
    sent: AttemptReport,
    digest: string,
  ): Promise<Result<ReportAccepted, WorkerRefusal>> {
    const { fence, leaseId } = rec;
    const stream = runStream(rec.runId);
    if (!validOutcome(sent.outcome))
      return refuse("invalid_report", "The report's outcome doesn't validate.");
    if (canonical(sent).length > REPORT_BYTES)
      return refuse("invalid_report", "The report is larger than a request may be.");
    // The fence first, renewed: a new report needs a live lease, kept alive while it is checked
    // (never past its hard cap). A report takes the assignment up as a heartbeat does (P2-20
    // blocker 1), and one under a lease closed or being handed back is refused. Its paths first,
    // as a heartbeat renews them (P2-F81): core admits the report only within the deadline they
    // are confirmed for, in the renewal's transaction, and the hold renews them with the lease,
    // so a report that arrives after its paths lapsed is refused whatever core's lease had left.
    const first = await takeUp(rec, await pathsUntil(rec));
    if (!first.ok) return staleReport((await records.get(leaseId)) ?? rec);
    const held = hold(fence, first.lease.expires, rec.cap, rec.reservation ? rec : undefined);
    try {
      const snapshot = await freezeAndSnapshot(rec);
      if (!snapshot.ok) return snapshot;
      // Frozen while live: every push in the snapshot was made under this lease.
      if (!(await live(fence)).live) return staleReport(rec);
      const missing = await checkBlobs(rec, sent.outcome);
      if (missing) return missing;
      let outcome = sent.outcome;
      const evidence = snapshot.value;
      const checkGit = !rec.trusted || evidence !== undefined;
      if (outcome.kind === "submitted" && checkGit) {
        const artifacts: ProducedArtifact[] = [];
        for (const a of outcome.artifacts) {
          if (a.type !== "git/change") {
            artifacts.push(a);
            continue;
          }
          const checked = await checkChange(rec, a, evidence);
          if (!checked.ok) return checked;
          artifacts.push(checked.value);
        }
        outcome = { ...outcome, artifacts };
      }
      // Only trustworthy evidence names the head this report makes the run's.
      const push =
        rec.request.pushRef && evidence && trustworthy(evidence)
          ? lastPush(evidence.pushes, rec.request.pushRef)
          : undefined;
      if (push && rec.git)
        await records.pendingHead({
          runId: rec.runId,
          ref: push.ref,
          sha: push.newSha,
          leaseId,
          sessionId: rec.git.sessionId,
          push,
        });
      let settlement: Awaited<ReturnType<typeof toBody>>;
      try {
        settlement = await agentIO("outcome_timeout", "prepare attempt outcome", held.signal, () =>
          toBody(engine, outcome),
        );
      } catch (error) {
        if (held.signal.aborted) return staleReport(rec);
        if (!(error instanceof AgentIOTimeout)) throw error;
        settlement = {
          body: {
            kind: "failed",
            error: { code: error.code, message: error.message },
            retryable: true,
            usage: outcome.usage,
          },
        };
      }
      const { body, change } = settlement;
      const handled = await recordOutcome(
        {
          key: `outcome:${leaseId}`,
          stream,
          actor: SYSTEM.scheduler,
          body: {
            type: "agent_outcome",
            stage: rec.stage,
            leaseId,
            outcome: body,
            ...(change ? { change } : {}),
          } as unknown as Json,
        },
        fence,
        { digest: digest as Sha256 },
      );
      if (push) await records.settleHead(rec.runId, push.ref, leaseId, handled.ok);
      if (!handled.ok) {
        if (handled.error === "stale-fence") return staleReport(rec);
        if (handled.error === "key-conflict")
          return refuse("invalid_report", "A different report was recorded for this lease.");
        if (handled.error === "not-authority")
          return refuse("not_coordinator", "This node no longer records reports.");
        if (handled.error === "too-large")
          return refuse("invalid_report", "The report makes a commit larger than the log takes.");
        return refuse("unavailable", `The report can't be recorded now (${handled.error}).`, {
          retryAfterMs: heartbeatMs,
        });
      }
      // Recorded: the session closes (its snapshot stays), and every grant goes; the record and
      // core's lease first, then the adapters (principle 3).
      await close(rec, "reported", { release: true });
      return ok({ leaseId, duplicate: false });
    } finally {
      held.stop();
    }
  }

  /**
   * The lease `fence` names, when it is `worker`'s (H1): the caller is the fence's holder, and the
   * record matches every field of the fence and names the caller. Undefined: no lease this
   * dispatcher granted (or another worker's lease under the same epoch, which is never touched).
   */
  async function own(
    worker: NodeId,
    fence: Fence,
  ): Promise<Result<AccessRecord | undefined, WorkerRefusal>> {
    if (fence.holder !== worker) return refuse("not_allowed", "That lease is another worker's.");
    const rec = await records.byFence(fence);
    if (rec && (rec.worker !== worker || !sameFence(rec.fence, fence)))
      return refuse("not_allowed", "That lease is another worker's.");
    return ok(rec);
  }

  /**
   * Whether a claim retried after a restart asks what its lease's claim asked (P2-R3a M2): the
   * same run, or any run, as the record kept it. A record from before Wave 3b kept only the run it
   * awarded, which a retry for another run can't name.
   */
  const sameScope = (record: AccessRecord, target: string | undefined) =>
    record.claimTarget === undefined
      ? target === undefined || record.runId === target
      : (record.claimTarget ?? undefined) === target;

  const otherTarget = (claimId: string) =>
    refuse(
      "not_allowed",
      `Claim id ${JSON.stringify(claimId).slice(0, 140)} was used for a claim of another run; a retry names the same run, and a new claim a new id.`,
    );

  /**
   * A claim (`WorkerService.claim`), for any run, or only for `target`'s attempts (`claimRun`).
   * Every check is the same either way; a target only cuts the candidates, before admission.
   * A claim id answers one target: a retry with another (a run, or any run) is refused, with
   * nothing granted, handed back or replayed. After a restart only the lease's record is left,
   * which names its run: a claim for another run under its id is refused the same way.
   */
  async function claimFor(
    worker: NodeId,
    claim: WorkClaim,
    signal: AbortSignal,
    target?: string,
  ): Promise<Result<AttemptAssignment | null, WorkerRefusal>> {
    const grant = grants.get(worker);
    const said = welcomed.get(worker);
    if (!grant || !said)
      return refuse("not_allowed", "This coordinator hasn't welcomed the worker: say hello first.");
    if (typeof claim.claimId !== "string" || claim.claimId === "")
      return refuse("not_allowed", "A claim needs a claim id.");
    const key = JSON.stringify([worker, claim.claimId]);
    const earlier = replies.get(key);
    if (earlier) {
      if (earlier.target !== target) return otherTarget(claim.claimId);
      return answerAgain(worker, key, await earlier.answer);
    }
    // The answer is installed before the first await (H5): a retry racing its original waits
    // for the same answer instead of claiming a second attempt under the same claim id.
    const answer = (async () => {
      const before = await records.byClaim(worker, claim.claimId);
      if (before && !sameScope(before, target)) return otherTarget(claim.claimId);
      if (before) return claimedBefore(before);
      return longPoll(worker, said, claim, signal, target);
    })();
    replies.set(key, { answer, target });
    let result: Result<AttemptAssignment | null, WorkerRefusal>;
    try {
      result = await answer;
    } catch (error) {
      if (replies.get(key)?.answer === answer) replies.delete(key);
      throw error;
    }
    // Only an assignment is kept, until its lease's first renewal.
    if ((!result.ok || result.value === null) && replies.get(key)?.answer === answer)
      replies.delete(key);
    return result;
  }

  /**
   * A claim for one run's attempts only (the Factory MCP's `work.claim`: a session is bound to
   * its run). It answers what `claim` answers, after the same grant, pool and admission checks;
   * the candidates are cut to `runId` before any slot is reserved or lease granted, so no other
   * run is ever leased. A fanout's branches are the run's attempts: each claim leases at most one
   * ready branch, in branch order, under the branch's own lease (`run:<id>/b<n>`), so sessions
   * claiming one run share its branches out. A retry is answered only to the same worker for the
   * same run. A run that is unknown, finished or has nothing ready answers `null` after the
   * claim's wait, like any claim that finds nothing.
   */
  async function claimRun(
    runId: string,
    worker: NodeId,
    claim: WorkClaim,
    signal: AbortSignal,
  ): Promise<Result<AttemptAssignment | null, WorkerRefusal>> {
    if (typeof runId !== "string" || runId === "")
      return refuse("not_allowed", "A claim for one run names the run.");
    return claimFor(worker, claim, signal, runId);
  }

  // ── Path reservations (P2-40b) ─────────────────────────────────────────────────────────────

  /**
   * One call to the context domain's reservations, given up after one heartbeat: a claim, a
   * renewal and a close never wait longer on it. Undefined: it didn't answer in time, or threw.
   */
  async function askPaths<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
    const controller = new AbortController();
    let timer: unknown;
    const late = new Promise<undefined>((resolve) => {
      timer = timers.set(() => {
        controller.abort();
        resolve(undefined);
      }, heartbeatMs);
    });
    try {
      return await Promise.race([work(controller.signal), late]);
    } catch (error) {
      onError(error);
      return undefined;
    } finally {
      timers.clear(timer);
    }
  }

  /**
   * Takes the paths an attempt declares, for the lease about to be recorded (reservations.ts):
   * `held` is undefined for an attempt that declares none, and without a port. A conflict is
   * recorded on the run (`reservation_conflict`) and answers no refusal: the claim looks on, and
   * the branch is offered again when the other reservation ends. A port that can't be reached
   * refuses the claim `unavailable`. `until`: the deadline the context domain gave the
   * reservation, in ms (0 when it named none that can be read: nothing is confirmed yet).
   */
  async function reservePaths(
    v: RunView,
    stage: StageInstance,
    leaseId: LeaseId,
  ): Promise<
    | { ok: true; held: HeldReservation | undefined; until: number }
    | { ok: false; refusal: Refused | undefined }
  > {
    const port = reservations;
    const wanted = port ? pathsToReserve(v, engine.config(v.configDigest), stage) : undefined;
    if (!port || !wanted) return { ok: true, held: undefined, until: 0 };
    const { repository, paths, holder, partition } = wanted;
    const result = await askPaths((signal) =>
      port.reserve(
        {
          key: leaseId,
          repository,
          paths,
          holder,
          ttlMs: ttl,
          purpose: `${v.runId}: ${stage.id}'s partition ${partition}`.slice(0, 200),
        },
        signal,
      ),
    );
    if (result?.ok)
      return {
        ok: true,
        held: { reservationId: result.value.reservationId, repository, holder, paths },
        until: deadlineOf(result.value.expiresAt) ?? 0,
      };
    if (result && result.error.code === "conflict" && result.error.conflicts.length > 0) {
      const c = conflictBlock(result.error.conflicts, v.runId, clock());
      const noted = await engine.handle({
        key: `paths-conflict:${leaseId}`,
        stream: runStream(v.runId),
        actor: SYSTEM.scheduler,
        body: {
          type: "reservation_conflict",
          stage,
          paths: c.paths,
          ...(c.conflictsWith === undefined ? {} : { conflictsWith: c.conflictsWith }),
          holders: c.holders,
          retryAt: c.retryAt,
        } as unknown as Json,
      });
      if (!noted.ok)
        onError(new Error(`path conflict for ${leaseId} not recorded: ${noted.error}`));
      return { ok: false, refusal: undefined };
    }
    const why = result ? result.error.message : "the context service didn't answer";
    return {
      ok: false,
      refusal: refuse("unavailable", `The attempt's paths couldn't be reserved now: ${why}`, {
        retryAfterMs: heartbeatMs,
      }),
    };
  }

  /** A deadline the port names (an ISO time), in ms; undefined when it isn't one. */
  const deadlineOf = (expiresAt: unknown) => {
    const at = typeof expiresAt === "string" ? Date.parse(expiresAt) : Number.NaN;
    return Number.isFinite(at) ? at : undefined;
  };

  /**
   * Renews a lease's reservation (a heartbeat). Answers the deadline the context domain confirms
   * for it, in ms. Undefined: nothing confirmed it (no port, a refusal, no answer within a
   * heartbeat, or an answer that names no deadline), which is reported. The caller gives the lease
   * no time past the last deadline confirmed (P2-F77, M2).
   */
  async function keepPaths(held: HeldReservation): Promise<number | undefined> {
    const port = reservations;
    const { reservationId, repository, holder } = held;
    const kept = port
      ? await askPaths((signal) => port.heartbeat({ reservationId, repository, holder }, signal))
      : undefined;
    const until = kept?.ok ? deadlineOf(kept.value.expiresAt) : undefined;
    if (until === undefined) {
      const why = !port
        ? "no context service is attached"
        : !kept
          ? "the context service didn't answer"
          : kept.ok
            ? "its answer names no deadline"
            : kept.error.message;
      onError(new Error(`path reservation ${reservationId} wasn't renewed: ${why}`));
    }
    return until;
  }

  /**
   * The deadline a lease's paths are confirmed held until, after a heartbeat now (P2-F77, M2): the
   * later of what the heartbeat confirms and what the lease's record keeps, since the context
   * domain never moves a deadline earlier. A record from before the deadline was kept counts as
   * confirmed for the lease's own time and no more. Undefined: the lease holds no paths.
   */
  async function pathsUntil(rec: AccessRecord): Promise<number | undefined> {
    if (!rec.reservation) return undefined;
    const confirmed = await keepPaths(rec.reservation);
    const known = rec.reservationUntil ?? (await live(rec.fence)).expires;
    return Math.max(known, confirmed ?? 0);
  }

  /**
   * Gives a lease's reservation back. One that can't be given back now (no port, or it didn't
   * answer) lapses on its own, one lease length after its last renewal.
   */
  async function releasePaths(held: HeldReservation, reason: string) {
    const port = reservations;
    if (!port) return;
    const { reservationId, repository, holder } = held;
    const freed = await askPaths((signal) =>
      port.release({ reservationId, repository, holder, reason }, signal),
    );
    if (freed && !freed.ok)
      onError(
        new Error(`path reservation ${reservationId} wasn't released: ${freed.error.message}`),
      );
  }

  // ── Live sessions (ADR-0020 §5) ────────────────────────────────────────────────────────────

  /**
   * Tells the ring a lease's stream is open, when its assignment is handed out (`sessions.open`).
   * The lease's record is read last, with nothing awaited between it and the call, as an append
   * does: a lease closed meanwhile (a cancel while it was handed over) is never opened after its
   * stream ended. A ring that throws fails no grant.
   */
  async function openSession(rec: AccessRecord) {
    const ring = options.sessions;
    if (!ring?.open) return;
    try {
      const now = await records.get(rec.leaseId);
      if (!now || now.closed || now.handingBack) return;
      ring.open({ runId: rec.runId, leaseId: rec.leaseId });
    } catch (error) {
      onError(error);
    }
  }

  /**
   * The live guidance waiting under a lease, as its renewal carries it: what the run's row holds
   * (`session.guidance_sent` not yet reported delivered), oldest first, each with its sender's
   * name from the directory when it has one.
   */
  async function guidanceFor(v: RunView | null, rec: AccessRecord): Promise<LiveGuidance[]> {
    const waiting = pendingGuidance(v, rec.leaseId).slice(0, LIVE_GUIDANCE_PENDING);
    if (waiting.length === 0) return [];
    let names: Awaited<ReturnType<WorkflowEngine["runAndDirectory"]>>["directory"];
    try {
      names = (await engine.runAndDirectory(rec.runId)).directory;
    } catch (error) {
      onError(error);
    }
    return waiting.map((g) => {
      const name = g.from.kind === "user" ? names?.user(g.from.id)?.displayName : undefined;
      return {
        id: g.guidanceId,
        message: g.message,
        from: g.from,
        ...(name ? { fromName: name } : {}),
        mode: g.mode,
        at: g.at,
      };
    });
  }

  /** The shape of a harness event, as far as keeping it needs (`WORKER_ROUTES.sessionEvents`). */
  const harnessEvent = (e: unknown): e is HarnessEvent => {
    const x = e as { type?: unknown; seq?: unknown; turn?: unknown } | null;
    return (
      typeof x === "object" &&
      x !== null &&
      typeof x.type === "string" &&
      Number.isSafeInteger(x.seq) &&
      Number.isSafeInteger(x.turn)
    );
  };

  /** A guidance report as recorded: each id once, with its outcome. Undefined: it doesn't validate. */
  function deliveries(given: unknown): GuidanceDelivery[] | undefined {
    if (!Array.isArray(given) || given.length > SESSION_BATCH) return undefined;
    const out = new Map<string, GuidanceDelivery>();
    for (const item of given as unknown[]) {
      const d = item as { id?: unknown; outcome?: unknown } | null;
      if (
        typeof d !== "object" ||
        d === null ||
        typeof d.id !== "string" ||
        d.id === "" ||
        d.id.length > 128 ||
        typeof d.outcome !== "string" ||
        !GUIDANCE_OUTCOMES.has(d.outcome)
      )
        return undefined;
      if (!out.has(d.id)) out.set(d.id, { id: d.id, outcome: d.outcome as GuidanceOutcome });
    }
    return [...out.values()];
  }

  /**
   * What a worker sent under its lease beside its outcome, and the log didn't take: a lease that
   * ended, or that the run's attempt no longer names, is `stale_fence`; anything else is passed
   * on, never answered as done.
   */
  async function unrecordedUnder(rec: AccessRecord, error: string, what: string): Promise<Refused> {
    if (error === "stale-fence")
      return stale((await records.get(rec.leaseId)) ?? rec, "The lease has ended.");
    if (error === "key-conflict")
      return refuse("invalid_report", `Something else was recorded for ${what}.`);
    return unrecorded(error, `${what} isn't recorded`);
  }

  // ── Previews (ADR-0020 §3–§4) ──────────────────────────────────────────────────────────────

  /** A port a runner may declare for its preview (`RunnerSpec.preview.port`). */
  const previewPort = (port: unknown): port is number =>
    typeof port === "number" && Number.isInteger(port) && port >= 1024 && port <= 65535;

  /**
   * Where a worker says its preview is served, as the coordinator records it (ADR-0020 §3, P2-R2
   * L3). The Run detail links to it, so it must be the reporting worker's own and nothing a
   * worker could point people elsewhere with:
   *
   * - a plain origin: `http` or `https`, no credential, path or query (the factory never puts
   *   secrets in URLs people share), with a port of the preview range;
   * - **solo mode** (no team directory): `http://127.0.0.1:<port>` only, where the one-process
   *   gate listens for the owner;
   * - **team mode**: on a name the transport proved for the worker's node. With
   *   `WorkerGrant.tailnetNames`, any of them (its host name, its MagicDNS name). Without them,
   *   a worker behind the relay is known by its node id alone, its tailnet host name, so a URL
   *   on its MagicDNS name can't be checked and is refused, saying so. A worker on this
   *   machine's socket, and this process's own, have no tailnet name: no preview (ADR-0020 §3).
   *
   * `origin`: the URL as recorded: scheme, host without a trailing dot, and port.
   */
  function previewUrl(
    given: unknown,
    worker: NodeId,
    grant: WorkerGrant | undefined,
    team: boolean,
  ): { ok: true; origin: string } | { ok: false; reason: string } {
    const no = (reason: string) => ({ ok: false as const, reason });
    const url = typeof given === "string" && given.length <= 2048 ? URL.parse(given) : null;
    if (
      url === null ||
      (url.protocol !== "http:" && url.protocol !== "https:") ||
      url.username !== "" ||
      url.password !== "" ||
      url.pathname !== "/" ||
      url.search !== "" ||
      url.hash !== ""
    )
      return no(
        "A preview's URL is a plain http or https origin, with no credential, path or query.",
      );
    const { first, last } = previewPorts;
    const port = url.port === "" ? Number.NaN : Number(url.port);
    if (!(port >= first && port <= last))
      return no(
        `A preview's URL names a port of the preview range, ${first} to ${last}${url.port === "" ? "" : `, not ${url.port}`}.`,
      );
    const host = hostName(url.hostname);
    if (!team) {
      if (url.protocol !== "http:" || host !== "127.0.0.1")
        return no(
          `In solo mode a preview is served on this machine only: http://127.0.0.1:${port}, not ${url.origin}.`,
        );
      return { ok: true, origin: `http://127.0.0.1:${port}` };
    }
    const proved = (grant?.tailnetNames ?? []).map(hostName).filter((n) => n !== "");
    const names = proved.length > 0 ? proved : grant?.relay ? [hostName(worker)] : [];
    if (names.length === 0)
      return no(
        `${worker} has no tailnet name at this coordinator (it isn't a worker on the tailnet), so it serves no preview.`,
      );
    if (!names.includes(host))
      return no(
        proved.length > 0
          ? `The preview's URL is on ${host}, not on ${worker}'s own tailnet name (${names.join(", ")}).`
          : `The preview's URL is on ${host}. This coordinator knows ${worker} only by its tailnet host name, ${names[0]}: its transport passed no other name, so a URL on any other, its MagicDNS name included, can't be checked.`,
      );
    return { ok: true, origin: `${url.protocol}//${host}:${port}` };
  }

  /**
   * Whether `identity` can be a person reaching a worker's preview gate: a tailnet user, as WhoIs
   * names the owner of a user node. A tagged node carries no user (its WhoIs login is
   * `tagged-devices`, its names are tags), so it is never one, whatever role the directory would
   * give an identity it doesn't know.
   */
  function personOnTailnet(identity: unknown): identity is Extract<Identity, { kind: "tailnet" }> {
    const i = identity as { kind?: unknown; login?: unknown; id?: unknown } | null;
    if (typeof i !== "object" || i === null || i.kind !== "tailnet") return false;
    if (typeof i.login !== "string" || i.login.trim() === "" || i.login.length > 320) return false;
    if (i.id !== undefined && (typeof i.id !== "string" || i.id === "")) return false;
    const login = i.login.trim().toLowerCase();
    return login !== "tagged-devices" && !login.startsWith("tag:");
  }

  // ── The service ────────────────────────────────────────────────────────────────────────────

  const service: WorkerService = {
    async hello(worker, hello) {
      const grant = grants.get(worker)?.grant;
      if (!grant) return refuse("not_allowed", `${worker} holds no worker grant here.`);
      if (hello.protocol !== 1)
        return refuse(
          "not_allowed",
          `This coordinator speaks worker protocol 1, not ${hello.protocol}.`,
        );
      const authority = await core.authority();
      if (authority.state !== "coordinator")
        return refuse("not_coordinator", "This node is a replica.", {
          ...(authority.following ? { coordinator: authority.following.coordinator } : {}),
        });
      // A person's machine runs nothing whose sandbox could reach the browser API as its owner.
      const providers = Array.isArray(hello.providers) ? hello.providers : [];
      const open = providers.filter((p) => !DEFAULT_DENY.has(p));
      if (grant.person && open.length > 0)
        return refuse(
          "not_allowed",
          `A person's own machine may offer only default-deny sandbox providers (docker, ssh), not ${open.join(", ")}; use a tagged node.`,
        );
      // Pools and tags come from the grant, never from hello (H8).
      const pools = offeredPools(hello, grant);
      if (pools.length === 0)
        return refuse("not_allowed", `${worker}'s grant allows none of the pools it offers.`);
      welcomed.set(worker, { hello, pools });
      kick();
      const welcome: WorkerWelcome = {
        coordinator: options.node ?? engine.options.node,
        epoch: authority.authority.epoch,
        pools,
        tags: grant.tags === "*" ? [] : [...grant.tags],
        leaseTtlMs: ttl,
        heartbeatMs,
        serverTime: clock(),
      };
      return ok(welcome);
    },

    claim: (worker, claim, signal) => claimFor(worker, claim, signal),

    async renew(worker, fence) {
      const owned = await own(worker, fence);
      if (!owned.ok) return owned;
      const rec = owned.value;
      // A closed lease's access is gone or going, and one being handed back is no longer the
      // worker's: neither is renewed (a cancel or a replayed claim's hand-back in progress).
      if (rec?.closed || rec?.handingBack) return stale(rec, "The lease has ended.");
      if (!rec) {
        // A lease this dispatcher never granted (one from before Phase 2): renewed, nothing more.
        const renewed = await core.leases.renew(fence, ttl);
        if (!renewed.ok) {
          if (renewed.error === "not-authority")
            return refuse("not_coordinator", "This node no longer renews leases.");
          return stale(rec, "The lease has ended.");
        }
        return ok({
          leaseId: `${fence.stream}:g${fence.generation}e${fence.epoch}` as LeaseId,
          expiresAt: renewed.lease.expires,
          ttlMs: ttl,
        });
      }
      // Its paths first (P2-F77, M2): the lease gets no time past the deadline its reservation
      // is confirmed for, so a context service that can't be reached lets the lease run out with
      // the reservation, never past it.
      const held = await pathsUntil(rec);
      // The renewal and the `renewed` marker in one transaction (P2-20 blocker 1), never past
      // the attempt's hard cap.
      const renewed = await takeUp(rec, held);
      if (!renewed.ok) {
        if (renewed.error === "not-authority")
          return refuse("not_coordinator", "This node no longer renews leases.");
        // Its reservation lapsed, with nothing confirming it since: the paths may be another
        // holder's by now, so the lease is over where an expired one is, whatever core's lease has
        // left. Core's lease is given up with the record's close; the sweep records the stall
        // (`lease.expired`), and the attempt is offered again, to take its paths afresh.
        if (renewed.error === "lapsed") {
          // A report being recorded holds the lease for its own checks, as it does from the
          // sweep: the attempt's work is over, and the report's close frees the paths.
          if (reporting.has(rec.leaseId))
            return refuse(
              "unavailable",
              "The lease's paths aren't confirmed, and its report is being recorded.",
              { retryAfterMs: heartbeatMs },
            );
          if ((await close(rec, "expired", { release: true })) === "not-authority")
            return refuse("not_coordinator", "This node no longer renews leases.");
          return stale(
            (await records.get(rec.leaseId)) ?? rec,
            "The lease ended with its path reservation, which nothing confirmed in time.",
          );
        }
        // Closed or being handed back meanwhile: whoever is doing it owns the cleanup.
        if (renewed.error === "refused")
          return stale((await records.get(rec.leaseId)) ?? rec, "The lease has ended.");
        await close(rec, "expired");
        return stale(rec, "The lease has ended.");
      }
      if (!rec.renewed) forgetReply(rec);
      // The attempt isn't the run's any more (a cancel, a timeout): stop it, and its access goes.
      const v = await engine.view(rec.runId);
      if (!current(v, rec)) {
        await close(rec, "canceled", { live: true, release: true });
        return notTheRuns();
      }
      // Core's expiry, which its limit holds within the deadline the paths are confirmed for
      // (P2-F81): no grant is moved past them.
      await extendAccess(rec, renewed.lease.expires);
      const guidance = await guidanceFor(v, rec);
      const renewal: LeaseRenewal = {
        leaseId: rec.leaseId,
        // The lease's deadline: its reservation's when that is sooner (P2-F77, M2).
        expiresAt: renewed.expires,
        // The time this renewal gave: the TTL, or less near the hard cap or the deadline its paths
        // are confirmed for, so the worker's own deadline never passes either.
        ttlMs: renewed.granted,
        // What people sent this attempt and no report has said delivered (ADR-0020 §5).
        ...(guidance.length > 0 ? { guidance } : {}),
      };
      return ok(renewal);
    },

    async pushes(worker, fence) {
      const owned = await own(worker, fence);
      if (!owned.ok) return owned;
      const rec = owned.value;
      if (!rec || !(await live(fence)).live) return stale(rec, "The lease has ended.");
      const proxy = access.git?.proxy;
      if (!rec.git || !proxy) return refuse("not_allowed", "This lease has no git session.");
      const pushes = await proxy.pushes(rec.git.sessionId);
      if (!pushes.ok)
        return refuse("unavailable", `can't read the push records: ${pushes.error.message}`, {
          retryAfterMs: heartbeatMs,
        });
      const evidence: PushEvidence = {
        leaseId: rec.leaseId,
        sessionId: rec.git.sessionId,
        // At most `PUSH_RECORDS`, and the cut marked: never truncated silently.
        pushes: boundedPushes(pushes.value),
        frozen: rec.git.frozen,
      };
      return ok(evidence);
    },

    async report(worker, fence, report) {
      const owned = await own(worker, fence);
      if (!owned.ok) return owned;
      const rec = owned.value;
      if (!rec)
        return refuse("stale_fence", "This coordinator granted no such lease.", {
          reason: "expired",
        });
      const digest = requestDigest({ worker, fence, report });
      // One report at a time per lease, so a retry racing its original waits for its answer.
      const previous = reporting.get(rec.leaseId);
      const run = (async () => {
        await previous?.catch(() => {});
        // The receipt before the fence (ADR-0018): the same bytes get the first answer, even
        // after the lease ended; other bytes under this lease are refused.
        const receipt = await core.receipt(`outcome:${rec.leaseId}`);
        // A branch's report is recorded under its lease, so its receipt names the worker (P2-R3d
        // H3). One recorded before that names none; its request digest names the worker and the
        // fence (P2-37).
        const by =
          receipt?.worker === worker ||
          (receipt?.worker === undefined && isBranchLease(rec.fence.stream));
        if (receipt)
          return receipt.request === digest && by
            ? ok({ leaseId: rec.leaseId, duplicate: true })
            : refuse("invalid_report", "A different report was recorded for this lease.");
        return record(rec, report, digest);
      })();
      reporting.set(rec.leaseId, run);
      try {
        const answer = await run;
        kick();
        return answer;
      } finally {
        if (reporting.get(rec.leaseId) === run) reporting.delete(rec.leaseId);
      }
    },

    /**
     * A lease handed back at shutdown. Writer authority first (R1c): a node that may not write
     * the log closes nothing and says so. Then, while the lease is live: the release is recorded
     * (a refusal is passed on to the worker, with nothing touched), its head is taken
     * (`finish`: core's lease still holds the attempt, so no other lease can push), its access
     * goes (each grant not confirmed revoked is kept for the sweep), and core's lease is
     * released, which offers the attempt again. The answer waits at most one heartbeat: a head
     * still being taken (a stalled freeze) is left to the sweep, with core's lease and the
     * session after it (P2-20 blocker 7).
     */
    async release(worker, fence, reason) {
      if (reason !== "shutdown")
        return refuse("not_allowed", "A lease is handed back only at shutdown.");
      const owned = await own(worker, fence);
      if (!owned.ok) return owned;
      const rec = owned.value;
      const gate = await writer(
        "This node may not write the log; the lease isn't handed back here, and runs out on its own.",
      );
      if (gate) return gate;
      if (!(await live(fence)).live) return stale(rec, "The lease has ended.");
      const leaseId =
        rec?.leaseId ?? (`${fence.stream}:g${fence.generation}e${fence.epoch}` as LeaseId);
      if (rec) {
        const released = await engine.handle({
          key: `release:${leaseId}`,
          stream: runStream(rec.runId),
          actor: SYSTEM.scheduler,
          body: { type: "lease_released", stage: rec.stage, leaseId },
        });
        if (!released.ok) return unrecorded(released.error, "the lease isn't handed back");
        // The head while core's lease still holds the attempt, then the lease, then the access.
        if ((await close(rec, "released", { live: true, release: true })) === "not-authority")
          return unrecorded("not-authority", "the lease isn't handed back");
      } else {
        const given = await core.leases.release(fence);
        if (!given.ok && given.error === "not-authority")
          return unrecorded(given.error, "the lease isn't handed back");
        kick();
      }
      const released: ReleaseAccepted = { leaseId };
      return ok(released);
    },

    /**
     * An attempt's harness events, for people watching it (ADR-0020 §5): appended to the ring
     * only under a live lease the caller holds that is still the run's. The lease's record is
     * read last, with nothing awaited between it and the append: a close marks the record before
     * it ends the lease's stream, so no batch lands after its stream ended.
     */
    async sessionEvents(worker, fence, events) {
      const owned = await own(worker, fence);
      if (!owned.ok) return owned;
      const rec = owned.value;
      if (!rec || rec.closed || rec.handingBack) return stale(rec, "The lease has ended.");
      if (!Array.isArray(events) || events.length > SESSION_BATCH || !events.every(harnessEvent))
        return refuse(
          "invalid_report",
          `A batch is at most ${SESSION_BATCH} harness events, each with its type, seq and turn.`,
        );
      if (!(await live(fence)).live) return stale(rec, "The lease has ended.");
      if (!current(await engine.view(rec.runId), rec)) return notTheRuns();
      const ring = options.sessions;
      const now = await records.get(rec.leaseId);
      if (!now || now.closed || now.handingBack) return stale(now ?? rec, "The lease has ended.");
      if (!ring) return ok({ accepted: 0 });
      const { runId, stage, leaseId } = rec;
      return ok({ accepted: ring.append({ runId, stage, leaseId }, events) });
    },

    /**
     * What the executor did with the guidance this lease's renewals carried (ADR-0020 §5):
     * `session.guidance_delivered`, once per guidance still waiting under the lease. Core admits
     * it under the lease's row in the transaction that records it, receipt first: an identical
     * retry gets its first answer even after the lease ended, and anything new under a lease
     * that ended, or that the run's attempt no longer names, records nothing (`stale_fence`).
     */
    async guidanceDelivered(worker, fence, delivered) {
      const owned = await own(worker, fence);
      if (!owned.ok) return owned;
      const rec = owned.value;
      if (!rec)
        return refuse("stale_fence", "This coordinator granted no such lease.", {
          reason: "expired",
        });
      const list = deliveries(delivered);
      if (!list)
        return refuse(
          "invalid_report",
          `A guidance report names at most ${SESSION_BATCH} guidance ids, each with what became of it.`,
        );
      if (list.length === 0) return ok({ recorded: 0 });
      const handled = await recordOutcome(
        {
          key: `guidance:${rec.leaseId}:${sha256Hex(canonical(list))}`,
          stream: runStream(rec.runId),
          actor: SYSTEM.scheduler,
          body: {
            type: "guidance_delivered",
            stage: rec.stage,
            leaseId: rec.leaseId,
            delivered: list,
          } as unknown as Json,
        },
        fence,
      );
      if (!handled.ok) return unrecordedUnder(rec, handled.error, "the guidance report");
      return ok({ recorded: handled.ids.length });
    },

    /**
     * An attempt's preview port is published (ADR-0020 §4): `preview.opened`, once per
     * `pv:<leaseId>:<port>`, under the lease's fence in the transaction that records it, receipt
     * first. A second report of a preview that is open (the same one retried, or one naming
     * another URL) is answered with its id and records nothing: the first report stands.
     */
    async previewOpened(worker, fence, preview) {
      const owned = await own(worker, fence);
      if (!owned.ok) return owned;
      const rec = owned.value;
      if (!rec)
        return refuse("stale_fence", "This coordinator granted no such lease.", {
          reason: "expired",
        });
      const { port, url } = (preview ?? {}) as { port?: unknown; url?: unknown };
      if (!previewPort(port))
        return refuse("invalid_report", "A preview names a sandbox port from 1024 to 65535.");
      // Only on the reporting worker's own name (P2-R2 L3): checked before anything is recorded,
      // against the grant its latest call proved and the mode the store is in now.
      const { directory } = await engine.runAndDirectory(rec.runId);
      const where = previewUrl(url, worker, grants.get(worker)?.grant, directory?.mode === "team");
      if (!where.ok) return refuse("invalid_report", where.reason);
      const previewId = previewIdOf(rec.leaseId, port);
      const handled = await recordOutcome(
        {
          key: `preview-opened:${previewId}`,
          stream: runStream(rec.runId),
          actor: SYSTEM.scheduler,
          body: {
            type: "preview_opened",
            stage: rec.stage,
            leaseId: rec.leaseId,
            port,
            url: where.origin,
            node: worker,
          } as unknown as Json,
        },
        fence,
      );
      if (handled.ok && handled.ids.length > 0) return ok({ previewId });
      if (!handled.ok && handled.error !== "key-conflict")
        return unrecordedUnder(rec, handled.error, "the preview");
      // Nothing recorded now: it is open already, or it may not be opened.
      const open = openPreviews(await engine.view(rec.runId), rec.leaseId);
      if (open.some((p) => p.previewId === previewId)) return ok({ previewId });
      return refuse(
        "invalid_report",
        "That preview isn't opened: it was reported failed, or the attempt serves too many.",
      );
    },

    /**
     * A preview stopped before its lease ended, or never opened (ADR-0020 §4): `preview.closed`
     * with reason `failed`, once, under the lease's fence. Only a preview of the caller's own
     * lease; the close at the lease's end is the decider's, in the transaction that ends it.
     */
    async previewClosed(worker, fence, closed) {
      const owned = await own(worker, fence);
      if (!owned.ok) return owned;
      const rec = owned.value;
      if (!rec)
        return refuse("stale_fence", "This coordinator granted no such lease.", {
          reason: "expired",
        });
      const { previewId, detail } = (closed ?? {}) as { previewId?: unknown; detail?: unknown };
      if (
        typeof previewId !== "string" ||
        parsePreviewId(previewId)?.leaseId !== rec.leaseId ||
        (detail !== undefined && typeof detail !== "string")
      )
        return refuse("invalid_report", "A lease closes only a preview of its own.");
      const handled = await recordOutcome(
        {
          key: `preview-closed:${previewId}`,
          stream: runStream(rec.runId),
          actor: SYSTEM.scheduler,
          body: {
            type: "preview_closed",
            stage: rec.stage,
            leaseId: rec.leaseId,
            previewId,
            ...(typeof detail === "string" ? { detail: detail.slice(0, 500) } : {}),
          } as unknown as Json,
        },
        fence,
      );
      // A retry that says something else of it: it was closed once, and stays so.
      if (!handled.ok && handled.error !== "key-conflict")
        return unrecordedUnder(rec, handled.error, "the preview's close");
      return ok({ previewId });
    },

    /**
     * Whether a person may open the lease's preview (ADR-0020 §3): the worker's preview gate asks
     * once per viewer. The run and the team's directory are read in one transaction, and the
     * lease last, so the answer is never for a lease that had ended when it was given.
     */
    async previewViewer(worker, fence, request) {
      const owned = await own(worker, fence);
      if (!owned.ok) return owned;
      const rec = owned.value;
      if (!rec || rec.closed || rec.handingBack) return stale(rec, "The lease has ended.");
      const no = (reason: string) => ok<PreviewViewer>({ allowed: false, reason });
      const { previewId, identity } = (request ?? {}) as {
        previewId?: unknown;
        identity?: unknown;
      };
      if (typeof previewId !== "string")
        return refuse("invalid_report", "A viewer check names the preview.");
      const { directory, run } = await engine.runAndDirectory(rec.runId);
      if (!current(run, rec) || !(await live(fence)).live)
        return stale((await records.get(rec.leaseId)) ?? rec, "The lease has ended.");
      if (!openPreviews(run, rec.leaseId).some((p) => p.previewId === previewId))
        return no("That preview isn't open under this lease.");
      // Solo mode's gate serves its owner on loopback and asks nothing: no directory, no answer.
      if (directory?.mode !== "team")
        return no("This factory has no team directory, so nobody is let in over the tailnet.");
      if (!personOnTailnet(identity))
        return no("Only a person's own tailnet node opens a preview, never a tagged node.");
      const principal = directory.resolve(identity);
      if (principal.kind !== "user" || !directory.can(principal, "read"))
        return no("The directory gives that identity no role that may read this run.");
      return ok<PreviewViewer>({ allowed: true, principal });
    },
  };

  // ── Lease blobs (`WORKER_ROUTES.blob`) ──────────────────────────────────────────────────────

  async function leaseFor(worker: NodeId, fence: Fence) {
    const owned = await own(worker, fence);
    if (!owned.ok) return owned;
    const rec = owned.value;
    if (!rec || !(await live(fence)).live) return stale(rec, "The lease has ended.");
    return ok(rec);
  }

  const blobs = {
    /** A blob the lease's request names (its inputs, feedback, resume archive). */
    async read(
      worker: NodeId,
      fence: Fence,
      hash: string,
    ): Promise<Result<{ content: Uint8Array; mediaType: string } | null, WorkerRefusal>> {
      const rec = await leaseFor(worker, fence);
      if (!rec.ok) return rec;
      if (!requestBlobs(rec.value.request).has(hash))
        return refuse("not_allowed", "The lease's request doesn't name that blob.");
      return ok(await engine.options.blobs.get(hash));
    },
    /**
     * An output uploaded under the lease. Its bytes must hash to `hash`; every upload, of bytes
     * already held too, records a receipt the report is checked against.
     */
    async write(
      worker: NodeId,
      fence: Fence,
      hash: string,
      content: Uint8Array,
      mediaType: string,
    ): Promise<Result<LeaseUpload, WorkerRefusal>> {
      const rec = await leaseFor(worker, fence);
      if (!rec.ok) return rec;
      if (hashBytes(content) !== hash)
        return refuse("invalid_report", "The bytes don't hash to the blob's name.");
      const existing = (await engine.options.blobs.get(hash)) !== null;
      if (!existing) await engine.options.blobs.put(content, mediaType);
      const receipt: LeaseUpload = {
        leaseId: rec.value.leaseId,
        fence,
        hash: hash as Sha256,
        sizeBytes: content.byteLength,
        mediaType,
        existing,
        at: clock(),
      };
      await records.upload(receipt);
      return ok(receipt);
    },
  };

  // ── The blackboard (P2-37) ──────────────────────────────────────────────────────────────────

  /**
   * The run's blackboard, for a fanout branch's live lease that shares one: read it, a page at a
   * time, or append a note naming the revision read. The decider refuses a note over a newer
   * revision, so a sibling's note is never lost unseen. The note's key is the lease and what it
   * says, so a retry lands once.
   *
   * P2-R3a H9: a read checks the lease and that the run's branch still runs under it in one
   * transaction, so a canceled branch reads nothing although its lease row hasn't run out. A note
   * is checked by the decider against the lease's expiry in the transaction that records it, and
   * an identical retry of a note that was recorded gets its first answer before any lease check.
   */
  const blackboard = {
    /**
     * At most `page.limit` notes (`BLACKBOARD_PAGE` by default, at most `BLACKBOARD_PAGE_MAX`),
     * from the first, or after the revision `page.after` names (a note's `digest`, P2-R3a L1).
     * `digest` is the board's head revision, which a note is written over; `next`, when more
     * notes follow, is the cursor of the next page.
     */
    async read(
      worker: NodeId,
      fence: Fence,
      page: { after?: string; limit?: number } = {},
    ): Promise<Result<{ notes: BlackboardNote[]; digest?: string; next?: string }, WorkerRefusal>> {
      const owned = await own(worker, fence);
      if (!owned.ok) return owned;
      const rec = owned.value;
      if (!rec) return stale(rec, "The lease has ended.");
      if (rec.stage.branch === undefined)
        return refuse("not_allowed", "This lease runs no fanout branch.");
      let board: RunView["blackboard"];
      let share: string | undefined;
      const read = await confirmCapped(rec.fence, rec.cap, async (tx) => {
        const v = await runIn(tx, rec.runId);
        const cur = agentAttempt(v, rec.stage);
        if (!current(v, rec) || cur?.phase !== "leased") return "ended";
        share = v?.fanout?.share;
        board = v?.blackboard;
        return undefined;
      });
      if (!read.ok) {
        if (read.error === "not-authority")
          return refuse("not_coordinator", "This node no longer serves the blackboard.");
        return stale(rec, "The lease has ended.");
      }
      // Only a fanout that shares one reads it: another fanout's branches work alone (P2-32b).
      if (share !== "blackboard")
        return refuse("not_allowed", "This lease's fanout shares no blackboard.");
      const paged = blackboardPage(board?.notes ?? [], page);
      if (!paged.ok) return refuse("invalid_report", paged.error);
      return ok({
        notes: paged.notes,
        ...(board ? { digest: board.digest } : {}),
        ...(paged.next === undefined ? {} : { next: paged.next }),
      });
    },
    async append(
      worker: NodeId,
      fence: Fence,
      note: { text: string; previousDigest?: string },
      callerBearer?: string,
    ): Promise<Result<{ noteId: string; digest: string }, WorkerRefusal>> {
      const owned = await own(worker, fence);
      if (!owned.ok) return owned;
      const rec = owned.value;
      if (!rec) return stale(rec, "The lease has ended.");
      const { runId, stage, leaseId } = rec;
      if (stage.branch === undefined)
        return refuse("not_allowed", "This lease runs no fanout branch.");
      const text = typeof note.text === "string" ? note.text : "";
      const previous = typeof note.previousDigest === "string" ? note.previousDigest : undefined;
      const said = canonical([text, previous ?? null]);
      const key = `note:${leaseId}:${sha256Hex(said)}`;
      /** The note this write recorded, by the event its command's receipt names. */
      const recorded = async () => {
        const ids = (await core.receipt(key))?.events ?? [];
        const id = ids[0];
        const event = id === undefined ? undefined : await store.transaction((tx) => tx.event(id));
        const p = event?.payload as { noteId?: string; digest?: string } | undefined;
        return p?.noteId !== undefined && p.digest !== undefined
          ? ok({ noteId: p.noteId, digest: p.digest })
          : undefined;
      };
      // A retry of a note that landed gets its first answer, whatever was written since, and
      // even once the lease has ended (receipt first, as a report's).
      const earlier = await recorded();
      if (earlier) return earlier;
      if (!(await live(fence)).live) return stale(rec, "The lease has ended.");
      // Not a stale lease: the decider says `not_applicable` for it, and this one is final.
      if ((await engine.view(runId))?.fanout?.share !== "blackboard")
        return refuse("not_allowed", "This lease's fanout shares no blackboard.");
      const guard = createSecretGuard();
      for (const value of access.credentials?.() ?? []) guard.addCredential(value);
      if (callerBearer) guard.addCredential(callerBearer);
      // After restart, factory-net sessions still use a loopback or Docker-reachable host,
      // a dispatcher-assigned id and a 32-byte base64url secret. Relays add /git.
      for (const [url, ipv4] of text.matchAll(
        /http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]|host\.docker\.internal|((?:\d{1,3}\.){3}\d{1,3})):\d{1,5}\/(?:git\/)?gs:[A-Za-z0-9._:-]{1,125}\/[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g,
      )) {
        if (ipv4 && !(isIPv4(ipv4) && /^(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\./.test(ipv4)))
          continue;
        for (const value of sessionUrlSecrets(url)) guard.addRedaction(value);
      }
      for (const { git, model } of handedOut.values()) {
        if (git) for (const value of sessionUrlSecrets(git.remoteUrl)) guard.addRedaction(value);
        if (model) guard.addRedaction(model.token);
      }
      const body = {
        type: "blackboard_append",
        stage,
        leaseId,
        text: guard.redact(text),
        ...(previous === undefined ? {} : { previousDigest: previous }),
      } as const;
      const lapsedOrStale = (code: string) => code === "not_applicable" || code === LEASE_LAPSED;
      const preview = await engine.preview(runId, body, SYSTEM.scheduler);
      if ("refusal" in preview)
        return lapsedOrStale(preview.refusal.code)
          ? stale(rec, preview.refusal.message)
          : refuse("invalid_report", preview.refusal.message);
      // Admitted under the branch's lease in the transaction that records it (P2-R3d H3): its
      // fence and current expiry, and the branch still holding it. The receipt keeps what the
      // worker said, so an identical retry is the same request.
      const handled = await engine.handleBranch(
        { key, stream: runStream(runId), actor: SYSTEM.scheduler, body: body as unknown as Json },
        fence,
        { digest: requestDigest({ worker, leaseId, note: said }) },
      );
      if (!handled.ok) {
        if (handled.error === "stale-fence") return stale(rec, "The lease has ended.");
        return unrecorded(handled.error, "the note isn't recorded");
      }
      return (
        (await recorded()) ??
        refuse("invalid_report", "The blackboard changed since it was read: read it again.")
      );
    },
  };

  // ── The sweep ──────────────────────────────────────────────────────────────────────────────

  /**
   * Reclaims attempts whose lease ran out, and revokes the access of every lease that is no
   * longer live. `skip`: leases a worker in this process is still running (it learns of a lost
   * lease from its own renewal). Returns whether it recorded anything.
   */
  async function sweep(opts: { skip?(leaseId: string): boolean } = {}): Promise<boolean> {
    const authority = await core.authority();
    if (authority.state !== "coordinator") return false;
    /** The one deadline the sweep's waits share: a heartbeat from its start (M1). */
    const deadline = mono() + heartbeatMs;
    let did = false;
    /** The adapters' work of every close and retry, waited for once, at most until `deadline`. */
    const adapters: Promise<unknown>[] = [];
    for (const runId of await engine.active()) {
      const v = await engine.view(runId);
      if (!v || TERMINAL.has(v.status)) continue;
      // The run's attempt, and each fanout branch's, under its own lease key.
      for (const cur of agentAttempts(v)) {
        if (cur.phase !== "leased" || !cur.lease || opts.skip?.(cur.lease.leaseId)) continue;
        const stream = runStream(runId);
        const leaseStream = leaseStreamOf(runId, cur.stage);
        const claimed = await core.leases.claim(leaseStream, SWEEPER, ttl);
        if (!claimed.ok) continue;
        const { lease } = claimed;
        const stalled = await engine.handle({
          key: `stall:${cur.lease.leaseId}`,
          stream,
          actor: SYSTEM.scheduler,
          body: { type: "lease_expired", stage: cur.stage, leaseId: cur.lease.leaseId },
        });
        await core.leases.release({
          stream: leaseStream,
          holder: lease.holder,
          epoch: lease.epoch,
          generation: lease.generation,
        });
        if (stalled.ok) did = true;
        const old = await records.get(cur.lease.leaseId);
        if (old && !old.closed) await close(old, "expired", { into: adapters });
      }
    }
    // Within one heartbeat of a lease's expiry, and at startup before the data plane opens. A
    // live lease is checked against the run too (H7): one whose attempt is no longer the run's (a
    // cancel) loses its access now, even if its worker has stopped renewing.
    for (const rec of await records.open()) {
      if (
        opts.skip?.(rec.leaseId) ||
        granting.has(slotOf(rec.runId, rec.stage)) ||
        reporting.has(rec.leaseId)
      )
        continue;
      if (!(await live(rec.fence)).live) {
        await close(rec, "expired", { into: adapters });
        continue;
      }
      if (current(await engine.view(rec.runId), rec)) continue;
      await close(rec, "canceled", { live: true, release: true, into: adapters });
    }
    adapters.push(...(await retryRevocations()));
    await awhile(Promise.all(adapters), deadline);
    if (did) kick();
    return did;
  }

  return {
    ...service,
    ineligibleFor,
    /**
     * Who the transport proved a worker is, and what its grant allows. Called before each call.
     * `check`: how to ask for its grant again when one of its claims is about to be assigned (H8);
     * required for a worker behind the relay, whose claims are refused without one.
     */
    admit<P>(worker: NodeId, grant: WorkerGrant, check?: GrantCheck<P>) {
      grants.set(worker, check ? { grant, check } : { grant });
    },
    /** What is kept for a worker between its calls: its grant and its check (tests, the node list). */
    admitted: (worker: NodeId) => grants.get(worker),
    claimRun,
    /**
     * The path reservations attempts take from now on (`DispatcherOptions.reservations`), for a
     * port built once the dispatcher exists (`factory up`'s, over the context service).
     */
    reserveThrough(port: PathReservations | undefined) {
      reservations = port;
    },
    /**
     * The tailnet ports a preview's URL may name from now on (`DispatcherOptions.previewPorts`):
     * the team's `--preview-ports` range. A range that isn't one leaves the ports as they were.
     */
    previewsOn(range: { first: number; last: number }) {
      previewPorts = portRange(range) ?? previewPorts;
    },
    sweep,
    blobs,
    blackboard,
    kick,
    acceptedHead,
    /** The durable record of a lease (tests, the node list). */
    lease: (leaseId: string) => records.get(leaseId),
  };
}

export type Dispatcher = ReturnType<typeof createDispatcher>;

/** The shape of an outcome, as far as recording it needs; the decider checks the rest. */
export function validOutcome(o: unknown): o is AgentStageOutcome {
  if (typeof o !== "object" || o === null) return false;
  const x = o as Record<string, unknown>;
  const usage = x.usage as Record<string, unknown> | undefined;
  if (typeof usage !== "object" || usage === null || typeof usage.costUsd !== "number")
    return false;
  if (
    x.notes !== undefined &&
    !(Array.isArray(x.notes) && x.notes.every((n) => typeof n === "string"))
  )
    return false;
  const str = (v: unknown) => typeof v === "string";
  const ref = (v: unknown) =>
    v === undefined || (typeof v === "object" && v !== null && str((v as { hash?: unknown }).hash));
  switch (x.kind) {
    case "submitted":
      return (
        Array.isArray(x.artifacts) &&
        x.artifacts.every(
          (a) =>
            typeof a === "object" &&
            a !== null &&
            str((a as ProducedArtifact).name) &&
            str((a as ProducedArtifact).type) &&
            str((a as ProducedArtifact).hash),
        ) &&
        ref(x.transcript)
      );
    case "question":
      return (
        str(x.questionId) &&
        str(x.question) &&
        typeof x.resume === "object" &&
        x.resume !== null &&
        ref(x.transcript)
      );
    case "no_op":
      return str(x.reason) && ref(x.transcript);
    case "budget_exceeded":
      return ref(x.transcript);
    case "failed": {
      const e = x.error as Record<string, unknown> | undefined;
      return (
        typeof e === "object" &&
        e !== null &&
        str(e.code) &&
        str(e.message) &&
        typeof x.retryable === "boolean" &&
        ref(x.transcript)
      );
    }
    case "canceled":
      return true;
    default:
      return false;
  }
}
