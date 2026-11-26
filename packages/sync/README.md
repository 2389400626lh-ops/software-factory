# @agentrail/sync

The peer sync protocol (ADR-0013) and the transport the worker protocol rides on (ADR-0014).

Phase 2 has one coordinator per team, the only writer, and trusted read-only replicas that never
promote (ADR-0018). Workers write no events: they call `WorkerService`, and the coordinator
records what they report.

- **The contract** is [`src/contract.ts`](src/contract.ts), owned by the lead
  (docs/phase-2/plan.md).
- **Replication and transport** (P2-01b) are the rest of `src/`, described below.
- **The worker routes** (P2-02) are `src/worker*.ts`: `/sync/v1/worker/<method>` over
  `WorkerService`, and a `WorkerService` client over `PeerTransport`.

## What is here

| File | What it is |
| --- | --- |
| `source.ts` | `sourceLog(engine, node)`: the coordinator's log as the routes serve it (`SourceLog`), over core's engine. It holds a page to `pageBytes` as it travels and sends a commit too large for a page as a `CommitStub` |
| `replica.ts` | `replicaLog({ store, exportDir })`: a replica's local log (`ReplicaLog`) over core's engine. It owns its store, because `rebuild` recreates it. `sqliteReplicaStore` is the store on a SQLite file |
| `replicator.ts` | `replicator(options, settings)`: hello, then pull the commits after the last one held, long-polling once caught up (`Replicator`), plus `rebuild()` |
| `routes.ts` | `syncRoutes(...)`: hello, log, commit and blob routes as a `SyncRoutes` group. `syncServer({ authenticator, routes })`: the handler a listener serves |
| `blobs.ts` | `replicaBlobs({ cache, transport, coordinator })`: `ReplicaBlobs`, local first, then the coordinator, checked against the hash |
| `unix.ts` | `unixTransport`, `unixListener` (a 0600 socket) and `unixAuthenticator` |
| `tailnet.ts` | `tailnetTransport` (over `NetClient.fetch`), `tailnetListener` (a private socket behind factory-net's `expose`) and `tailnetAuthenticator` (WhoIs) |
| `keys.ts` | `NodeKeys`: which stable key each node id is bound to, in memory or in a 0600 file |
| `reads.ts` | `replicaReads(...)`: what a replica's own server may answer, and to whom |
| `codec.ts`, `http.ts`, `transport.ts` | The wire format, HTTP over a Unix socket, and one transport over several kinds of address |

## How replication works

1. **Hello.** The replica sends its clock and the roles it wants. A clock more than five minutes
   off is refused (`clock_skew`) before any commit moves, and the replica checks the
   coordinator's clock in the answer too.
2. **The authority.** The first authority the replica sees binds it: the writer, the coordinator's
   node id and its key. Every page carries the authority again. Any other stops the replica
   (`fork`).
3. **Pages.** The replica asks for the commits after the last one it holds. That commit is read
   from its store every time, so a restart, a crash mid-page or a lost disk resumes from what is
   really held. Ingesting a commit it already holds is a no-op.
4. **Each commit is checked by core** in one transaction: its writer, its chain, its place in the
   sequence, each event. A refused commit leaves nothing behind.
5. **Stubs.** A commit too large for a page arrives as a stub. The replica fetches it alone from
   the commit route, checks that it is the commit the stub names, and ingests it.
6. **Tailing.** Once a page ends at the coordinator's head, the replica long-polls. A coordinator
   restart costs one failed long-poll: the replica says hello again and asks after the same commit.

### When it stops

| What the replica sees | State | What to do |
| --- | --- | --- |
| The coordinator can't be reached, or answers `unavailable` | `connecting`, retried with backoff | Nothing |
| `clock_skew`, `forbidden`, `not_coordinator`, another protocol version | `failed`, retried with backoff | Fix the clock, the grant or the address |
| A commit ahead of this node's clock | `connecting` with `clock_skew`, retried when its clock allows | Nothing, or fix the clock |
| `fork` or `ahead` from the coordinator; a commit that doesn't chain, a gap, another writer; another authority | `stopped`, error `fork` or `ahead` | `rebuild` |
| A malformed commit, or a `start` whose baseline doesn't match | `stopped`, error `invalid` | `rebuild`, after finding out why |

`rebuild` (`factory replica --rebuild`) writes the old log to `exportDir`, one commit per line,
then closes the store, deletes it and opens a new one, and the replicator copies the coordinator's
log from the start. The blob cache is a separate directory and is kept. If the old log can't be
exported, nothing is deleted.

Only a replica's store is rebuilt. `rebuild` first reads what the store itself records being
(core's `stored()`): a coordinator's store, or a store holding history no replica wrote (a Phase 1
store), is refused with `invalid` before anything is exported, closed or deleted, whatever role
the process was started with.

## Who may call

Identity comes from the transport, never from a header. A caller declares its node id in
`x-factory-node`, and the authenticator checks it against the proof.

| Transport | Proof | Roles |
| --- | --- | --- |
| `unix` | Only the socket's owner can connect (mode 0600) | Configured for the listener |
| `tailnet` | WhoIs on the address factory-net reports. The declared id must be the node's host name, and stays bound to the first stable node key seen under it | A tagged node: its grants under `agentrail.dev/cap/factory`. A person's node: `replica` when, and only when, its owner may `read_restricted` in the directory as it stands at the request (a `replica` grant on a person's node gives nothing by itself; grant-only replicas are tagged nodes), plus its `worker` grants |

| Caller | hello | log, commit | blob |
| --- | --- | --- | --- |
| `replica` | yes | yes | any blob the log references |
| `worker` | yes | 403 | 403 here; it reads blobs under its lease (`WORKER_ROUTES.blob`) |

A replica's own node answers hello, and `not_coordinator` for everything else.

## What a replica serves

`replicaReads` is the rule P2-21's server applies before any route reads the replica's log:

- **Its owner only.** A request is served only when it arrived on the owner's 0600 socket or in a
  `factory login` session. Loopback, the tailnet and anything unproven get 401.
- **Nothing before the baseline.** Until the replica holds the `start` commit, every route but
  health answers 503 `replica_syncing`, naming the coordinator.
- **No actions.** Anything that isn't a read answers 403 `read_only_replica`.
- **Events per viewer.** `events(source, rights)` filters a list or an open stream one event at a
  time, with the viewer's rights as they stand after that event (ADR-0015, "Event disclosure").

## Wiring it

```ts
// The coordinator
const log = sourceLog(engine, node);
const handle = syncServer({
  authenticator: unixAuthenticator({ roles: ["replica", "worker"] }),
  routes: [syncRoutes({ log, blobs: { store, referenced } }) /*, the worker routes */],
});
const { address, closed } = await unixListener({ socketPath }).listen(handle, signal);

// A replica
const local = await replicaLog({
  store: sqliteReplicaStore({ open, path, node: "laptop", domain }),
  exportDir,
});
const sync = replicator({
  log: local,
  transport: unixTransport({ node: "laptop" }),
  coordinator: address,
  roles: ["replica"],
});
await sync.run(signal); // returns when `signal` aborts
```

`local.core()` is the replica's engine, for reads. A rebuild replaces it, so ask for it each time.

## Tests

`bun run test packages/sync` and `bun test packages/sync`. Every replication test runs two engines
over a real Unix socket. The tailnet tests use a stand-in for factory-net and its WhoIs golden
files; there is no tailnet. The property test runs 60 cases by default:
`SF_SYNC_PROPERTY_RUNS=1000 bun run test packages/sync/test/property.test.ts` runs more.
