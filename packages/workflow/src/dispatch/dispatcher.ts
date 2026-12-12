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

import type { NodeId } from "@agentrail/contracts";
import type { PathReservations, WorkClaim, WorkerHello, WorkerService } from "../contract.ts";
import type { RunView } from "../state.ts";
import { claimFor, claimRun } from "./claim.ts";
import { close, drainForHandoff, release } from "./close.ts";
import { createDispatchContext, kick } from "./context.ts";
import { controlService } from "./control.ts";
import { ineligibleFor, type MatchingGrant, welcomeWorker } from "./matching.ts";
import { type DispatcherOptions, type GrantCheck, portRange, type WorkerGrant } from "./options.ts";
import { previewClosed, previewOpened, previewViewer } from "./previews.ts";
import { acceptedHead, pushes } from "./push-evidence.ts";
import { renew } from "./renewal.ts";
import { submitReport } from "./reports.ts";
import { reviewService } from "./review-previews.ts";
import { guidanceDelivered, sessionEvents } from "./sessions.ts";
import { sweep } from "./sweep.ts";
import { leaseBlackboard, leaseBlobs, workerSecretGuard } from "./worker-data.ts";

export function createDispatcher(options: DispatcherOptions) {
  const context = createDispatchContext(options);
  const reviews = reviewService(context);
  const control = controlService(context);
  const { grants, records } = context;
  const service: WorkerService = {
    hello: (worker, hello) => {
      if (!options.engine.options.directory && hello.commandControl) {
        const { commandControl: _, ...solo } = hello;
        return welcomeWorker(context, worker, solo);
      }
      return welcomeWorker(context, worker, hello);
    },
    claim: (worker, claim, signal) => claimFor(context, worker, claim, signal),
    renew: (worker, fence) =>
      fence.stream.startsWith("review:")
        ? reviews.renew(worker, fence)
        : renew(context, worker, fence),
    pushes: (worker, fence) => pushes(context, worker, fence),
    report: (worker, fence, report) => submitReport(context, worker, fence, report),
    release: (worker, fence, reason) =>
      fence.stream.startsWith("review:")
        ? reviews.release(worker, fence)
        : release(context, worker, fence, reason),
    sessionEvents: (worker, fence, events) => sessionEvents(context, worker, fence, events),
    guidanceDelivered: (worker, fence, delivered) =>
      guidanceDelivered(context, worker, fence, delivered),
    previewOpened: (worker, fence, preview) =>
      fence.stream.startsWith("review:")
        ? reviews.publish(worker, fence, preview)
        : previewOpened(context, worker, fence, preview),
    previewClosed: (worker, fence, closed) =>
      fence.stream.startsWith("review:")
        ? reviews.failed(worker, fence, closed.previewId)
        : previewClosed(context, worker, fence, closed),
    previewViewer: (worker, fence, request) =>
      fence.stream.startsWith("review:")
        ? reviews.viewer(worker, fence, request)
        : previewViewer(context, worker, fence, request),
  };
  return {
    ...service,
    async revokeRunAccess(runId: string) {
      // The open index includes grants issued before a coordinator restart. Close records
      // first so a grant arriving late follows the normal tombstone/revocation path.
      const recordsToClose = [...(await records.open()), ...(await records.unrevoked())].filter(
        (r) => r.runId === runId,
      );
      for (const rec of recordsToClose) {
        if ((await close(context, rec, "canceled", { release: true })) === "not-authority")
          throw Error("Coordinator lost writer authority.");
      }
      if ((await records.unrevoked()).some((r) => r.runId === runId))
        throw Error("Run still has outstanding lease revocations.");
    },
    drainForHandoff: (operation: string, deadline: number) =>
      drainForHandoff(context, operation, deadline),
    reviews,
    reviewClaim: reviews.claim,
    control,
    controlPoll: control.poll,
    controlReply: control.reply,
    ineligibleFor: (view: RunView, grant: MatchingGrant, hello: WorkerHello) =>
      ineligibleFor(context, view, grant, hello),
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
    claimRun: (runId: string, worker: NodeId, claim: WorkClaim, signal: AbortSignal) =>
      claimRun(context, runId, worker, claim, signal),
    /**
     * The path reservations attempts take from now on (`DispatcherOptions.reservations`), for a
     * port built once the dispatcher exists (`factory up`'s, over the context service).
     */
    reserveThrough(port: PathReservations | undefined) {
      context.reservations = port;
    },
    /**
     * The tailnet ports a preview's URL may name from now on (`DispatcherOptions.previewPorts`):
     * the team's `--preview-ports` range. A range that isn't one leaves the ports as they were.
     */
    previewsOn(range: { first: number; last: number }) {
      context.previewPorts = portRange(range) ?? context.previewPorts;
    },
    sweep: (opts: { skip?(leaseId: string): boolean } = {}) =>
      Promise.allSettled([reviews.sweep(), control.sweep()]).then((results) => {
        for (const r of results) if (r.status === "rejected") context.onError(r.reason);
        return sweep(context, opts);
      }),
    blobs: leaseBlobs(context),
    blackboard: leaseBlackboard(context),
    /** Peer questions use the same credential guard as shared branch notes. */
    redactWorkerText(text: string, bearer: string) {
      return workerSecretGuard(context, text, bearer).redact(text);
    },
    kick: () => kick(context),
    acceptedHead: (runId: string, ref: string) => acceptedHead(context, runId, ref),
    /** The durable record of a lease (tests, the node list). */
    lease: (leaseId: string) => records.get(leaseId),
  };
}

export type Dispatcher = ReturnType<typeof createDispatcher>;
