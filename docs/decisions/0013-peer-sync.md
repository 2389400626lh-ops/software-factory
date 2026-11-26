# ADR-0013: Peer sync protocol

- **Status:** proposed
- **Date:** 2026-11-25 (revised in P2-00b after the [P2-R0 review](../reviews/p2-r0-design.md))
- **Task:** P2-00, P2-00b · **Author:** design agent, Claude Opus 5.5
- **Plan sections:** docs/architecture-plan.md §5.9 (peer sync, network layers), §5.2 (event store, HLC), §2.5 (artifact sync), §5.6 (identity)
- **Related:** ADR-0005 (factory-net, WhoIs), ADR-0014 (workers), ADR-0015 (users and roles), ADR-0018 (authority, handoff and recovery)

## Question

How do peers keep a copy of the coordinator's log, so a maintainer's laptop can browse offline and a standby can take over? And how do artifact bytes follow?

The design has to:

- run over factory-net's tunnel, or a Unix socket on one host;
- build on core's `ingest(event, sender)` and per-node event ids;
- never let a peer change the team's history.

## What exists

Read in the code, not run:

- **Event ids are per node.** `formatEventId(node, seq)` gives `<node>:<seq>`, gapless per node (`packages/contracts/src/envelope.ts`).
- **The HLC.** `tick(node, now, observed)` (`packages/core/src/clock.ts`) encodes wall time, a counter and the node, so string order is causal order. The engine keeps the highest HLC it has seen in the `clock` bucket, ingested events included.
- **`ingest(event, sender)`** (`packages/core/src/engine.ts`) already:
  - validates the envelope;
  - requires `sender === event.node`;
  - is idempotent by id, and answers `id-conflict` when the content differs;
  - refuses the node's own events;
  - refuses a user-actor event, or one `acceptsPeer` rejects, unless the sender is `coordinatorNode`;
  - refuses an HLC more than `maxPeerSkewMs` (5 min) ahead;
  - requires the next `seq` for that node (`sequence-gap`) and a rising HLC (`clock-regression`);
  - runs no intents for ingested events, so they cause no effects or timers.
- **One transaction is one command.** `handle` appends a command's events, updates projections, enqueues effects and timers, and writes the command's receipt in one store transaction. Receipts and queue rows live only in the coordinator's store.
- **The store.** It has a position-ordered `historyPage(after, limit)`, per-node `latest(node)`, and a single writer per file (§5.9).
- **Blobs.** The Phase 1 server serves a blob only when the log references it (`referencesBlob`).
- **factory-net.** `NetClient.fetch` reaches tailnet peers through `/proxy` at about 1 ms p50 (ADR-0005), with WhoIs for the caller. It buffers response bodies, has a 10 s default timeout and takes no abort signal (`packages/net/src/transport.ts`).

## Options considered

| Option | For | Against |
| --- | --- | --- |
| **Replicas pull whole commits after the last one they hold, long-polling for new ones** (chosen) | No inbound port on any laptop. Each replica owns its progress, and backpressure is free. A replica never holds half a transaction. Resuming needs one commit reference, which works on any coordinator that holds it | One request per page. Live latency is a long-poll round trip (milliseconds on a tailnet) |
| Pull loose events after a store position, and backfill by version vector (the first design) | Smaller change to core | Pages split a command's transaction. A vector can't see a tail a new coordinator never adopted, or a divergent prefix of equal length. Receipts and queue settlements aren't in it (P2-R0 H2, H4) |
| The coordinator pushes to replicas (SSE or WebSocket) | Lowest latency | The coordinator tracks every replica. Long-lived streams through factory-net's `/proxy` are untested. Replicas need reachable addresses |
| Every node writes its own stream and syncs with every other (§5.9 read literally, workers included) | A worker's log is its offline buffer | ADR-0014 takes the RPC path for workers instead |
| NATS JetStream | Mature replication and KV | A server to run and operate; §5.9 puts it in Phase 5 |
| Copy the SQLite file (Litestream and the like) | No code | A replica would open a copied database, against §5.9's "no file is ever shared". There are no per-event checks and no authorization |

## Decision

**GO WITH CONDITIONS:** the coordinator's log is the team stream, made of commits. Trusted replicas pull it commit by commit over a sync listener that is separate from the browser API, and ingest each commit in one transaction. A standby fetches every referenced blob as it goes; other replicas fetch blobs on first view.

### Who writes

- **The coordinator writes the team's log.** Workers write no events: they call `WorkerService` (ADR-0014), and the coordinator records what they report. Replicas write nothing.
- **Each epoch writes under its own writer id** (ADR-0018): the node id at epoch 1, `<node>.e<epoch>` after.
- **No store is ever restored from a copy and then written under the same writer id.** Its commits would collide with ones peers already hold. A restored coordinator starts as a replica. A coordinator with a standby checks this at startup (ADR-0018). Every replica checks it on every page, through the chain.

### Commits: the unit of the log

- **One store transaction is one `LogCommit`** (`packages/sync/src/contract.ts`). A commit holds:
  - every event the transaction appended, which may be none;
  - a `CommandReceipt` for each command it decided;
  - its queue changes (`enqueue`, `finish`, `fail`);
  - any authority change (`start`, `retire`, `resume`).
- **Commits are numbered per writer,** gapless from 1, and written `<writer>:<seq>`.
- **Commits are chained per writer:**
  - `digest = sha256(canonical(commit without "chain"))`;
  - `chain = sha256(previous chain + "|" + digest)`;
  - a writer's first commit takes `sha256("agentrail-commits/v1|" + writer)` as its previous chain.

  Two logs that hold the same commit with the same chain hold the same history of that writer before it.
- **A replica ingests a commit in one local transaction.** It:
  - appends the events through the relayed ingest checks;
  - stores the receipts;
  - applies the queue changes to dormant queues it never runs;
  - persists any authority change.

  If any check fails, nothing of the commit is kept. A standby's head is therefore always a whole decision.
- **Size.** Core refuses to commit a transaction over `SYNC_LIMITS.commitBytes` (4 MiB); large content belongs in blobs. A page stops before the commit that would push it over `pageBytes`, but a page always carries its first commit. So a single large commit still moves, alone, up to `legacyCommitBytes` (64 MiB).
- **Phase 1 history** migrates as one legacy commit per event, then one commit enqueueing every pending row (ADR-0018). A Phase 1 event bigger than 64 MiB stops the migration, and the error names the event.

### Transport and identity

- **Two transports in Wave 1, a third in Wave 2.**
  - `unix`: HTTP over a 0600 socket in the state directory, for processes on one machine.
  - `tailnet`: HTTP through factory-net. The coordinator exposes its sync listener on a tailnet port. Behind factory-net, that listener is a 0600 Unix socket only factory-net connects to, so a local process can't forge `Factory-Net-Remote-Addr` (ADR-0015). It is never the browser listener. The coordinator calls peers with `NetClient.fetch`.
  - `https` with device-key signed requests: Wave 2 (P2-23), for teams without a tailnet. §5.9 says no VPN is required.
- **Identity comes from the transport, never from a header.** The caller declares its node id in `x-factory-node`, and the authenticator checks it against the proof:

| Transport | Proof | Node id | Roles |
| --- | --- | --- | --- |
| `unix` | Only the socket's owner can connect | The declared id | All, by configuration (`factory up --serve-workers`) |
| `tailnet` | WhoIs on `Factory-Net-Remote-Addr` | Must equal the WhoIs node's host name, and the node id stays bound to the first stable node key seen. Another key under that id is refused until an admin forgets the node | A tagged node: the grants under `agentrail.dev/cap/factory` in its capability map (`[{ "role": "worker", "pools": ["laptop"], "tags": ["macos"] }]`), nothing otherwise. A person's node: `replica` when its owner, resolved through the directory (ADR-0015), may `read_restricted`, plus any grants |

- **Roles** (`NodeRole`):

| Caller | hello | log | handoff | blob GET | worker routes |
| --- | --- | --- | --- | --- | --- |
| `replica` | yes | yes | no | any referenced blob | no |
| `standby` (one at most, by explicit grant) | yes | yes | yes | any referenced blob | no |
| `worker` | yes | no | no | through `WORKER_ROUTES.blob`, under its lease | yes, in its granted pools |
| anyone else | 401/403 | no | no | no | no |

### Who may replicate (H10)

- **A replica holds the whole log:** every directory identity, every restricted summary, every restricted blob it fetches. Filtering an API response can't take bytes back out of a SQLite file. So Phase 2 replicates only to trusted nodes:
  - the standby;
  - a tagged node with a `replica` grant;
  - a person's machine whose owner may `read_restricted` (maintainers and admins).
- **Everyone else reads the coordinator's HTTP API over the tailnet,** which applies the same rules to every route, SSE included. They browse online only.
- **A replica's own server binds loopback only** and serves its owner (P2-21). It never serves the tailnet, so its copy is never a second door for other people.

### Wire format

HTTP/1.1. Bodies are JSON (UTF-8), except blob bytes. Errors are `{ ok: false, error: SyncError }` with a 4xx or 5xx status. Success bodies are `{ ok: true, value }`. Routes and limits are in `packages/sync/src/contract.ts` (`SYNC_ROUTES`, `WORKER_ROUTES`, `SYNC_LIMITS`).

1. **`POST /sync/v1/hello`.** The caller sends `SyncHello`: protocol, version, the roles it wants, the highest epoch it has seen, its clock, and optionally the last commit it holds. The answer is `SyncWelcome`:
   - this node's state (coordinator, recovering, handing off, retired, replica);
   - the authority it holds or follows, and any successor;
   - its head;
   - the roles granted;
   - its clock.

   Every node answers hello, so a peer can find the coordinator from any candidate address. Clock skew is checked here, before any commit moves (`clock_skew`).
2. **`GET /sync/v1/log?after=<writer>:<seq>&chain=<sha256>&limit=<n>&waitMs=<ms>`.** The answer is a `LogPage`:
   - the commits after that one, in the coordinator's log order;
   - `head`, read in the same transaction;
   - `more`;
   - the authority.

   When nothing is ready, the coordinator holds the request up to `waitMs` (at most 30 s), then answers an empty page. Without `after`, the page starts at the beginning.
3. **`POST /sync/v1/handoff`:** the standby's handoff (ADR-0018).
4. **`GET /sync/v1/blobs/:hash`:** a referenced blob, for replicas and the standby.
5. **Commits travel exactly as stored.** The replica re-validates each one: the chain, the writer's next `seq`, and every event through the ingest checks. It records its last commit after ingesting each one. A crash mid-page refetches the rest, and re-ingesting a commit it holds is a no-op.

### Resuming: the last commit is the cursor

- **A replica resumes from the last commit it holds,** on whichever coordinator it now follows. Every coordinator's log is the previous epochs' adopted prefix followed by its own commits, so any coordinator can answer for a commit it holds. There is no separate backfill route and no `cursor_unknown`.
- **The coordinator classifies `after`:**

| `after` | Answer |
| --- | --- |
| A commit it holds, with the same chain | The commits after it |
| A commit it holds, with another chain; or a writer it never had | `fork`: the replica stops until a person looks |
| Beyond what it holds, for a writer whose tenure ended earlier in its log (an epoch adopted an earlier commit of it) | `orphaned`, naming the last commit of that writer it kept. The replica exports its tail (`ReplicaLog.quarantine`), empties its log, keeps its blob cache and rebuilds from the start |
| Beyond its own writer's head | `ahead`: refused and logged. A restored store or a forgery (ADR-0018) |

- **Progress rule.** `more` is false exactly when the page ends at `head`, or the page is empty and `after` is `head`. The replica is then tailing. An empty page never moves the cursor.

### Clocks and the HLC (M1)

- **Every append moves the HLC,** ingested ones included, so a promoted standby's first event sorts after everything it has seen.
- **Ordering never uses wall-clock comparisons between machines.** Leases are timed by each side's own clocks (ADR-0014).
- **Skew is refused up front, and again per commit.** Hello catches a skewed clock before any page moves. Core gains a distinct `clock-skew` (split from `invalid-event`) for a commit whose events are more than 5 minutes ahead of the replica's clock. The replica keeps its cursor, waits until `retryAt` (`IngestResult`), and retries. Status shows `clock_skew` meanwhile.
- **A coordinator never writes far ahead of its own clock.** If the coordinator's clock jumped forward, it appended, and then the clock was corrected, its HLC stays ahead, and every later event would be ahead too. Core therefore refuses a local append (`clock-ahead`, 503 at the API) while its HLC is more than `maxPeerSkewMs` ahead of its wall clock. Replicas can then always catch up within the skew. The cost: a coordinator that wrote during a large forward jump stops writing until its wall clock catches up, and its health says so.

### Idempotency and forks

- **Ingesting the same commit twice is a no-op.**
- **The same commit reference with a different chain is a fork,** and so is an event id with different content (`id-conflict`). The replica stops (`fork`) and shows both hashes; it never picks one. The usual causes are operator errors that the rules above make detectable:
  - a store restored from a copy that kept writing;
  - an old coordinator that kept writing after a recovery promotion.

### What a read replica serves

- **Every `/api/v0` GET route,** to its owner, on loopback, from its own log and projections. `x-factory-event-head` names its own head. Event ids are global, so a browser's `Last-Event-ID` works on the replica and on the coordinator alike.
- **SSE from its own log.**
- **A replica banner.** `HealthResponse.node` says `role: "replica"`, with `syncedAt` and `lagCommits`, and `ready` on the standby.
- **No actions.** Every POST answers 403 `read_only_replica` with the coordinator to go to. Approvals are sequenced only by the coordinator (§5.9).
- **Blobs** from its cache, else fetched from the coordinator, else 503 ("not cached, and the coordinator is unreachable").
- **Hello,** but not log. Replicas don't relay to other replicas in Phase 2 (`not_coordinator`).

### How blobs travel (§2.5)

- **Manifests are in the log.** `artifact.recorded` carries the hash, type, size and sensitivity; other events reference blobs by hash.
- **Browsing replicas fetch bytes on first view.** A replica's `BlobStore` reads locally, then fetches `GET /sync/v1/blobs/:hash` from the coordinator. It checks the SHA-256, then caches the bytes. `pin` fetches every blob a run's events reference, so the run stays readable offline.
- **The standby fetches every referenced blob as it ingests** (`BlobReferences`, ADR-0018), and reports `StandbyReadiness`.
- **Tombstones.** `artifact.tombstoned` makes a replica drop its cached copy.
- **Worker uploads** go through `WORKER_ROUTES.blob` under a lease (ADR-0014), not this route. The coordinator checks the hash and the size (at most 256 MiB) and writes an upload receipt. An upload no event references within 24 h is collected.
- **Secret scan on upload** (§2.5) is a later task. The upload path is where it goes.

### Failure modes

| What happens | What the protocol does |
| --- | --- |
| A maintainer's laptop replica goes offline or sleeps | It keeps serving reads from its log; the banner shows `syncedAt`. On reconnect it resumes from its last commit, whatever the gap |
| A laptop worker goes offline mid-run | ADR-0014: it stops at its local lease deadline; the coordinator reclaims the attempt after the TTL; a late report is refused and recorded as a conflict if another lease ran |
| The coordinator restarts | Commits are durable, so every replica's last commit stays valid. Long-polls fail and retry with backoff. Nothing is lost: replicas only read |
| A partition: some peers can't reach the coordinator | Those replicas go stale and say so. Only the coordinator writes, so nothing diverges and nothing needs merging |
| A handoff | Replicas ingest the `retire` commit and move to the successor it names, if it is a candidate, and resume from their last commit |
| A recovery promotion | Replicas whose operator points them at the new coordinator resume from their last commit. One holding commits beyond what it adopted gets `orphaned`, quarantines and rebuilds |
| A replica loses its disk | It rebuilds from the start |
| A fork or an epoch conflict | The replica stops until a person acts |
| Clocks more than 5 minutes apart | Hello answers `clock_skew`, and nothing syncs until the clock is fixed. A commit ahead of the replica's clock waits until `retryAt` |

### What changes in core and the store (P2-01a)

1. **The commit journal.** The store records each transaction's commit: its events, its receipts, its queue changes, its authority change, its writer `seq` and its chain. It also adds an index from commit reference to log position, and the legacy migration.
2. **Receipts.** Each receipt is a `CommandReceipt`, with a digest instead of the whole command, and it is read before the fence (ADR-0018).
3. **Authority.** The record, the gates on `handle`, `fireTimer`, `dispatch` and `leases`, and `authority()`, `handoff()`, `retire()`, `promote()` and `resume()`, each in one transaction. Writer ids per epoch.
4. **Commit ingest.** `ingestCommit(commit, sender)` accepts commits relayed by the followed coordinator for any writer. It checks the chain and the writer's next `seq`, applies the per-event checks (except `acceptsPeer` and the user-actor check, as for coordinator-sent events today), stores receipts, and applies queue changes to dormant queues.
5. **`clock-skew`** gets its own code (with `retryAt`), and **`clock-ahead`** guards local appends.
6. **The commit size limit,** and a page reader that keeps whole commits.
7. **A public commit page and an append notification:** `commits(after, limit)` and `appended(after, signal)`. The Phase 1 server reaches into `historyPage` and polls (P1-05's follow-up); it can move to these.
8. **`composeDomains`:** one engine runs several domains (runs, the directory, context records), routed by stream prefix. `accepts` is their union, and projections are merged, so the run decider can read the directory's projection in its own transaction (ADR-0015). Today an engine takes one `Domain`, and a second engine on the same store would miss the first one's projections.

```ts
// engine(...), new members (P2-01a). Shapes P2-01b and P2-02 code against.
authority(): Promise<AuthorityState>;                     // workflow contract
commits(after: CommitRef | undefined, limit: number, maxBytes: number):
  Promise<{ commits: LogCommit[]; head: CommitRef } | { error: "orphaned" | "fork" | "ahead"; adopted?: CommitRef }>;
appended(after: CommitRef | undefined, signal: AbortSignal): Promise<void>;
ingestCommit(commit: unknown, sender: NodeId): Promise<IngestResult>;   // sync contract
handoff(successor: { node: NodeId; key: string }, drainMs: number): Promise<{ final: CommitRef; inFlight: string[] }>;
promote(input: { how: "handoff" | "recovery"; key: string; fencedBy?: CoordinatorAuthority["fencedBy"] }):
  Promise<CoordinatorAuthority>;                          // also appends coordinator.epoch_bumped
resume(by: Principal): Promise<void>;

// core, new export
composeDomains(routes: readonly { prefix: string; domain: Domain<any, any> }[]): Domain<Json, Views>;
```

`LogCommit`, `CommitRef` and `IngestResult` are the sync contract's. Core can't import `@agentrail/sync`, so it declares the same shapes, and P2-01b's tests check them with `satisfies`. `rebuildQueues`, `Domain.settles`, `heads()` and `leases.promote(floor)`, from the first design, are dropped.

## Consequences

- **New package `@agentrail/sync`.** It holds:
  - the contract (`src/contract.ts`, this ADR);
  - from P2-01b: the codec, the routes, the replicator, the transports and the replica blob store;
  - from P2-02: the worker routes (`WORKER_ROUTES`) and the lease blob store (ADR-0014).
- **`HealthResponse.node` and `AccessError.code: "read_only_replica"`** are in `api.ts`. The server's replica mode is P2-21.
- **Architecture plan §5.9 should read:**
  - "Trusted replicas (the standby, maintainers' machines) pull the coordinator's log commit by commit. Workers report through fenced calls, not their own event streams (ADR-0014). Everyone else browses the coordinator's API."
  - "A coordinator restored from a copy never writes under its old writer id."
- **The sync listener is never the browser listener.** The browser API's Host and Origin rules stay as they are.

### Conditions

1. The skew check in hello runs before any commit moves.
2. A restored store never writes under its old writer id. Replicas detect it through the chain, and a coordinator with a standby checks it at startup.
3. `NetClient.fetch` gains a per-request timeout and an abort signal (P2-01b, additive in `packages/net/src/client.ts` and `transport.ts`). Long-polls need 30 s, and the default timeout is 10 s.
4. A property test (P2-01b): any interleaving of commits, replica restarts, page sizes, cursor loss and a handoff leaves the replica's projections, receipts and dormant queues equal to the coordinator's.
5. The sync listener binds only the Unix socket and the tailnet port, and behind factory-net it is a socket only factory-net reaches.
6. Only the standby, tagged replicas and owners who may `read_restricted` are granted `replica`.

## Not verified

- **Long-polls through factory-net's `/proxy`.** 30 s requests, and many in parallel, are untested; ADR-0005 measured 1 ms calls.
- **The commit journal's cost** on SQLite and Postgres, and the commit-reference index's query plan on Postgres.
- **Tailscale's hosted control plane.** Capability maps on it are untested; ADR-0005 tested Headscale only.
- **Real NAT and DERP-only paths,** Windows, and laptop sleep and wake with tsnet.
- **Stable node keys across a tailnet re-login.** Whether a re-authenticated device keeps its stable node id is assumed, not checked. If it doesn't, an admin forgets the node and it is bound again.

## Open questions

- Should a standby relay the log to other replicas, to take load off the coordinator? Not needed at 3–15 engineers.
- Should replicas forward a person's actions to the coordinator, so approving works from a laptop's own UI? Phase 2 says no: open the coordinator's UI over the tailnet. Forwarding would make the replica vouch for a person.
- **A filtered read projection with its own cursor,** so viewers could have offline copies without restricted data. Phase 3, if anyone asks.
- What should a replica's banner do when the coordinator is unreachable for long? Show the age. Whether to offer promotion there is a UI question for P2-22.
