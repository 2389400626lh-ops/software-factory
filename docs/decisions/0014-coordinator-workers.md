# ADR-0014: Coordinator and worker processes, and `coordinator promote`

- **Status:** proposed
- **Date:** 2026-11-25
- **Task:** P2-00 · **Author:** design agent, Claude Opus 5.5
- **Plan sections:** docs/architecture-plan.md §5.2 (leases, outbox, timers), §5.3 (workers pull work), §5.9 (offline nodes, changing coordinator), §5.6 (credentials stay outside the sandbox)
- **Related:** ADR-0013 (sync), ADR-0011 and ADR-0012 (sandbox egress), ADR-0006 (gateway and broker)

## Question

How do the coordinator and its workers become separate processes, on one machine or across a tailnet? Specifically:

- how a worker joins;
- what a worker may tell the coordinator;
- how leases, heartbeats and fencing work across processes;
- what happens to an attempt in flight when its worker dies or a standby is promoted;
- how every effect still happens exactly once.

## What exists

From the code, not run:

- **The scheduler already works like a worker.** `createScheduler` (`packages/workflow/src/scheduler.ts`) runs agent stages as a worker with a `workerId`:
  1. it claims core's lease on the run stream (`core.leases.claim`, default TTL 60 s, heartbeat a third of that and at least 1 s);
  2. it records `lease.granted` with `worker`;
  3. it builds the `AgentStageRequest` (repo, inputs, resume bundle, limits);
  4. it runs the `AgentStageExecutor` with a heartbeat that renews the lease and aborts on loss;
  5. it stores the resume bundle, describes the pushed change, and records `agent_outcome` through `handleWorker(command, fence)`.
- **An expired lease is reclaimed.** `reclaim` claims it, records `lease_expired` (the run goes `stalled`), and re-runs the attempt from the last stored resume bundle.
- **Core's checks.** `handleWorker` refuses a stale fence (`stale-fence`) and any command but `agent_outcome` (`workerCommand`). A fence is `{ stream, holder, epoch, generation }`. `permits` requires all four to match the current lease, and the lease's generation to equal the store's. `leases.promote()` raises the generation.
- **Exactly-once effects come from the outbox and the effectors.** Effects run only from the outbox: one row per `effect.requested`, keyed `idempotencyKey@eventId`, redelivered after a visibility timeout. Every effector looks for an earlier call's result before acting: a PR by head ref, a comment by a hidden marker, a merge already done (P1-21).
- **The catalog has the events.** It has `lease.granted|renewed|released|expired|conflict_detected` and `coordinator.epoch_bumped { epoch, previousEpoch, coordinator }`.
- **Credentials in Phase 1.** One process holds the model proxy (one `sfrun_` token per run, revoked at the end), factory-net's git proxy (one session per attempt) and the Docker egress gateway (ADR-0011).

## Options considered

| Option | For | Against |
| --- | --- | --- |
| **Workers call a fenced RPC (`WorkerService`); the coordinator writes every event** (chosen) | Phase 1's scheduler and `handleWorker` carry over nearly unchanged. Fencing sits in one place. The coordinator checks what a worker claims (the push, the blobs) before recording it | Nothing a worker does counts until the coordinator records it. Reports wait in the worker's local outbox while it is offline |
| Workers write report events to their own node stream; the coordinator ingests them and reacts | Matches §5.9's wording; the worker's log is its buffer | ADR-0013: gapless ingest means a stale event must be accepted or it blocks every later one; fencing moves into a reaction hook; the coordinator's checks are I/O that can't run inside the ingest transaction |
| **Credentials and proxies stay at the coordinator; workers relay the sandbox's git and model traffic** (chosen) | No upstream credential on a worker host. The coordinator fences pushes and spend per lease by revoking that lease's session and token | Model and git traffic make a round trip through the coordinator; a coordinator outage stalls running turns (it holds the leases anyway) |
| Each worker runs its own git and model proxies, with short-lived upstream credentials from the coordinator | No round trip | A model API key can't be scoped or shortened, so a compromised worker host leaks it. Revocation at lease end would depend on the worker |
| Leader election (Raft) for automatic failover | No manual step | §5.9 rejects it: the minority side of a partition can't write, so an offline laptop would freeze |

## Decision

**GO WITH CONDITIONS.**

### Processes

| Command | Runs |
| --- | --- |
| `factory up` (solo, as today) | Everything in one process. The scheduler calls `WorkerService` in-process: one code path |
| `factory up --serve-workers` (coordinator) | The engine, outbox, timers, effectors, gate passes, model proxy, git proxy (later the broker and gateway), the browser API, and the sync listener (ADR-0013) on a Unix socket and, if configured, the tailnet |
| `factory worker --coordinator <addr>…` | The worker loop, the `AgentStageExecutor` and sandbox providers, the egress gateway, the coordinator relay, and a small local store for unsent reports and the highest epoch seen |
| `factory replica --coordinator <addr>…` | The replicator and a read-only server (ADR-0013). `--standby` asks for the `standby` role |

Gate passes stay on the coordinator in Phase 2 (they record `gate.*` events as they go). Moving them to a verifier pool would add a fenced `gate_pass_report` to the allowlist; that is a later task.

### Joining

1. **Candidates.** The worker is started with one or more coordinator addresses: `unix:<path>`, or a tailnet host name. It sends hello (`WorkerService.hello`, carried by `@agentrail/sync`) to each.
2. **Identity.** The transport proves who the worker is (ADR-0013). On the tailnet that is a tagged node with a `worker` grant naming its pools, or a person's node with such a grant. The node id must be the tailnet host name.
3. **The welcome.** The coordinator answers with its node id, its epoch, the pools granted (offered ∩ allowed), the lease TTL and the heartbeat.
4. **Epochs.** The worker follows the reachable coordinator with the highest epoch. It persists the highest epoch it has seen, and refuses (`stale_epoch`) a coordinator below it. A replica answers hello too, naming its coordinator, so any address finds the current one.

### Claiming and the request

- **Claims are long-polls.** `claim(worker, { free, pools, waitMs })`.
- **The coordinator's dispatcher matches:**
  - a ready agent attempt;
  - its pool in the worker's granted pools;
  - the pool's `worker_tags` ⊆ the worker's tags;
  - the provider and harness available on the worker.
- **The dispatcher then:**
  1. claims core's lease with `holder` = the worker's node id;
  2. records `lease.granted` (`worker` = that node id);
  3. builds the `AgentStageRequest` exactly as the one-process scheduler does;
  4. opens the attempt's git session (the push ref, expiring with the lease);
  5. mints a model-proxy token for this lease;
  6. answers `AttemptAssignment { lease, request, access }`.
- **Lease-scoped access.** The token and the session belong to this lease, not the run. The worker holds them in memory only.

### Heartbeats and the worker's own deadline

- **Renew every `heartbeatMs`.**
- **The worker keeps its own deadline:** the send time of its last successful renewal plus `ttlMs`, less a margin (the larger of 2 s and a tenth of the TTL).
- **The deadline is kept on both clocks, monotonic and wall.** The worker stops when either passes. On macOS the monotonic clock pauses while a laptop sleeps; the wall clock doesn't, so a laptop that slept past its lease stops at once on waking.
- **At the deadline** the worker aborts the executor and keeps what it has. It reports later; the report will be refused as stale, and that is fine.
- **The coordinator enforces the deadline anyway.** It revokes the lease's token and closes its session before it grants the attempt again. A worker past its lease can't push or spend, whatever its clocks say.

### What a worker may tell the coordinator

- **Workers never call `handleWorker` themselves.** `WorkerService` does, on their behalf, with their fence.
- **The allowlist (`workerCommand`) stays `agent_outcome` only.**
- **Before recording a report, the coordinator checks:**
  - the fence is current and its holder is the calling node;
  - every blob the outcome names was uploaded under this lease and hashes right;
  - a `git/change` head is the last accepted push in this lease's git session (`GitProxy.pushes`);
  - the report is within size limits and validates.
- **Then it records.** It describes the change (as the scheduler does today) and records `agent_outcome` under the fence. The receipt key is `outcome:<leaseId>`: a retried report with the same body lands once, and a different body is refused.
- **Stale reports.** A report under a fence core refuses is not recorded. If another lease was granted for the same stage attempt in the meantime, the coordinator records `lease.conflict_detected` naming both leases, so the UI shows that the attempt ran twice (§5.9). The stale report's blobs stay unreferenced and are collected.

### When a worker dies or goes offline

1. **Heartbeats stop.** The worker's deadline passes, if it is alive to notice.
2. **The coordinator reclaims after the TTL.** It records `lease_expired` (the run shows `stalled`), revokes the lease's token, closes its git session, and offers the attempt again with the last stored resume bundle. Commits already pushed are on the run's branch at the forge.
3. **A worker that comes back** finds its renewal refused (`stale_fence`). It drops the attempt and reports what it has; that report is refused, and recorded as a conflict if the attempt was granted again.
4. **Nothing duplicates.** The worker performed no effect: effects run only at the coordinator. Its sandbox's pushes went through a session that is now closed, to a ref only its run uses.

### When the coordinator restarts

- **The lease table, outbox and timers are durable.**
- **Leases still within their TTL** renew as soon as the coordinator is back. Choose a TTL longer than a restart: the default 60 s covers a process restart, not a reboot.
- **Leases that expired while it was down** are reclaimed on start.
- **Outbox rows are redelivered** after their visibility timeout. Each effector finds an earlier call's result before acting.
- **Timers fire late,** never twice: a timer row is finished in the transaction that appends its event.
- **Workers keep running** to their deadlines and retry hello with backoff. Their sandboxes' model calls fail while the coordinator is down; the harnesses retry those.

### `factory coordinator promote`

Run on a standby: a replica with the `standby` role, the whole history, and the coordinator's credentials. Those are the GitHub App key, the model API key and, once it exists, the broker's vault key. The command checks them and refuses without them. The steps:

1. **Refuse while the old coordinator answers.** The command sends hello to it. If it answers as coordinator, the command refuses, unless `--force` is given after the operator has fenced it: stopped the process, or removed its tailnet access. Promotion is manual, and two live coordinators is the failure to avoid (§5.9: no election).
2. **Catch up.** If the old coordinator still answers reads, take a last backfill.
3. **Raise the epoch.** Set the generation to the higher of the local one and the highest `coordinator.epoch_bumped.epoch` in the log, plus one (`leases.promote(floor)`). Append `coordinator.epoch_bumped { epoch, previousEpoch, coordinator: <this node> }` under this node's own id.
4. **Rebuild the queues from the log** (`rebuildQueues`):
   - every `effect.requested` without a recorded result becomes an outbox row again;
   - every `timer.set` that hasn't fired or been canceled becomes a timer again.
   Command receipts are not in the log; see below.
5. **Hold in-flight attempts for one TTL.** No attempt with an open `lease.granted` is offered again until one lease TTL after the promotion. Every fence from before it is refused, because the generation changed. Workers of the old coordinator lose their access when it goes: their sessions and tokens lived there. After the hold, the scheduler reclaims each attempt (`lease.expired`, `stalled`) and re-runs it from its last resume bundle.
6. **Start serving.** Workers and replicas find the higher epoch through hello. Replicas backfill by version vector (their cursors name the old coordinator).

**If the old coordinator comes back:**

- **It stops writing as soon as it hears a higher epoch,** from a hello, a worker's `stale_epoch` or a replica, and becomes a replica of the new coordinator.
- **Its unreplicated events are a fork.** Anything it wrote that the new coordinator never received is exported for a person (`factory coordinator orphans`) and never ingested.
- **Its effects are not repeated.** Any effect it performed after the standby's last backfill has its `effect.requested` in the standby's log, if that request was replicated. The rebuilt outbox redelivers it, and the effector finds the earlier result. If even the request wasn't replicated, the new coordinator re-decides from the state it has. The same idempotency keys then lead to the same external lookups.

### Exactly-once effects, stated as invariants

1. **Only the coordinator performs effects,** from its outbox, each with a stable idempotency key.
2. **Every effector finds an earlier call's result at the external system before acting.** A new effector without such a lookup is not allowed to require approval. This holds for every Phase 2 effector: Linear comments, outbound webhooks (an `Idempotency-Key` header the receiver can use), Slack posts (looked up by message metadata).
3. **A worker's only outside writes are pushes through its lease's git session and spend through its lease's token.** Both are revoked before the attempt can be granted again.
4. **Notifications are at least once.** Each carries a key so the receiver can drop duplicates. They change nothing the factory relies on.
5. **Command receipts are coordinator-local.** After a promotion, an API action retried with the same key is decided again against the state. The decider's own checks refuse it as a duplicate: `already_decided`, the approval's binding, the run's status. The window is the commands in flight during the promotion. P2-20 tests it.

### The coordinator relay

- **A remote sandbox can't reach the coordinator's proxies directly,** so the worker host runs a relay on loopback and on the Docker bridge (`factory-net relay`, P2-06). It is written in Go so model responses stream.
- **It forwards exactly two kinds of traffic** to the coordinator over the tailnet: model requests to the coordinator's model proxy, and git smart-HTTP to its git proxy.
- **The worker rewrites the git session's `remoteUrl` origin to the relay's.** The path, which carries the session secret, is unchanged.
- **The egress gateway adds the lease's model token** outside the sandbox, as ADR-0011 describes.
- **On one host** (`unix`), the sandbox reaches the coordinator's proxies directly and no relay runs.

### What changes in the code

- **`@agentrail/workflow` (P2-02):**
  - the scheduler splits into a dispatcher that implements `WorkerService` and a worker runner that calls it;
  - the one-process path keeps its tests;
  - the dispatcher records `lease.conflict_detected`;
  - the dispatcher holds in-flight attempts after a promotion.
- **`@agentrail/core` (P2-01):** `leases.promote(floor)`, `rebuildQueues()`, `Domain.settles`.
- **`@agentrail/sync` (P2-01, P2-02):** the worker routes (`/sync/v1/worker/<method>`) and lease-scoped blob reads and uploads.
- **The model proxy (P2-20):** tokens scoped to a lease, revoked when the lease ends or expires.
- **The git proxy:** no change. Sessions already expire and close; the coordinator closes them on reclaim.
- **factory-net (P2-06):** the `relay` subcommand.
- **The CLI (P2-20):** `factory worker`, `factory replica`, `factory up --serve-workers`, `factory coordinator promote` and `orphans`.

## Consequences

- **The contracts.** `WorkerService` and its types are in `packages/workflow/src/contract.ts`; the transport is `@agentrail/sync`.
- **The worker protocol's JSON Schema waits for 2a.** Its types are TypeScript-first for 2a. §5.11 wants a schema so another language can implement a worker; it is written at the end of 2a, once the shapes have survived the multi-process tests, and before any non-TypeScript worker.
- **Architecture plan §5.9 should change.** "A worker keeps running work it already holds leases for. When it reconnects, it sends the missing sequence range" becomes: "A worker keeps running an attempt until its lease's deadline. Reports wait in its local outbox and are sent on reconnect; a report under a lost lease is refused, and recorded as a conflict if the attempt ran again."
- **The terms.** Core's `generation` is the plan's coordinator epoch, and `Fence.epoch` is the per-stream lease epoch. The contract says so; the catalog's `Epoch` description already means the coordinator epoch.

### Conditions

1. **Tested across processes** (P2-20, on recorded data):
   - kill a worker mid-attempt: the run stalls and resumes on another worker, with one outcome;
   - restart the coordinator mid-attempt: the attempt continues if back within the TTL, and is re-run otherwise;
   - put a laptop worker offline past its deadline: it stops, and its late report is refused and recorded as a conflict;
   - promote a standby while two attempts run and an effect is in flight: one PR, one comment, one merge.
2. **Credentials.** No upstream credential leaves the coordinator. P2-35's injection tests check the worker host as well as the sandbox.
3. **Promotion refuses** while the old coordinator answers hello as coordinator, unless `--force`.
4. **The worker's deadline** uses both clocks, and the test covers a simulated sleep.

## Not verified

- **Model streaming through the relay and the tailnet,** and git pack sizes over it. Nothing is measured.
- **How long tsnet takes to reconnect after a laptop wakes.**
- **Whether a 60 s TTL suits laptops on flaky Wi-Fi.** A per-pool TTL may be needed (an additive `PoolSpec` field).
- **Docker on a worker host whose coordinator is remote.** Image pulls, the runner image's availability, and the egress gateway's route to the relay.
- **How harnesses behave when the model proxy disappears for 30–60 s mid-turn.**

## Open questions

- **Gate passes on workers.** Should they move to a verifier pool in Phase 2 for teams whose coordinator is a small VM? Default no.
- **A per-pool lease TTL** for laptops.
- **The owner's own model key on a worker.** Should a worker be able to use its owner's key (bring your own key per machine) instead of the coordinator's? It is a pool option for later; Phase 2 keeps every key at the coordinator.
