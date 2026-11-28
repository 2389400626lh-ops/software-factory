# ADR-0014: Coordinator and worker processes

- **Status:** proposed
- **Date:** 2026-11-25 (revised in P2-00b after the [P2-R0 review](../reviews/p2-r0-design.md), and in P2-00c after the [P2-R0b re-check](../reviews/p2-r0b-recheck.md))
- **Task:** P2-00, P2-00b, P2-00c · **Author:** design agent, Claude Opus 5.5
- **Plan sections:** docs/architecture-plan.md §5.2 (leases, outbox, timers), §5.3 (workers pull work), §5.9 (offline nodes), §5.6 (credentials stay outside the sandbox)
- **Related:** ADR-0013 (sync), ADR-0018 (coordinator identity, restart and effects), ADR-0011 and ADR-0012 (sandbox egress), ADR-0006 (gateway and broker)

## Question

How do the coordinator and its workers become separate processes, on one machine or across a tailnet? Specifically:

- how a worker joins;
- what a worker may tell the coordinator;
- how leases, heartbeats and fencing work across processes;
- what happens to an attempt in flight when its worker dies, or the coordinator restarts.

Phase 2 has one coordinator per team (ADR-0018). Changing coordinator is Phase 3.

## What exists

From the code, not run:

- **The scheduler already works like a worker.** `createScheduler` (`packages/workflow/src/scheduler.ts`) runs agent stages as a worker with a `workerId`:
  1. it claims core's lease on the run stream (`core.leases.claim`, default TTL 60 s, heartbeat a third of that and at least 1 s);
  2. it records `lease.granted` with `worker`;
  3. it builds the `AgentStageRequest` (repo, inputs, resume bundle, limits);
  4. it runs the `AgentStageExecutor` with a heartbeat that renews the lease and aborts on loss;
  5. it stores the resume bundle, describes the pushed change, and records `agent_outcome` through `handleWorker(command, fence)`.
- **An expired lease is reclaimed.** `reclaim` claims it, records `lease_expired` (the run goes `stalled`), and re-runs the attempt from the last stored resume bundle.
- **Core's checks.**
  - `handleWorker` refuses a stale fence (`stale-fence`) and any command but `agent_outcome` (`workerCommand`).
  - A fence is `{ stream, holder, epoch, generation }`. `permits` requires all four to match the current lease, and the lease's generation to equal the store's.
  - `handle` checks the fence before it reads the receipt, so a worker retrying a report that already committed gets `stale-fence` once the lease has ended.
- **The lease id leaves out the generation:** `<runId>:<stage>:<attempt>:lease<epoch>` (`scheduler.ts`). Phase 2's `LeaseId` adds it, so the id names the full fence.
- **The git proxy** (`go/factory-net/internal/gitproxy/session.go`):
  - A session has a fixed `ExpiresAt`. Reopening it with a later expiry is `ErrConflict`.
  - The data URL is `http://<addr>/<session id>/<secret>`.
  - `Revoke` deletes the session, and its push records with it.
  - The management API (`/git/sessions…`) is on factory-net's Unix socket only.
- **The agent stage reads push records itself.** The executor calls `GitProxy.pushes` to confirm its push and to fail on a refused one, and accepts an unchanged head an earlier attempt pushed (`continued`) after checking the remote tip, with no push in its own session (`packages/agent-stage/src/executor.ts`, `pushChange`).
- **factory-net's data plane** (P2-06, merged) forwards a remote worker's relay traffic only under a **data-plane grant**: the worker's stable node id, the git session id and the model token, with an expiry the coordinator renews (`renewGrant`, later only) and revokes (`packages/net/src/data-plane.ts`).
- **The broker** (P2-07, merged) holds a lease deadline per run token, which renewal moves later within the cap, and refuses exchange past it (`packages/broker/src/lease.ts`).
- **The model proxy** routes `/anthropic/…` and `/openai/…` (`packages/model-proxy/src/proxy.ts`).
- **The catalog has the events:** `lease.granted|renewed|released|expired|conflict_detected` and `coordinator.epoch_bumped`.

## Options considered

| Option | For | Against |
| --- | --- | --- |
| **Workers call a fenced RPC (`WorkerService`); the coordinator writes every event** (chosen) | Phase 1's scheduler and `handleWorker` carry over nearly unchanged. Fencing sits in one place. The coordinator checks what a worker claims (the push, the uploads) before recording it | Nothing a worker does counts until the coordinator records it. Reports wait in the worker's local outbox while it is offline |
| Workers write report events to their own node stream; the coordinator ingests them and reacts | Matches §5.9's wording; the worker's log is its buffer | Gapless ingest means a stale event must be accepted or it blocks every later one. Fencing moves into a reaction hook. The coordinator's checks are I/O that can't run inside the ingest transaction |
| **Credentials and proxies stay at the coordinator; workers relay the sandbox's git and model traffic** (chosen) | No upstream credential on a worker host. The coordinator fences pushes and spend per lease by revoking that lease's session and token | Model and git traffic make a round trip through the coordinator; a coordinator outage stalls running turns (it holds the leases anyway) |
| Each worker runs its own git and model proxies, with short-lived upstream credentials from the coordinator | No round trip | A model API key can't be scoped or shortened, so a compromised worker host leaks it. Revocation at lease end would depend on the worker |

## Decision

**GO WITH CONDITIONS.**

### Processes

| Command | Runs |
| --- | --- |
| `factory up` (solo, as today) | Everything in one process. The scheduler calls `WorkerService` in-process: one code path |
| `factory up --serve-workers` (coordinator) | The engine, outbox, timers, effectors, gate passes, model proxy, git proxy (later the broker and gateway), the browser API, the sync listener (ADR-0013), and the data plane (below) |
| `factory worker --coordinator <addr>…` | The worker loop, the `AgentStageExecutor` and sandbox providers, the egress gateway, the coordinator relay, and a small local store for unsent reports and the highest epoch seen |
| `factory replica --coordinator <addr>` | The replicator and a read-only server for its owner only: the owner socket and `factory login` sessions (ADR-0013) |

Gate passes stay on the coordinator in Phase 2 (they record `gate.*` events as they go). Moving them to a verifier pool would add a fenced `gate_pass_report` to the allowlist; that is a later task.

### Joining

1. **The coordinator.** The worker is started with the coordinator's address: `unix:<path>`, or a tailnet host name. It sends hello (`WORKER_ROUTES.hello`), and binds the coordinator's node id and key from the first welcome; another key at that address is refused.
2. **Identity.** The transport proves who the worker is (ADR-0013):
   - on the tailnet, a tagged node with a `worker` grant, or a person's node with such a grant;
   - its node id is the tailnet host name, bound to the node's stable key.
3. **Pools and tags come from the grant** (H8). The welcome's pools are the offered pools cut down to the grant's `pools`. Its `tags` are the grant's. A pool's `worker_tags` match against those tags only: a worker can't declare its own, because tags decide where sensitive work may run. `WorkerHello` has no tags.
4. **The welcome** carries:
   - the coordinator's node id and epoch;
   - the pools and tags;
   - the lease TTL and the heartbeat.
5. **A person's own machine as a worker** may offer only sandbox providers that enforce default-deny egress: Docker with the egress gateway (ADR-0011), or SSH under ADR-0012. A sandbox on such a host can reach only the relay's two path prefixes, never the coordinator's browser API, where its owner's WhoIs identity would act for them (ADR-0015). A worker that offers any other provider must be a tagged node.

### Claiming and the request

- **Claims are long-polls:** `claim(worker, { claimId, free, pools, waitMs })`.
- **The coordinator's dispatcher matches:**
  - a ready agent attempt;
  - its pool in the worker's granted pools;
  - the pool's `worker_tags` ⊆ the grant's tags;
  - the provider and harness available on the worker.

  It grants only in `coordinator` state (ADR-0018).
- **The dispatcher then:**
  1. claims core's lease, with `holder` = the worker's node id;
  2. records `lease.granted`, with `leaseId = <runId>:<stage>:<attempt>:g<generation>e<epoch>` and `worker` = the node id, so the grant names the full fence;
  3. builds the `AgentStageRequest` exactly as the one-process scheduler does, and keeps it, keyed by lease id;
  4. opens the attempt's git session (the push ref), mints a model-proxy token, and for a remote worker installs a data-plane grant binding its node to both, each expiring with the lease and within the hard cap (ADR-0018), and keeps their ids;
  5. answers `AttemptAssignment { claimId, lease, request, access }`, with `lease.remainingMs` equal to the TTL.
- **Failure paths.**
  - A grant that fails after the claim (the session, the token or the data-plane grant) revokes what it opened, records `lease.released`, releases the lease, and answers `unavailable`.
  - Without a retry, the lease expires after its TTL and is reclaimed.
- **A retried claim (problem 6).** A lost reply mustn't strand a lease, and a retry mustn't hand credentials to anyone else or revive anything:
  - The coordinator keeps each assignment it sent, in memory, keyed by **the authenticated worker and the `claimId`**, until the lease's first renewal. A claim from another worker with the same id never matches.
  - Before answering from it, the coordinator checks **the live fence**: the lease is still current and held by that worker. If not, it answers `stale_fence`, and no credential leaves.
  - The answer carries **the time left**, `lease.remainingMs`. The worker's first deadline is the earlier of its first send of that `claimId` plus `ttlMs` and this answer's send plus `remainingMs`, each less the margin. So a retry never extends the lease on the worker's side.
  - **After a coordinator restart** only the ids of the session, token and grant survive, never their secrets. A retried claim whose assignment didn't survive revokes them, releases the lease (`lease.released`) and answers `stale_fence` with `reason: "released"`. The worker never received the assignment, so nothing ran, and the attempt is offered again at once.
- **Lease-scoped access.** The token, the session and the grant belong to this lease, not the run. The worker holds the secrets in memory only.

### The handover, bounded (P2-F25, P2-F26b; reviews P2-R1d, P2-R1e)

Between a claim and the assignment the coordinator holds a lease it hasn't handed out yet. Four review rounds found ways for that window to hand out an expired lease, keep a lease alive behind a stalled adapter, or clean up after losing authority. The handover is now three bounded steps, each renewing the lease while it runs:

1. **Prepare the request** (the GitHub lookups that build the agent stage request), bounded by `requestPrepareMs` (120 s). Past it, the claim is refused, the lease is handed back, and the attempt fails retryable (`request_timeout`).
2. **Grant and open access** (the grant re-check, the git session, the model token, the data-plane grant, the broker), bounded by `min(ttl / 2, 10 s)` from the end of step 1. Past it, renewal stops, the claim is refused and handed back, and any access that completes later is revoked on arrival.
3. **Commit,** in one store transaction under writer authority. Every grant is moved to the lease's new expiry and each move confirmed. The fence is checked, and the assignment goes out only if the lease and every grant have at least a quarter of the TTL left. The reply carries the confirmed `remainingMs` and expiries.

**Round 6 (P2-F27, review P2-R1f):**
- **A lease never shortens.** Core's `renew` keeps the later of the current expiry and `now + ttl`. A replay's final commit *reads* the lease (`confirm`) instead of renewing it, and is refused when a heartbeat has already taken up its assignment.
- **The commit is authorised against the run.** The same transaction checks that the lease's record is open and that the run's current stage, attempt and lease are this lease's. A cancelled attempt is handed back, never out.
- **A close frees capacity first.** The record is marked closed with every grant still owed, under writer authority, then the pool slot and core's lease are released, and only then are the adapters asked. Each grant clears its own debt; the sweep retries what is owed, skipping revocations still in flight.
- **The broker answers plainly:** `renewed` (with its deadline), `no_token`, or `ended`. Its deadline is part of the quarter-TTL minimum, in milliseconds.
- **Access work runs only under writer authority** (`leases.under`). Model token ids are the dispatcher's (`mt:<leaseId>`), recorded before the mint, so the current writer can revoke a token whose answer it never saw. A late grant re-checks authority on arrival.
- **A refused release stops cleanup:** the refusal goes back to the worker, the lease runs out, and the sweep records the stall.

**Round 7 (P2-F28, the P2-20 blockers):**
- **A replayed claim's hand-back is conditional (blocker 1).** A heartbeat or a report writes the lease's `renewed` marker in the transaction that renews core's lease. A replayed claim that hands its attempt back (its deadline passed, its grant or pool gone, too little time left), live or after a restart, first checks in one transaction, under writer authority and the fence, that the assignment was never taken up, and marks it `handingBack`. From then on no renewal or report takes the lease up. A heartbeat that got there first leaves the replay refused (`stale_fence`) and the lease as it was.
- **Git sessions have the coordinator's ids (blocker 5).** A lease's session opens as `gs:<leaseId>` (`gs:` and the lease id's SHA-256 when that wouldn't fit the id's 128 characters), recorded under writer authority before the open. A writer that lost the open's answer (a timeout, a restart) closes the session by that id. A proxy that answers with an id of its own (Phase 1's) has that one recorded. factory-net opens a known id again only for an identical request, and keeps a closed id until its cap (P2-F29).
- **A late grant re-checks the release (blocker 8).** A grant arriving after its handover ended is recorded, and revoked on arrival only if the lease's cleanup has begun: its record closed, its release recorded (`release:<leaseId>`'s receipt), or its fence gone. After a release the log refused (`clock-ahead`), the lease still stands, so its late grant goes with the lease's other grants when the sweep closes it.
- **The handover's minimum time left** is a quarter of the lease's term, `min(TTL, cap − grant time)` (P2-F38): with a TTL longer than 4/3 of the cap, a quarter of the TTL could never be left.

**Losing authority is not a failure of ours.** A `not-authority` answer at any step returns `not_coordinator` and touches nothing: the current writer owns cleanup. Only our own refusals (deadline, too little time, a grant gone, access that failed) record `lease.released`, then revoke and release. A cached claim reply goes through the same grant, pool and commit checks before it is returned.

### Heartbeats and the worker's own deadline (M1)

- **Renew every `heartbeatMs`.**
- **Every renewal moves the access with the lease,** later only and within the hard cap, and **the lease itself never past the cap** (P2-F28). Near the cap a renewal gives `cap − now`, and its answer says so (`LeaseRenewal.ttlMs`); the cap is an absolute deadline core enforces in the transaction that renews or confirms the fence, on that transaction's clock: the stored fence, a renewal's answer and report admission all end there, and at the cap a renewal is refused (P2-F38). A lease whose attempt holds path reservations ends at the reservation's last confirmed deadline the same way (Wave 4, P2-F77 and P2-F81; ADR-0018). The coordinator renews the data-plane grant, extends the git session (plus one TTL, within the cap) and renews the broker lease; when renewals stop, each lapses on its own clock (ADR-0018).
- **The worker keeps its own deadline, on two clocks, monotonic and wall:**
  - The first deadline is the send time of the claim request the coordinator confirmed (the one that returned the assignment), plus the smaller of `remainingMs` and `ttlMs`, less a margin (the larger of 2 s and a tenth of the TTL). `remainingMs` is the confirmed time left at the coordinator's final handover check (above), so the worker's deadline is never later than the coordinator's. When a claim's round trip is longer than the margin (a long poll, then up to 120 s of preparation and the handover), the worker replays the same claim id and times its deadline from that confirming replay (P2-F26b).
  - Each renewal reply that arrives **before** the current deadline moves it to that renewal's send time plus the smaller of the lease's TTL and the reply's `ttlMs`, less the margin, so a renewal near the cap keeps the worker's deadline within it. Only replies to the latest-sent renewal count, so replies arriving out of order can't move it back.
  - A reply that arrives after the deadline is ignored. The attempt is already being stopped, and nothing revives it.
- **Both clocks.** The worker stops when either deadline passes:
  - on macOS the monotonic clock pauses while a laptop sleeps, but the wall clock doesn't, so a laptop that slept past its lease stops at once on waking;
  - a wall clock set back is still bounded by the monotonic deadline.
- **A claim reply that arrives after its own deadline** is released at once, unrun.
- **At the deadline** the worker aborts the executor and keeps what it has. It reports later; the report will be refused as stale, and that is fine.
- **The coordinator enforces the deadline anyway.** The lease's grants lapse at its expiry on factory-net's and the broker's clocks, and the coordinator revokes them within one heartbeat of it and before it grants the attempt again. A worker past its lease can't push or spend, whatever its clocks say, even if the coordinator has stopped.

### What a worker may tell the coordinator

- **Workers never call `handleWorker` themselves.** `WorkerService` does, on their behalf, with their fence.
- **The allowlist (`workerCommand`) stays `agent_outcome` only.**
- **Uploads.** The worker uploads every blob its outcome names through `WORKER_ROUTES.blob` (PUT) under its lease. The coordinator checks the hash and the size, and writes an `UploadReceipt` keyed by the lease's full fence. It writes one even when it already held the bytes. Reads under the lease (GET) serve only what the lease's request names.
- **Push evidence for the worker (problem 7).** The executor can't reach the git proxy's management socket from a remote host, so it reads its own lease's push records through `WorkerService.pushes` (`WORKER_ROUTES.pushes`): the coordinator checks that the fence is live and held by the caller, and reads that one session's records through factory-net's management socket (`PushEvidence`). The worker's `GitProxy` adapter serves `pushes` from it, so `refusedPushes` and the push confirmation work unchanged. Nothing else of the management API is reachable.
- **At most 256 push records per session** (P2-F28). The coordinator keeps (in the lease's snapshot) and serves (`WorkerService.pushes`) at most 256 records, factory-net's own limit, past which factory-net refuses every push (`record_limit`) and only counts it. A proxy that answers more is cut to 256 with a `record_limit` marker of the coordinator's. Either way the evidence is incomplete: a `git/change` checked against it is `invalid_report`, no head is taken from it on close, and the executor sees a refused push. Past 256 records a session's change is refused, never checked against a list cut short.
- **Before recording a report, the coordinator (H7, problem 7):**
  1. checks the fence is current and its holder is the calling node;
  2. **freezes the lease's git session** (`GitProxy.freeze`): further pushes are refused and recorded as `frozen`, so nothing can land after the evidence is read;
  3. **snapshots** the session's push records, and keeps the snapshot by lease id;
  4. checks every blob the outcome names has an upload receipt under this lease, with that hash and size;
  5. for a `git/change`, checks the artifact equals the one the coordinator builds itself:
     - `repo`, `baseRef` and `baseSha` come from the request it kept;
     - `ref` is the request's `pushRef`;
     - `headSha` is the `newSha` of the frozen snapshot's last accepted push to that ref; or, **when this session pushed nothing to it, the run's `AcceptedHead` for that ref**: the head an earlier lease pushed, with that lease, its session and its push record as provenance. This is Phase 1's resume path, where the agent's head is unchanged and the executor confirmed the remote tip without pushing;
     - any reported field that differs is `invalid_report`, and the hash is computed from the coordinator's tuple;
  6. checks the report is within size limits and validates.
- **Then it records.** It describes the change, as the scheduler does today, and records `agent_outcome` under the fence, with the run's new `AcceptedHead` in the same transaction. The receipt key is `outcome:<leaseId>`, and the receipt holds the digest of the worker's request. Then it closes the session; the snapshot survives the close.
- **Accepted heads.** One is written whenever a frozen snapshot of a *live* lease's session holds an accepted push: on an accepted report, and when the coordinator closes a live lease's session after a hand-back the log took (a release). A cancel's push is kept only as evidence, in the lease's frozen snapshot, and never becomes the head (Wave 3d, P2-F67). A push by a session whose lease had already ended never becomes one, so a stale worker can't move the head a resumed attempt is checked against.
- **A live lease's close owes its head durably** (P2-F28, blockers 3 and 7). The transaction that marks the lease's record closed also records the head as owed (`closing`). The head is taken (freeze, snapshot, accept under the live fence), then core's lease is released, then the session is revoked, in that order. A caller (a release, a renewal that found a cancel, the sweep) waits at most one heartbeat for all of it; what is left (a stalled freeze, a restart in between) the next sweep resumes while the fence is live. Once the lease has ended, the head can't be accepted any more: the sweep releases nothing and revokes the session. A close whose freeze stalls can hold core's lease, and so delay offering the attempt again, by up to one TTL. The snapshot is kept with its session id, freeze proof and completeness: a close resumed after a restart takes its head from that snapshot even when factory-net has lost the session, and the head is accepted in the transaction that checks the live fence and marks the head step done, so it is taken once. The sweep waits one heartbeat in all, from its start (P2-F38).
- **Retries.** Core reads the receipt before the fence (ADR-0018), and compares the retry's request digest, `{ worker, fence, report }` in canonical JSON, with the receipt's, not the command the coordinator enriched:
  - an identical retried report gets `{ duplicate: true }`, even after the lease has ended;
  - a different report under the same lease is `invalid_report`;
  - a new report under a fence core refuses is `stale_fence`.
- **A refused report** leaves the session frozen. The lease runs out, and the attempt is reclaimed and re-run with a new session.
- **Stale reports.** If another lease was granted for the same attempt in the meantime, the coordinator records `lease.conflict_detected` naming both leases, once (key `conflict:<stale>:<current>`), so the UI shows that the attempt ran twice (§5.9). The stale report's blobs stay unreferenced and are collected.
- **Wire.** Every answer is a `Result` with a JSON value: `ReportAccepted`, `ReleaseAccepted`, `LeaseRenewal`.

### When a worker dies or goes offline

1. **Heartbeats stop.** The worker's deadline passes, if it is alive to notice.
2. **The lease's grants lapse** at its expiry on their own clocks, and the coordinator revokes them within one heartbeat of it.
3. **The coordinator reclaims the attempt** when a worker is free: it records `lease_expired` (the run shows `stalled`) and offers the attempt again with the last stored resume bundle. Commits already pushed are on the run's branch at the forge.
4. **A worker that comes back** finds its renewal refused (`stale_fence`, `reason: "expired"` or `"reclaimed"`). It drops the attempt and reports what it has. That report is refused, and recorded as a conflict if the attempt was granted again.
5. **Nothing duplicates.** The worker performed no effect: effects run only at the coordinator. Its sandbox's pushes went through a session that is now closed, to a ref only its run uses.

### When the coordinator restarts

- **Durable:** the lease table, its access records (ids, never secrets), upload receipts, push snapshots, accepted heads, the outbox with its delivery attempts, and the timers. The generation doesn't change, so fences stay valid.
- **While it is down,** nothing sweeps, and nothing needs to: each lease's data-plane grant, git session and broker lease lapse at the lease's expiry on factory-net's and the broker's own clocks (ADR-0018, problem 2). The model proxy runs in the coordinator's process, so it serves nothing.
- **At startup,** before the data plane opens, it revokes the access of every lease that expired while it was down, and reclaims them.
- **Leases still within their TTL** renew as soon as the coordinator is back, and their grants are renewed with them. Choose a TTL longer than a restart: the default 60 s covers a process restart, not a reboot.
- **A claim retried across the restart** releases its lease, as above.
- **Sessions and tokens.** The git proxy's sessions live in factory-net. If factory-net restarted too, they are gone, the sandbox's pushes fail, and the attempt fails as retryable.
- **What a restart keeps** (P2-F35, review P2-R2a H3, H4, H6):
  - an orderly stop leaves factory-net's data plane and its grants running, as a crash does, so grants lapse on factory-net's clock either way;
  - at startup the coordinator reclaims its data plane on the same port, keeping every grant under its original deadline and cap, and takes over exposures whose target no longer answers;
  - the model proxy binds the port it had (kept in its lease file), so a sandbox lane opened before the restart keeps working, and each run's spend account (settled usage, with reservations in flight charged in full) comes back before its lease tokens do, so a restart never refills a budget;
  - a coordinator's own git proxy (one machine) outlives it while any session lives, and the next start takes it over;
  - the model proxy's spend file is validated whole before anything is restored, with a marker beside it telling first use from a lost file; a damaged or lost file is kept as it is, and no lease token is minted or accepted until an operator restores it or deliberately starts the accounts over (P2-F41);
  - each restored run's requests wait until its account has been checked against its recorded spend, and a failed check refuses them retryably;
  - an orderly stop refuses new model requests, drains those in flight for up to 5 s, and keeps the lease records, so the original tokens work after the restart;
  - if the saved model port is taken while restored lease tokens are live, startup is refused, naming the port; with no live lease token it listens elsewhere;
  - a renewal writes the new expiry before it answers: a model token or git session whose renewal couldn't be made durable is refused to the worker retryably (`unavailable`), and the next renewal tries again;
  - a renewal that finds a lease's git session, data-plane grant or model token gone is answered `stale_fence` (`released`), and the attempt is offered again at once.
- **A session's upstream credential** is refreshed only by the process that opened the session: one that outlives a restart keeps its current credential until it expires.
- **Outbox rows are redelivered** under ADR-0018's effect rules, lookups after the ambiguity wait from this start.
- **Timers fire late, never twice:** a timer row is finished in the transaction that appends its event.
- **Workers keep running** to their deadlines and retry hello with backoff. Their sandboxes' model calls fail while the coordinator is down; the harnesses retry those.

### Changing coordinator

Phase 3 (ADR-0018's appendix keeps P2-00b's handoff, recovery and promotion hold). A worker follows the one coordinator it was given.

### The coordinator relay and the data plane (M3)

- **A remote sandbox can't reach the coordinator's proxies directly,** so the worker host runs a relay (`factory-net relay`, P2-06). It listens on loopback and on the Docker bridge, and it is written in Go so model responses stream.
- **The coordinator runs a data-plane listener on its own tailnet port.** It is never the browser API or the sync listener, and it answers only worker nodes (WhoIs grant). P2-06 built it in factory-net. Each request must also match a live data-plane grant for the calling node: its git session id, or its model token.
- **The exact mapping** (`DATA_PLANE` in the sync contract). Anything else is 404 at the relay and again at the coordinator:

| On the worker host | At the coordinator |
| --- | --- |
| `/model/anthropic/<rest>`, `/model/openai/<rest>` | the model proxy's `/anthropic/<rest>`, `/openai/<rest>` |
| `/git/<session>/<secret>/info/refs?service=git-upload-pack` or `git-receive-pack` | the git proxy's data listener, `/<session>/<secret>/info/refs?…` |
| `/git/<session>/<secret>/git-upload-pack`, `/git/<session>/<secret>/git-receive-pack` | the git proxy's data listener, `/<session>/<secret>/<service>` |

- **The git session API stays unreachable.** `/git/sessions…` lives on factory-net's Unix socket. Through the relay it has too few path segments to be a data path, so it is a 404.
- **The worker rewrites the git session's `remoteUrl`:** `http://<proxy>/<session>/<secret>` becomes `http://<relay>/git/<session>/<secret>`. Both the origin and the path prefix change.
- **The egress gateway adds the lease's model token** outside the sandbox, as ADR-0011 describes. The harness's base URL is the relay's `/model/<provider>`.
- **On one host** (`unix`), the sandbox reaches the coordinator's proxies directly and no relay runs.

### What changes in the code

- **`@agentrail/workflow` (P2-02):**
  - the scheduler splits into a dispatcher that implements `WorkerService` and a worker runner that calls it;
  - the one-process path keeps its tests;
  - the dispatcher handles claims keyed by worker and claim id, the live-fence check and `remainingMs`, grant failure paths, the access lifecycle (data-plane grants, session extension, broker leases), upload receipts, push evidence, freezing and snapshots, accepted heads, report checks by request digest, and `lease.conflict_detected`;
  - the worker runner's `GitProxy` adapter over `WorkerService.pushes`;
  - `BlobReferences` for runs.
- **`@agentrail/effectors` (P2-02):** the guarantee declarations (ADR-0018).
- **`@agentrail/core` and `@agentrail/store` (P2-01a):** ADR-0018's core changes.
- **`@agentrail/sync`:** the sync routes (P2-01b); the worker routes and lease blobs (P2-02).
- **The model proxy (P2-20):** tokens scoped to a lease, checked against the live lease table on every request.
- **The git proxy (P2-06b):** `extend` and `freeze` on its management socket, and `GitProxy.extend` and `GitProxy.freeze` in `packages/net/src/git-proxy.ts`.
- **factory-net (P2-06, merged):** `relay`, the coordinator's data plane and its grants.
- **The CLI (P2-20):** `factory worker --coordinator <addr>`, `factory replica --coordinator <addr>`, and `factory up --serve-workers`.

### External Factory MCP sessions (Wave 3c)

The coordinator grants the owner's external MCP worker an exclusive hold on the run when it issues the session. A second owner session for the same run receives 409. The scheduler consults the durable session registry when admitting a claim, including claims by its local worker and team workers. The hold covers ready and future attempts. An existing lease keeps its fence and deadline. Expiry or owner revocation releases the hold. Child sessions and gateway credentials have separate workers and do not inherit it.

The owner can issue and revoke over the team owner socket or solo loopback. Every MCP request checks for a finished run at authentication. The CLI hands Claude Code a new owner-readable configuration file. Only its path travels in the client command.

**Go** for milestone 2c(5) once the scheduler uses the hold lookup. The owner's live Claude Code claim, push and gated submission on the assembled coordinator still require verification.

## Consequences

- **The contracts.** `WorkerService` and its types are in `packages/workflow/src/contract.ts`. The transport, `WORKER_ROUTES` and `DATA_PLANE` are in `@agentrail/sync`.
- **The worker protocol's JSON Schema waits for 2a.** Its types are TypeScript-first for 2a. §5.11 wants a schema so another language can implement a worker. It is written at the end of 2a, once the shapes have survived the multi-process tests, and before any non-TypeScript worker.
- **Architecture plan §5.9 should change.** "A worker keeps running work it already holds leases for. When it reconnects, it sends the missing sequence range" becomes: "A worker keeps running an attempt until its lease's deadline. Reports wait in its local outbox and are sent on reconnect. A report that already landed gets its first answer; a new report under a lost lease is refused, and recorded as a conflict if the attempt ran again."
- **The terms.** Core's `generation` is the plan's coordinator epoch, and `Fence.epoch` is the per-stream lease epoch. The contract says so; the catalog's `Epoch` description already means the coordinator epoch.

### Conditions

1. **Tested across processes** (P2-20, on recorded data):
   - kill a worker mid-attempt: the run stalls and resumes on another worker, with one outcome;
   - restart the coordinator mid-attempt: the attempt continues if the coordinator is back within the TTL, and is re-run otherwise;
   - put a laptop worker offline past its deadline: it stops, and its late report is refused and recorded as a conflict;
   - drop the reply to a report: the retry gets `duplicate: true`;
   - drop the reply to a claim and restart the coordinator before the retry: the lease is released and the attempt runs once elsewhere;
   - resume an attempt whose head an earlier lease pushed, with no new commit: the report is accepted against the run's accepted head.
2. **Credentials.** No upstream credential leaves the coordinator. P2-35's injection tests check the worker host as well as the sandbox.
3. **The worker's deadline** uses both clocks, from the first send of its claim id. The tests cover a delayed first claim, a retried claim, a simulated sleep, a wall clock set back, and renewal replies out of order.
4. **The relay** serves exactly the `DATA_PLANE` paths, with a golden test on each side.
5. **Grants lapse on their own clocks.** With the coordinator stopped, a lease's data-plane grant and git session stop working at its expiry (P2-02 with factory-net's fakes; P2-20 across processes).
6. **A push after the freeze** is refused and recorded, and can't change the head a report is checked against.

## Not verified

- **Model streaming through the relay and the tailnet,** and git pack sizes over it. Nothing is measured.
- **How long tsnet takes to reconnect after a laptop wakes.**
- **Whether a 60 s TTL suits laptops on flaky Wi-Fi.** A per-pool TTL may be needed (an additive `PoolSpec` field).
- **Docker on a worker host whose coordinator is remote:** image pulls, the runner image's availability, and the egress gateway's route to the relay.
- **How harnesses behave when the model proxy disappears for 30–60 s mid-turn.**

## Open questions

- **Gate passes on workers.** Should they move to a verifier pool in Phase 2 for teams whose coordinator is a small VM? Default no.
- **A per-pool lease TTL** for laptops.
- **The owner's own model key on a worker.** Should a worker be able to use its owner's key (bring your own key per machine) instead of the coordinator's? It is a pool option for later; Phase 2 keeps every key at the coordinator.
