# Durable core

Use `engine(store, nodeId, domain)` with one stable origin ID per writer. Open a local file with `openSqlite(open, path)`, where the entry point passes `open` from `@agentrail/store/sqlite-bun` or `@agentrail/store/sqlite-node` (ADR-0007), or a coordinator database with `openPostgres(poolConfig)` from `@agentrail/store`. Both upgrade the store to schema version 3 at open. On first use the engine splits v1 stream maps into keyed rows in the same transaction as the first projection operation, and imports a Phase 1 store's history as commits (see "Commits"). Workers reacquire v1 leases on upgrade. Close the store at shutdown. SQLite holds an exclusive file lock for the lifetime of its connection, including when reopening an existing database. Use a local filesystem. On Postgres, every engine transaction takes the same transaction-scoped advisory lock, including migration and replay. This deliberately serializes decisions across coordinator connections. Use Postgres's default READ COMMITTED isolation.

## Command and transaction boundary

A domain supplies a pure `decide(command, state, now)`. The engine samples its clock under the writer lock. Each projection declares an initial value and an immutable reducer. Set `perStream: true` to address the row for the command or event stream. A projection can filter events with `appliesTo` and can return its input to skip a write. Read the current rows with `projections(stream)`. Global projections use one row per name. Commands, facts, results and projection values must round-trip through JSON. Numeric negative zero canonicalizes to zero. See [the toy domain](test/toy.ts).

The trusted API and scheduler call `handle(command)`. Worker transports must call `handleWorker(command, fence)` with an authenticated actor and a current lease, including on streams that have never been leased. The domain must allow the command through `workerCommand`. Passing a fence to `handle` uses the same worker checks. Inside the transaction the engine reads the receipt first, then checks the fence, loads the command's projection rows and runs the decider. It then allocates IDs, appends every event in decision order, reduces every projection, enqueues effects and timers, and saves the receipt. All writes commit together. An exception, including an intent key collision, rolls back the batch and leaves its event sequence numbers available. A successful zero-event decision also gets a receipt. Repeating a command returns the original event IDs, and a worker's identical retry gets them after its lease has expired, been released or been taken by another worker: only a new decision needs a live fence. Reusing a key with different content returns `key-conflict`, and so does another worker asking under it. Keys are scoped to the store, so callers should namespace them by logical operation.

Each event uses the shared contract envelope. The committed origin counter starts at 1 and has no gaps. The HLC consists of 16 decimal digits of Unix milliseconds, 10 decimal digits of logical counter, and an ASCII node ID, joined by hyphens. Local emissions advance beyond both the stored HLC watermark and any previously ingested causal predecessor (including across restarts and clock rollbacks). At equal physical and logical time the node ID breaks ties. Use ordinary string comparison.

## Commits

One store transaction is one commit (ADR-0013). A commit holds every event the transaction appended, the receipt of the command it decided, and every queue row it enqueued, finished or failed. A row that finishes with no event (a receiver that found nothing) still has its `finish`. A transaction that changes none of these records nothing.

- **Chains.** Commits are numbered per writer, gapless from 1, and each carries a hash over its writer's previous commit: `digest = sha256(canonical(commit without "chain"))`, `chain = sha256(previous chain + "|" + digest)`, starting from `sha256("agentrail-commits/v1|" + writer)`. `chained` and `genesis` compute them.
- **Writers.** A writer is an engine's node id, the same id its events carry. Nothing is ever appended to one. One process may run several engines on a store, each with its own id and its own chain: `factory up` runs `workflow` and `local`.
- **Receipts.** A receipt is `{ key, digest, actor, worker?, events }`. The digest is of the request the caller was sent when it passes one (`handle(command, fence, request)`), and of the command otherwise. A worker's report is enriched before it is decided, so the request is what a retry repeats. `receipt(key)` reads one.
- **Size.** A transaction whose commit would be over `COMMIT_LIMITS.commitBytes` (4 MiB of canonical JSON) is refused whole: `handle` answers `too-large`, and nothing is written. An effect result that large is recorded as an invalid result.
- **Reading.** `commits(after, limit, maxBytes)` returns whole commits after a commit reference, with the log's `head` read in the same transaction. A page always carries its first commit. A reference this log doesn't hold is `fork` (unknown writer, or another chain) or `ahead` (beyond the writer's last commit). `head()` is the last commit. `appended(after, signal)` resolves when a later commit lands.
- **Phase 1 stores.** A store written before commits existed is imported in the engine's first transaction, all or nothing: one legacy commit per event, then the stored receipts as `CommandReceipt`s, then one commit that enqueues every row still pending. A command decided before the import still answers a retry. An event too large for a commit (64 MiB) stops the import, and the error names it. `baseline()` says `none`, `partial` or `complete`; on a replica it is `partial` until the last legacy commit, the one with `queue`, is held.

## Coordinator and replicas

Phase 2 has one coordinator for a team, and replicas that never promote.

- **A store has a role,** recorded the first time it is written or follows: a coordinator's store, or a replica's. It never changes.
- **A replica** is an engine created with `{ role: "replica" }`. `follow(authority)` binds it to one coordinator, by transport identity and key. `ingestCommit(commit, sender)` takes one commit from that coordinator in one transaction: it checks the chain, the writer's next sequence number and every event, stores the receipts, and applies the queue changes to queues the replica never runs. A commit that fails any check leaves nothing behind. Holding it already is a no-op.
- **A replica refuses** `handle`, `fireTimer`, `dispatch`, `leases.claim` and `leases.renew` (`not-authority`; `fireTimer` returns false, and `dispatch` answers `{ status: "idle", refused }`). It still answers a retry of a command whose receipt it holds.
- **Team mode.** `{ identity: { coordinator, key } }` is the coordinator's transport identity. The store keeps the first one, and an engine started under another may not write: a store copied to a second machine is not a second coordinator. With an identity, the engine also refuses to write while the store's HLC is more than `maxPeerSkewMs` ahead of its clock (`clock-ahead`), so replicas can always catch up. Solo mode writes on, as Phase 1 did.
- **`authority()`** reports `{ state: "coordinator", authority }` or `{ state: "replica", following? }`.
- **Phase 3:** handoff, retirement, recovery, a standby that takes over, and a writer id per epoch. None of it is here.

## Several domains

`composeDomains([{ prefix, domain }, …])` makes one domain out of several, routed by stream prefix (the longest match wins). Projection names must differ. Each projection folds only its own domain's events, and every decider is given every projection, so one domain can read another's global projection in the transaction that decides its command.

## Effects and timers

| Operation | Guarantee |
| --- | --- |
| Commit a command | One decision per command key. Its receipt covers all local database writes. |
| Deliver an effect | At least once when dispatch continues, the receiver eventually succeeds, and the database and clock make progress. Overlapping attempts can occur. |
| Observe an external effect | Exactly once **if the receiver atomically couples its durable key to the mutation and can recover the original result on retry**. An ordinary external call can repeat after a lost reply. |
| Record success | One `effect.succeeded` event per effect key. Result append, projection updates, follow-on intents and outbox completion share a transaction. |
| Fire a timer | One event per valid durable timer key. Marking it fired shares the event transaction. A timer can fire late after downtime. |

Before each call to the receiver, the claim transaction records a **delivery attempt** for the row's logical effect: its number, this node's clock, and the engine instance. When the call ends, the engine records how (`recorded`, `invalid-result`, `threw`, `superseded`). `deliver(effect, delivery)` is told the attempt's number and the one before it. An earlier attempt with no recorded end that another engine instance made is `interrupted`: after a restart, its call may still be committing at the receiver. An intent may name its logical effect (`effect`), so a row that delivers the same effect again continues the same count. `dispatch`'s `defer` option is asked before an attempt is recorded and may postpone the row, which is how a receiver waits for an interrupted call to settle. `attempts(effect)` reads the record. Attempts are kept in the coordinator's store only.

The coordinator calls `dispatch(deliver, visibilityMs)` repeatedly. Each call claims one pending item by advancing its next eligible time, commits, then invokes the receiver outside the transaction. Among newly enqueued effects, claims follow transaction order and intent order within a transaction. Each claim places its retry behind work already queued. Once its visibility deadline passes, later arrivals cannot starve it. If the receiver returns an unrepresentable result, the engine records `effect.result_invalid`, finishes the row and returns `invalid-result`. Concurrent external deliveries can finish out of order. Give the receiver the supplied key on every attempt. If delivery throws, `dispatch` returns `retry` and the row becomes eligible when its visibility window expires. A lost process follows the same path. An overlapping completion sees the completed row. Use globally meaningful keys when several stores share one receiver. Completed rows retain their keys. Creating a second intent with the same key in the same queue is a domain programming error.

Call `fireTimer()` until it returns false, and poll again as time advances. The engine validates timer facts at enqueue. If a later validator rejects a due fact, the poll marks its row failed and returns true so polling continues. Timer deadlines use Unix milliseconds. Timer and effect result events carry the source stream, causation ID and correlation ID when present. Lease deadlines are checked on worker operations, independent of polling.

## Domain hooks

A decision's events carry the clock reading the decision was made with, so a deadline checked while deciding is the one recorded. A fact may name its `causationId`; without one, timer and effect events name what caused them, as before.

A domain that records effect outcomes in its own events defines `completed(effect, result)`: it returns a command, decided against the stream's rows in the transaction that finishes the outbox row (`result` is undefined when the receiver returned something JSON can't carry). The engine then writes no `effect.succeeded` or `effect.result_invalid` of its own, and every event type, those names included, goes through the domain's `accepts`. `fired(event)` does the same for a timer's event: the returned command is decided in the transaction that appends it. `intents` may return `cancelTimers`, keys of pending timers that will then never fire. `leases.release(fence)` gives a current lease back, so the stream can be claimed at once. The workflow engine (`@agentrail/workflow`, which replaced the retired `packages/runs`) uses all of them; the toy domain uses none, and behaves as before.

## Worker leases

`leases.claim(stream, holder, ttlMs)` returns a lease with a monotonically increasing per-stream epoch and coordinator generation. `leases.renew(lease, ttlMs)` extends a current lease. A worker always needs the current epoch, generation and holder for its stream. Coordinator commands can proceed during a worker lease and after expiry. Validation happens under the same writer lock as the decision. An observed expiry permanently retires that epoch. A clock reading before the most recent grant or renewal also retires that lease. New grants use the current wall time. `leases.promote()` increments the store's generation and invalidates all existing leases in that store. Scheduler completions are coordinator operations. A fence protects local command commits. An external resource needs its own fence check for worker writes to that resource.

## History, replay and peer ingest

The store retains all envelopes in coordinator append order, including late peer arrivals. `history()` returns that sequence. `replay()` folds the same sequence from each initial projection in one consistent transaction and returns `{ rebuilt, matches }` against the persisted live state. It performs no I/O through the domain and leaves queues and leases untouched. Replay reads history in pages of 256 using the append position. Its memory use includes the rebuilt projection rows.

`ingest(event, authenticatedSenderNode)` binds the event origin to the transport-authenticated sender and checks JSON, envelope shape, origin, ID, HLC and payload version. It accepts contiguous per-origin ranges with increasing clocks. An identical existing ID succeeds without writes. Conflicting contents, a sequence gap or an origin clock regression return an error. An event further ahead than the allowed skew returns `clock-skew` with `retryAt`, the time on this node's clock when it will be inside it. On a gap, send the missing range first. Accepted imports update history, projections and the HLC watermark together. Only the originating decision schedules work. Set `coordinatorNode` in the fifth engine argument on a replica (default is the local node). Only that origin may replicate user-attributed events. Other origins need an explicit `domain.acceptsPeer(event)` allowlist (for example, the retired Phase 0 `packages/runs` domain reserved all run facts for coordinator replication; `packages/workflow` replaced it). Peer HLC wall times may lead the receiver by up to `maxPeerSkewMs` (default 300,000 ms). The last representable HLC millisecond is reserved for local progress.

## Verification

From the repository root, run the full matrix with the disposable test database:

```sh
source ~/.nvm/nvm.sh && nvm use
bun install
packages/store/scripts/postgres.sh start
export SF_TEST_POSTGRES_URL='postgres://postgres:test-token-p0-02@127.0.0.1:55432/factory_test'
bun run check
packages/store/scripts/postgres.sh stop
```

For just this package, run `bun run test packages/core` and `bun test packages/core` with the same environment. Without the URL, tests exercise SQLite only. Each Postgres example creates and drops its own schema. The stop script removes the task container, network and volume.

The property suite feeds the same generated commands to both stores, including no-ops and retries, and compares ordered projections with replay. A second property test runs generated commands, deliveries and timers on a coordinator, replicates its commits to a replica in pages of generated sizes, and compares history, projections, receipts and pending queue rows. The restart suite kills a coordinator process at each point of each delivery and checks that every effect is recorded once, within its receiver's guarantee. The legacy suite imports a store the Phase 1 engine wrote. Other cases cover conflicting peer IDs, transaction rollback, stale epochs, overlapping delivery and timer polls. The crash suite kills a real child just before commit inside the transaction, after command commit, during the claimed delivery, after the receiver's atomic mutation, and after result commit. A fresh process reopens the same store and retries the same command and effect. The receiver's observable operation is atomic directory creation keyed by effect ID.

## Open questions

- The shared envelope has no tenant field. P0 uses a separate store per factory. Hosted tenant routing and shared-database isolation need a contract decision.
- Commits carry the coordinator's append order, receipts and queue changes to replicas. Leases, the generation and delivery attempts stay in the coordinator's store. Promotion needs them, and cross-machine fencing: Phase 3.
- Transport authentication, offline lease-conflict attribution and payload upcasters belong to the synchronization and catalog layers. The core currently checks peer clock skew and checks payloads through the domain. Reconcile the local envelope validator with the P0-01 schema when that package lands.
- Production receiver adapters need an idempotency retention policy covering the full retry horizon. Poison jobs, backoff policy, queue polling cadence, and projection upgrades are open for the coordinator. This spike retains receipts, queue rows and history indefinitely.
