# ADR-0014: Coordinator and worker processes

- **Status:** proposed
- **Date:** 2026-11-25 (revised in P2-00b after the [P2-R0 review](../reviews/p2-r0-design.md))
- **Task:** P2-00, P2-00b · **Author:** design agent, Claude Opus 5.5
- **Plan sections:** docs/architecture-plan.md §5.2 (leases, outbox, timers), §5.3 (workers pull work), §5.9 (offline nodes), §5.6 (credentials stay outside the sandbox)
- **Related:** ADR-0013 (sync), ADR-0018 (authority, handoff, recovery and effects), ADR-0011 and ADR-0012 (sandbox egress), ADR-0006 (gateway and broker)

## Question

How do the coordinator and its workers become separate processes, on one machine or across a tailnet? Specifically:

- how a worker joins;
- what a worker may tell the coordinator;
- how leases, heartbeats and fencing work across processes;
- what happens to an attempt in flight when its worker dies.

Promotion and effects across a change of coordinator are ADR-0018's.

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
- **The lease id leaves out the generation:** `<runId>:<stage>:<attempt>:lease<epoch>` (`scheduler.ts`). A standby with an empty lease table would issue `lease1` again.
- **The git proxy** (`go/factory-net/internal/gitproxy/session.go`):
  - A session has a fixed `ExpiresAt`. Reopening it with a later expiry is `ErrConflict`.
  - The data URL is `http://<addr>/<session id>/<secret>`.
  - `Revoke` deletes the session, and its push records with it.
  - The management API (`/git/sessions…`) is on factory-net's Unix socket only.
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
| `factory replica --coordinator <addr>…` | The replicator and a read-only server on loopback (ADR-0013). `--standby` asks for the `standby` role |

Gate passes stay on the coordinator in Phase 2 (they record `gate.*` events as they go). Moving them to a verifier pool would add a fenced `gate_pass_report` to the allowlist; that is a later task.

### Joining

1. **Candidates.** The worker is started with one or more coordinator addresses: `unix:<path>`, or a tailnet host name. It follows only these (ADR-0018). It sends hello (`WORKER_ROUTES.hello`) to each.
2. **Identity.** The transport proves who the worker is (ADR-0013):
   - on the tailnet, a tagged node with a `worker` grant, or a person's node with such a grant;
   - its node id is the tailnet host name, bound to the node's stable key.
3. **Pools and tags come from the grant** (H8). The welcome's pools are the offered pools cut down to the grant's `pools`. Its `tags` are the grant's. A pool's `worker_tags` match against those tags only: a worker can't declare its own, because tags decide where sensitive work may run. `WorkerHello` has no tags.
4. **The welcome** carries:
   - the coordinator's node id and epoch;
   - the pools and tags;
   - the lease TTL and the heartbeat.
5. **Epochs.** A worker persists the highest epoch it has seen and reports it in hello, as a diagnostic. It moves to a new coordinator only through a `stale_epoch` answer naming a successor that is one of its candidates, or by an operator's command (ADR-0018).
6. **A person's own machine as a worker** may offer only sandbox providers that enforce default-deny egress: Docker with the egress gateway (ADR-0011), or SSH under ADR-0012. A sandbox on such a host can reach only the relay's two path prefixes, never the coordinator's browser API, where its owner's WhoIs identity would act for them (ADR-0015). A worker that offers any other provider must be a tagged node.

### Claiming and the request

- **Claims are long-polls:** `claim(worker, { claimId, free, pools, waitMs })`.
- **The coordinator's dispatcher matches:**
  - a ready agent attempt;
  - its pool in the worker's granted pools;
  - the pool's `worker_tags` ⊆ the grant's tags;
  - the provider and harness available on the worker.

  It grants only in `coordinator` or `recovering` state (ADR-0018).
- **The dispatcher then:**
  1. claims core's lease, with `holder` = the worker's node id;
  2. records `lease.granted`, with `leaseId = <runId>:<stage>:<attempt>:g<generation>e<epoch>` and `worker` = the node id, so the grant names the full fence;
  3. builds the `AgentStageRequest` exactly as the one-process scheduler does, and keeps it, keyed by lease id;
  4. opens the attempt's git session (the push ref) and mints a model-proxy token for this lease, each with a hard cap (ADR-0018), and keeps their ids;
  5. answers `AttemptAssignment { claimId, lease, request, access }`.
- **Failure paths.**
  - A grant that fails after the claim (the session or the token) revokes what it opened, records `lease.released`, releases the lease, and answers `unavailable`.
  - A claim retried with the same `claimId` while its lease is live gets the same assignment, so a lost reply doesn't strand the lease.
  - Without a retry, the lease expires after its TTL and is reclaimed.
- **Lease-scoped access.** The token and the session belong to this lease, not the run. The worker holds them in memory only.

### Heartbeats and the worker's own deadline (M1)

- **Renew every `heartbeatMs`.**
- **The worker keeps its own deadline, on two clocks, monotonic and wall:**
  - The first deadline is the send time of the claim that returned the assignment, plus `ttlMs`, less a margin (the larger of 2 s and a tenth of the TTL). The coordinator started the TTL after that send, so the worker's deadline is never later than the coordinator's.
  - Each renewal reply that arrives **before** the current deadline moves it to that renewal's send time plus `ttlMs`, less the margin. Only replies to the latest-sent renewal count, so replies arriving out of order can't move it back.
  - A reply that arrives after the deadline is ignored. The attempt is already being stopped, and nothing revives it.
- **Both clocks.** The worker stops when either deadline passes:
  - on macOS the monotonic clock pauses while a laptop sleeps, but the wall clock doesn't, so a laptop that slept past its lease stops at once on waking;
  - a wall clock set back is still bounded by the monotonic deadline.
- **A claim reply that arrives after its own deadline** is released at once, unrun.
- **At the deadline** the worker aborts the executor and keeps what it has. It reports later; the report will be refused as stale, and that is fine.
- **The coordinator enforces the deadline anyway.** It revokes the lease's token and closes its session within one heartbeat of the expiry, and before it grants the attempt again. A worker past its lease can't push or spend, whatever its clocks say.

### What a worker may tell the coordinator

- **Workers never call `handleWorker` themselves.** `WorkerService` does, on their behalf, with their fence.
- **The allowlist (`workerCommand`) stays `agent_outcome` only.**
- **Uploads.** The worker uploads every blob its outcome names through `WORKER_ROUTES.blob` (PUT) under its lease. The coordinator checks the hash and the size, and writes an `UploadReceipt` keyed by the lease's full fence. It writes one even when it already held the bytes. Reads under the lease (GET) serve only what the lease's request names.
- **Before recording a report, the coordinator checks (H7):**
  - the fence is current and its holder is the calling node;
  - every blob the outcome names has an upload receipt under this lease, with that hash and size;
  - for a `git/change`, the artifact equals the one the coordinator builds itself:
    - `repo`, `baseRef` and `baseSha` come from the request it kept;
    - `ref` is the request's `pushRef`;
    - `headSha` is the `newSha` of the session's last accepted push to that ref, from `GitProxy.pushes`;
    - any reported field that differs is `invalid_report`, and the hash is computed from the coordinator's tuple;
  - the report is within size limits and validates.
- **Then it records.** It describes the change, as the scheduler does today, and records `agent_outcome` under the fence. The receipt key is `outcome:<leaseId>`. It snapshots the session's push records before closing the session, so the evidence survives the close (ADR-0018).
- **Retries.** Core reads the receipt before the fence (ADR-0018):
  - an identical retried report gets `{ duplicate: true }`, even after the lease has ended;
  - a different report under the same lease is `invalid_report`;
  - a new report under a fence core refuses is `stale_fence`.
- **Stale reports.** If another lease was granted for the same attempt in the meantime, the coordinator records `lease.conflict_detected` naming both leases, once (key `conflict:<stale>:<current>`), so the UI shows that the attempt ran twice (§5.9). The stale report's blobs stay unreferenced and are collected.
- **Wire.** Every answer is a `Result` with a JSON value: `ReportAccepted`, `ReleaseAccepted`, `LeaseRenewal`.

### When a worker dies or goes offline

1. **Heartbeats stop.** The worker's deadline passes, if it is alive to notice.
2. **The coordinator revokes the lease's access** within one heartbeat of its expiry.
3. **The coordinator reclaims the attempt** when a worker is free: it records `lease_expired` (the run shows `stalled`) and offers the attempt again with the last stored resume bundle. Commits already pushed are on the run's branch at the forge.
4. **A worker that comes back** finds its renewal refused (`stale_fence`, `reason: "expired"` or `"reclaimed"`). It drops the attempt and reports what it has. That report is refused, and recorded as a conflict if the attempt was granted again.
5. **Nothing duplicates.** The worker performed no effect: effects run only at the coordinator. Its sandbox's pushes went through a session that is now closed, to a ref only its run uses.

### When the coordinator restarts

- **The lease table, its access records, the outbox and the timers are durable.**
- **Leases still within their TTL** renew as soon as the coordinator is back. Choose a TTL longer than a restart: the default 60 s covers a process restart, not a reboot.
- **Leases that expired while it was down** have their access revoked and are reclaimed on start.
- **Sessions and tokens.** The git proxy's sessions live in factory-net. If factory-net restarted too, they are gone, the sandbox's pushes fail, and the attempt fails as retryable.
- **Outbox rows are redelivered** under ADR-0018's effect rules.
- **Timers fire late, never twice:** a timer row is finished in the transaction that appends its event.
- **Workers keep running** to their deadlines and retry hello with backoff. Their sandboxes' model calls fail while the coordinator is down; the harnesses retry those.

### Handoff and recovery

ADR-0018 has them:

- the authority record;
- the planned handoff;
- the operator-fenced recovery;
- the common prefix;
- replicated receipts and queues;
- effect guarantees;
- standby readiness.

For workers:

- **Handoff.** The old coordinator stops granting and renewing (`stale_epoch` naming the successor) and revokes every lease's access before it retires. Its fences carry the old generation, which the new coordinator refuses.
- **The promotion hold.** No attempt with an open `lease.granted` from before the promotion is offered again until one lease TTL after it. Then the dispatcher reclaims each one (`lease.expired`, `stalled`) and re-runs it from its last resume bundle.

### The coordinator relay and the data plane (M3)

- **A remote sandbox can't reach the coordinator's proxies directly,** so the worker host runs a relay (`factory-net relay`, P2-06). It listens on loopback and on the Docker bridge, and it is written in Go so model responses stream.
- **The coordinator runs a data-plane listener on its own tailnet port.** It is never the browser API or the sync listener, and it answers only worker nodes (WhoIs grant). P2-06 builds it in factory-net.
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
  - the dispatcher handles claim ids, grant failure paths, the access lifecycle, upload receipts and report checks, `lease.conflict_detected`, and the promotion hold;
  - `BlobReferences` for runs.
- **`@agentrail/effectors` (P2-02):** the guarantee declarations (ADR-0018).
- **`@agentrail/core` and `@agentrail/store` (P2-01a):** ADR-0018's core changes.
- **`@agentrail/sync`:** the sync routes (P2-01b); the worker routes and lease blobs (P2-02).
- **The model proxy (P2-20):** tokens scoped to a lease, revoked when the lease ends.
- **The git proxy:** no change. The coordinator snapshots push records before it closes a session.
- **factory-net (P2-06):** `relay` and the coordinator's data plane.
- **The CLI (P2-20):** `factory worker` and `factory replica` with candidate lists, and `factory up --serve-workers`.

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
   - drop the reply to a report: the retry gets `duplicate: true`.
2. **Credentials.** No upstream credential leaves the coordinator. P2-35's injection tests check the worker host as well as the sandbox.
3. **The worker's deadline** uses both clocks. The tests cover a delayed first claim, a simulated sleep, a wall clock set back, and renewal replies out of order.
4. **The relay** serves exactly the `DATA_PLANE` paths, with a golden test on each side.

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
