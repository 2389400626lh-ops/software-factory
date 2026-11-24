# Durable core

Use `engine(store, nodeId, domain)` with one stable origin ID per writer. Open a local file with `openSqlite(path)` or a coordinator database with `openPostgres(poolConfig)` from `@agentrail/store`. Both apply schema migration 1 at open. Close the store at shutdown. SQLite holds an exclusive file lock for the lifetime of its connection, including when reopening an existing database. Use a local filesystem. On Postgres, every engine transaction takes the same transaction-scoped advisory lock, including migration and replay. This deliberately serializes decisions across coordinator connections. Use Postgres's default READ COMMITTED isolation.

## Command and transaction boundary

A domain supplies a pure `decide(command, state)`, an initial value and pure reducer for each named projection, a payload/version validator, and an optional function deriving local effects and timers from emitted events. Pass any nondeterministic inputs as command data. Commands, facts, effect results, and projection values must round-trip through JSON. See [the toy domain](test/toy.ts) for an executable example.

`handle(command, fence?)` checks the stream lease and command receipt inside the transaction, loads current projections, and runs the decider. It then allocates IDs, appends every event in decision order, reduces every projection, enqueues effects and timers, and saves the receipt. All writes commit together. An exception, including an intent key collision, rolls back the batch and leaves its event sequence numbers available. A successful zero-event decision also gets a receipt. Repeating a command returns the original event IDs. Reusing its key with different command content returns `key-conflict`. Keys are scoped to the store, so callers should namespace them by logical operation.

Each event uses the shared contract envelope. The committed origin counter starts at 1 and has no gaps. The HLC consists of 16 decimal digits of Unix milliseconds, 10 decimal digits of logical counter, and an ASCII node ID, joined by hyphens. Local emissions advance beyond both the stored HLC watermark and any previously ingested causal predecessor (including across restarts and clock rollbacks). At equal physical and logical time the node ID breaks ties. Use ordinary string comparison.

## Effects and timers

| Operation | Guarantee |
| --- | --- |
| Commit a command | One decision per command key. Its receipt covers all local database writes. |
| Deliver an effect | At least once when dispatch continues, the receiver eventually succeeds, and the database and clock make progress. Overlapping attempts can occur. |
| Observe an external effect | Exactly once **if the receiver atomically couples its durable key to the mutation and can recover the original result on retry**. An ordinary external call can repeat after a lost reply. |
| Record success | One `effect.succeeded` event per effect key. Result append, projection updates, follow-on intents and outbox completion share a transaction. |
| Fire a timer | One event per durable timer key. Marking it fired shares the event transaction. A timer can fire late after downtime. |

The coordinator calls `dispatch(deliver, visibilityMs)` repeatedly. Each call claims one pending item by advancing its next eligible time, commits, then invokes the receiver outside the transaction. Give the receiver the supplied key on every attempt. If delivery throws, `dispatch` returns `retry` and the row becomes eligible when its visibility window expires. A lost process follows the same path. An overlapping completion sees the completed row. Use globally meaningful keys when several stores share one receiver. Completed rows retain their keys. Creating a second intent with the same key in the same queue is a domain programming error.

Call `fireTimer()` until it returns false, and poll again as time advances. Timer deadlines use Unix milliseconds. Timer and effect result events carry the source stream, causation ID and correlation ID when present. Lease deadlines are checked on worker operations, independent of polling.

## Worker leases

`leases.claim(stream, holder, ttlMs)` returns a lease with a monotonically increasing per-stream epoch and coordinator generation. `leases.renew(lease, ttlMs)` extends a current lease. Once leased, a stream requires a matching unexpired fence on every worker command, including after expiry and same-holder reacquisition. Validation happens under the same writer lock as the decision. An observed expiry survives a backwards clock step. `leases.promote()` increments the store's generation and invalidates all existing leases in that store. Scheduler completions are coordinator operations. A fence protects local command commits. An external resource needs its own fence check for worker writes to that resource.

## History, replay and peer ingest

The store retains all envelopes in coordinator append order, including late peer arrivals. `history()` returns that sequence. `replay()` folds the same sequence from each initial projection in one consistent transaction and returns `{ rebuilt, matches }` against the persisted live state. It performs no I/O through the domain and leaves queues and leases untouched. P0 loads history into memory.

`ingest(event)` checks JSON, envelope shape, origin, ID, HLC and payload version. It accepts contiguous per-origin ranges with increasing clocks. An identical existing ID succeeds without writes. Conflicting contents, a sequence gap or an origin clock regression return an error. On a gap, send the missing range first. Accepted imports update history, projections and the HLC watermark together. Only the originating decision schedules work. Ingest is a trusted replication interface for historical facts. Worker commands enter through fenced command handling.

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

The property suite feeds the same generated commands to both stores, including no-ops and retries, and compares ordered projections with replay. Other cases cover conflicting peer IDs, transaction rollback, stale epochs, overlapping delivery and timer polls. The crash suite kills a real child after command commit, during the claimed delivery, after the receiver's atomic mutation, and after result commit. A fresh process reopens the same store and retries the same command and effect. The receiver's observable operation is atomic directory creation keyed by effect ID.

## Open questions

- The shared envelope has no tenant field. P0 uses a separate store per factory. Hosted tenant routing and shared-database isolation need a contract decision.
- The coordinator's append order is authoritative for noncommutative projections. Replica bootstrap and failover must carry that order, plus receipts, leases, outstanding intents and generation. Event-only replication currently supports history and read models. Cross-machine fencing during promotion remains a transport/deployment problem.
- Peer authentication, maximum acceptable clock skew, offline lease-conflict attribution and payload upcasters belong to the synchronization and catalog layers. The core currently accepts structurally valid trusted peer clocks and checks payloads through the domain. Reconcile the local envelope validator with the P0-01 schema when that package lands.
- Production receiver adapters need an idempotency retention policy covering the full retry horizon. Poison jobs, backoff policy, queue polling cadence, projection upgrades, and paginated replay are open for the coordinator. This spike retains receipts, queue rows and history indefinitely.
