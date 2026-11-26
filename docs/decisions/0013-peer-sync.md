# ADR-0013: Peer sync protocol

- **Status:** proposed
- **Date:** 2026-11-25
- **Task:** P2-00 · **Author:** design agent, Claude Opus 5.5
- **Plan sections:** docs/architecture-plan.md §5.9 (peer sync, network layers), §5.2 (event store, HLC), §2.5 (artifact sync), §5.6 (identity)
- **Related:** ADR-0005 (factory-net, WhoIs), ADR-0014 (workers and promotion), ADR-0015 (users and roles)

## Question

How do peers keep a copy of the coordinator's log, so a laptop can browse offline and a standby can take over, and how do artifact bytes follow? It has to run over factory-net's tunnel (or a Unix socket on one host), build on core's `ingest(event, sender)` and per-node event ids, and never let a peer change the team's history.

## What exists

Read in the code, not run:

- **Event ids are per node.** `formatEventId(node, seq)`: `<node>:<seq>`, gapless per node (`packages/contracts/src/envelope.ts`).
- **The HLC.** `tick(node, now, observed)` (`packages/core/src/clock.ts`) encodes wall time, a counter and the node, so string order is causal order. The engine keeps the highest HLC it has seen in the `clock` bucket, including ingested events.
- **`ingest(event, sender)`** (`packages/core/src/engine.ts`) already:
  - validates the envelope;
  - requires `sender === event.node`;
  - is idempotent by id, and answers `id-conflict` when the content differs;
  - refuses the node's own events;
  - refuses a user-actor event, or one `acceptsPeer` rejects, unless the sender is `coordinatorNode`;
  - refuses an HLC more than `maxPeerSkewMs` (5 min) ahead;
  - requires the next `seq` for that node (`sequence-gap`) and a rising HLC (`clock-regression`);
  - runs no intents for ingested events, so they cause no effects or timers.
- **The store.** It has a position-ordered `historyPage(after, limit)`, per-node `latest(node)`, and a single writer per file (§5.9).
- **Leases.** A lease carries a per-store `generation` (`leases.promote()` raises it) next to its per-stream epoch.
- **Blobs.** The Phase 1 server serves a blob only when the log references it (`referencesBlob`).
- **factory-net.** `NetClient.fetch` reaches tailnet peers through `/proxy` at about 1 ms p50 (ADR-0005), with WhoIs for the caller. It buffers response bodies, has a 10 s default timeout and takes no abort signal.

## Options considered

| Option | For | Against |
| --- | --- | --- |
| **Replicas pull pages after a cursor, long-polling for new ones** (chosen) | No inbound port on any laptop; each replica owns its progress; backpressure is free; resuming is one stored string; fits `NetClient.fetch`, which buffers | One request per page; live latency is a long-poll round trip (milliseconds on a tailnet) |
| The coordinator pushes to replicas (SSE or WebSocket) | Lowest latency | The coordinator tracks every replica; long-lived streams through factory-net's `/proxy` are untested; replicas need reachable addresses |
| Every node writes its own stream and syncs with every other (§5.9 read literally, workers included) | A worker's log is its offline buffer | Gapless per-node ingest means one stale worker event blocks all later ones unless every event is accepted. Fencing moves into a new reaction hook, and the coordinator can't do I/O (checking a push, reading a commit) before it records a report. ADR-0014 takes the RPC path for workers instead |
| NATS JetStream | Mature replication and KV | A server to run and operate; §5.9 puts it in Phase 5 |
| Copy the SQLite file (Litestream and the like) | No code | A replica would open a copied database, against §5.9's "no file is ever shared"; no per-event checks; no authorization |

## Decision

**GO WITH CONDITIONS:** the coordinator's log is the team stream. Replicas pull it page by page over a sync listener that is separate from the browser API. They ingest each event through core's `ingest`, extended for relayed events. Blobs are fetched on first view.

### Who writes

- **The coordinator writes the team's log.** Workers write no events: they call `WorkerService` (ADR-0014), and the coordinator records what they report. Replicas write nothing.
- **A promoted standby writes under its own node id,** never the old coordinator's.
- **No store is ever restored from a copy and then written under the same node id.** Its `seq`s would collide with ones peers already hold. A restored coordinator takes a new node id. The coordinator checks this at every hello (`SyncHello.heads`): if a peer holds more of the coordinator's own node than the coordinator does, the coordinator stops and says so.

### Transport and identity

- **Two transports in Wave 1, a third in Wave 2.**
  - `unix`: HTTP over a 0600 socket in the state directory, for processes on one machine.
  - `tailnet`: HTTP through factory-net. The coordinator exposes its sync listener on a tailnet port, never on the browser listener, and calls peers with `NetClient.fetch`.
  - `https` with device-key signed requests: Wave 2 (P2-23), for teams without a tailnet. §5.9 says no VPN is required.
- **Identity comes from the transport, never from a header.** The caller declares its node id in `x-factory-node`, and the authenticator checks it against the proof:

| Transport | Proof | Node id | Roles |
| --- | --- | --- | --- |
| `unix` | Only the socket's owner can connect | The declared id | All, by configuration (`factory up --serve-workers`) |
| `tailnet` | WhoIs on `Factory-Net-Remote-Addr`, which factory-net overwrites (ADR-0005 condition 2) | Must equal the WhoIs node's host name | A tagged node: the grants under `agentrail.dev/cap/factory` in its capability map (`[{ "role": "worker", "pools": ["laptop"] }]`), nothing otherwise. A person's node: `replica` when its owner, resolved through the directory (ADR-0015), is at least a viewer, plus any grants |

- **Roles** (`NodeRole`):

| Caller | hello | log, backfill | blob GET | blob PUT | worker routes |
| --- | --- | --- | --- | --- | --- |
| `replica` | yes | yes | referenced by the log, and not restricted unless the owner may `read_restricted` | no | no |
| `standby` | yes | yes | everything referenced | no | no |
| `worker` | yes | no | what its live lease's request names | under its own live lease | yes, in its pools |
| anyone else | 401/403 | no | no | no | no |

### Wire format

HTTP/1.1. Bodies are JSON (UTF-8), except blob bytes. Errors are `{ ok: false, error: SyncError }` with a 4xx or 5xx status. Routes and limits are in `packages/sync/src/contract.ts` (`SYNC_ROUTES`, `SYNC_LIMITS`).

1. **`POST /sync/v1/hello`.** The caller sends `SyncHello`: protocol, version, the roles it wants, the highest epoch it has seen, its clock, and optionally its version vector. The answer is `SyncWelcome`: this node's role (coordinator or replica), the coordinator it follows, its epoch, the roles granted, and its clock. Every node answers hello, replicas included, so a peer can find the coordinator from any address it has. Clock skew is checked here, before any event moves: a difference above `maxSkewMs` is `clock_skew`.
2. **`GET /sync/v1/log?after=<cursor>&limit=<n>&waitMs=<ms>`.** The answer is `LogPage`: events after the cursor, in the coordinator's log order, at most 500 events or 4 MiB. When none are ready, the coordinator holds the request up to `waitMs` (at most 30 s), then answers an empty page.
3. **`POST /sync/v1/backfill`** with `{ have: VersionVector, after?, limit? }`. The answer is every event the vector doesn't cover, in log order, paged the same way. A replica uses it when its cursor is refused, on first contact with a new coordinator, and after losing its store.
4. **Events travel exactly as stored.** The replica re-validates each one. The cursor is opaque: it names the coordinator, its epoch and its store position, and any other node answers `cursor_unknown`. The replica stores the cursor after it has ingested a page. A crash mid-page refetches it, and re-ingesting is a no-op.

### Cursors, pull and backfill

- **A cursor follows the tail.** It is cheap: it is the store's own position.
- **A version vector is the recovery tool.** It is `{ node → highest seq }`, which `heads()` reads in one query. It works across coordinators, because event ids are global and every origin node's events stay in `seq` order in any coordinator's log. A backfill filters by the vector, so it never resends what the replica has.
- **Pull, not push.** Replicas long-poll. Workers push reports, but over the worker protocol (ADR-0014), not as events.

### Clocks and the HLC

- **Every append moves the HLC,** ingested ones included, so a promoted standby's first event sorts after everything it has seen.
- **Ordering never uses wall-clock comparisons between machines.** Leases are timed by each side's own clock (ADR-0014).
- **Skew is refused up front.** Core refuses an event more than 5 minutes in the future. Today that answer is a generic `invalid-event`, which would look like corruption. Core gains a distinct `clock-skew`, and hello catches the skew before any page moves.

### Idempotency and forks

- **Ingesting the same event twice is a no-op.**
- **An id with different content is a fork.** Core answers `id-conflict`. The replica stops (`fork`) and shows both versions' hashes; it never picks one. The usual causes are an old coordinator that kept writing after a promotion, or a store restored from a copy that kept its node id. Both are operator errors, which the rules above make detectable.

### What a read replica serves

- **Every `/api/v0` GET route,** from its own log and projections. `x-factory-event-head` names its own head. Event ids are global, so a browser's `Last-Event-ID` works on the replica and on the coordinator alike.
- **SSE from its own log.**
- **A replica banner.** `HealthResponse.node` says `role: "replica"`, with `syncedAt` and `lagEvents`.
- **No actions.** Every POST answers 403 `read_only_replica` with the coordinator to go to. Approvals are sequenced only by the coordinator (§5.9).
- **Blobs** from its cache, else fetched from the coordinator, else 503 ("not cached, and the coordinator is unreachable").
- **Hello,** but not log or backfill. Replicas don't relay to other replicas in Phase 2 (`not_coordinator`).

### How blobs travel (§2.5)

- **Manifests are in the log.** `artifact.recorded` carries the hash, type, size and sensitivity; other events reference blobs by hash.
- **Bytes move on first view.** A replica's `BlobStore` reads locally, then fetches `GET /sync/v1/blobs/:hash` from the coordinator. It checks the SHA-256, then caches the bytes.
- **`pin`** fetches every blob a run's events reference, so the run stays readable offline.
- **Tombstones.** `artifact.tombstoned` makes a replica drop its cached copy.
- **Worker uploads.** Workers upload outputs with `PUT` under their lease. The coordinator checks the hash and the size (at most 256 MiB). An upload no event references within 24 h is collected.
- **Secret scan on upload** (§2.5) is a later task. The upload path is where it goes.

### Failure modes

| What happens | What the protocol does |
| --- | --- |
| A laptop replica goes offline or sleeps | It keeps serving reads from its log; the banner shows `syncedAt`. On reconnect it resumes from its cursor, whatever the gap |
| A laptop worker goes offline mid-run | ADR-0014: it stops at its local lease deadline; the coordinator reclaims the attempt after the TTL; a late report is refused and recorded as a conflict if another lease ran |
| The coordinator restarts | Positions are durable, so cursors stay valid. Long-polls fail and retry with backoff. Nothing is lost: replicas only read |
| A partition: some peers can't reach the coordinator | Those replicas go stale and say so. Only the coordinator writes, so nothing diverges and nothing needs merging |
| The coordinator is replaced (promotion) or restored | Replicas find the higher epoch through hello on their candidate addresses. Their cursor is `cursor_unknown` there, so they backfill by version vector |
| A replica loses its disk | Backfill from an empty vector |
| A fork | The replica stops with `fork` until a person acts (above) |
| Clocks more than 5 minutes apart | Hello answers `clock_skew` and nothing syncs until the clock is fixed |

### What changes in core (P2-01)

1. **Relayed ingest.** `ingest(event, sender)` also accepts `event.node !== sender` when `sender` is the coordinator this node follows. The per-origin gapless and HLC checks stay. Relayed events skip `acceptsPeer` and the user-actor check, as coordinator-sent events already do.
2. **The followed coordinator is state, not a constructor option.**
   - `follow(node, epoch)` persists it in the `clock` bucket.
   - It refuses a lower epoch than the one followed now.
   - The constructor option stays as the initial value.
3. **`clock-skew`** gets its own error code, split from `invalid-event`.
4. **`heads()`**: the version vector, one grouped query on SQLite and Postgres (a new `StoreTransaction.heads()`).
5. **A public paged history and an append notification:** `page(after, limit)` and `appended(after, signal)`. The Phase 1 server reaches into `historyPage` and polls (P1-05's follow-up); it can move to these.
6. **For promotion (ADR-0014):**
   - `rebuildQueues()` re-derives the outbox and timers from the log. A new optional `Domain.settles(event)` names the effect and timer keys an event closes.
   - `leases.promote(floor)` sets the generation to the higher of the current one and the highest `coordinator.epoch_bumped` in the log, plus one.
7. **`composeDomains`**: one engine runs several domains (runs, the directory, context records), routed by stream prefix. `accepts` is their union. Today an engine takes one `Domain`, and a second engine on the same store would miss the first one's projections.

Three Wave 1 tasks code against these hooks before P2-01 lands them, so their shapes are fixed here. They are additive to `packages/core/src/domain.ts` and the engine:

```ts
// Domain, optional: the outbox and timer keys this event closes. Used only by rebuildQueues.
settles?(event: EventEnvelope): { effects?: readonly string[]; timers?: readonly string[] };

// engine(...), new members
rebuildQueues(): Promise<{ effects: number; timers: number }>; // replays intents, minus settles
heads(): Promise<Record<NodeId, number>>;
follow(coordinator: NodeId, epoch: number): Promise<{ ok: true } | { ok: false; error: "stale-epoch" }>;
page(after: number | string | undefined, limit: number): Promise<{ position: number | string; event: EventEnvelope }[]>;
appended(after: number | string | undefined, signal: AbortSignal): Promise<void>;
leases.promote(floor?: number): Promise<number>; // max(current, floor) + 1

// core, new export
composeDomains(routes: readonly { prefix: string; domain: Domain<any, any> }[]): Domain<Json, Views>;
// A command or event goes to the first route whose prefix its stream starts with ("run:", "directory").
```

P2-02 implements `settles` for the run domain, and P2-03 writes the directory as a domain that `composeDomains` can route to (streams `directory`).

## Consequences

- **New package `@agentrail/sync`.** It holds the contract (`src/contract.ts`, this ADR) and, from P2-01, the codec, the routes, the replicator, the transports and the replica blob store. The worker routes are P2-02's (ADR-0014).
- **`HealthResponse.node` and `AccessError.code: "read_only_replica"`** in `api.ts`. The server's replica mode is P2-21.
- **Architecture plan §5.9 should read:**
  - "Replicas pull the coordinator's log; workers report through fenced calls, not their own event streams (ADR-0014)."
  - "A coordinator restored from a copy takes a new node id."
- **The sync listener is never the browser listener.** The browser API's Host/Origin rules stay as they are.

### Conditions

1. The skew check in hello runs before any event moves.
2. A restored store never writes under its old node id, and the coordinator checks peers' vectors at hello.
3. `NetClient.fetch` gains a per-request timeout and an abort signal (P2-01, additive in `packages/net/src/client.ts`). Long-polls need 30 s, and the default timeout is 10 s.
4. A property test (P2-01): any interleaving of appends, replica restarts, page sizes, cursor loss and a coordinator change leaves the replica's projections equal to the coordinator's.
5. The sync listener binds only the Unix socket and the tailnet port.

## Not verified

- **Long-polls through factory-net's `/proxy`.** 30 s requests, and many in parallel, are untested; ADR-0005 measured 1 ms calls.
- **Backfill cost on a large log.** The vector filter scans history. That's fine at Phase 2 sizes (tens of thousands of events); not measured.
- **`heads()` on Postgres.** The query plan is not checked.
- **Tailscale's hosted control plane.** Capability maps on it are untested; ADR-0005 tested Headscale only.
- **Real NAT and DERP-only paths,** Windows, and laptop sleep and wake with tsnet.
- **Restricted event payloads.** Only restricted blob bytes are withheld from replicas. Whether some event payloads (summaries) must also be withheld is open.

## Open questions

- Should a standby relay the log to other replicas, to take load off the coordinator? Not needed at 3–15 engineers.
- Should replicas forward a person's actions to the coordinator, so approving works from a laptop's own UI? Phase 2 says no: open the coordinator's UI over the tailnet. Forwarding would make the replica vouch for a person.
- What should a replica's banner do when the coordinator is unreachable for long? Show the age; whether to offer promotion there is a UI question for P2-22.
