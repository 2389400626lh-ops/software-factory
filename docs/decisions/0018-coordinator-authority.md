# ADR-0018: Coordinator authority, handoff and recovery

- **Status:** proposed
- **Date:** 2026-11-25
- **Task:** P2-00b · **Author:** design agent, Claude Opus 5.5
- **Plan sections:** docs/architecture-plan.md §5.2 (receipts, outbox, timers, leases and the epoch), §5.9 (changing coordinator, no election), §2.5 (artifacts)
- **Related:** ADR-0013 (sync), ADR-0014 (workers), ADR-0015 (identity); the review [P2-R0](../reviews/p2-r0-design.md), findings H1–H6

## Question

Phase 2 lets a standby replace the coordinator. What makes that safe?

- Two coordinators must never both write, approve, fire timers or perform effects.
- The new one must hold exactly the history it builds on, and know what the old one may have done after it.
- A retried command, report or effect must get the answer it got the first time, on any coordinator.
- The new one must hold every byte it needs to continue a run.

The first design (ADR-0014's "promotion") failed the P2-R0 review on all four:

- It fenced the old writer only by asking it over the network.
- It rebuilt history by version vector, which can't see a divergent tail or a divergent prefix of equal length.
- It relied on external lookups for exactly-once effects.
- It kept receipts and queue settlements out of the log.
- It fetched blobs lazily on the standby.

## Options considered

| Option | For | Against |
| --- | --- | --- |
| **Planned handoff, plus an operator-fenced recovery that stays lossy and holds effects** (chosen) | No new service. The common case (maintenance, moving to a new machine) loses nothing and needs no person to judge anything. The rare case (the coordinator's machine died) is explicit about what it can't know | A dead coordinator needs a person: to confirm it is stopped, then to resume effects |
| Automatic failover with leader election (Raft, a lease in a shared store) | No person | §5.9 rejects it: a partition freezes the minority side, so an offline laptop could not write. A shared lease store is a new service to run |
| Synchronous replication: the coordinator waits for the standby before it answers or dispatches | A recovery promotion loses nothing | The coordinator stalls whenever the standby is offline. It is a laptop-friendly design's worst trade, and still doesn't fence a partitioned writer |
| Fencing tokens at every effect receiver | Real fencing | GitHub, Slack and Linear don't accept a fencing token |

## Decision

**GO WITH CONDITIONS.**

### Authority: who may write

- **Every node persists one `CoordinatorAuthority`** (`packages/workflow/src/contract.ts`). It holds:
  - the epoch, which is core's lease generation;
  - the coordinator's node id and stable transport key;
  - its writer id;
  - the commit it adopted from the previous epoch;
  - how the epoch began.
- **Core gates on it** (P2-01a). `handle`, `fireTimer`, `dispatch` and `leases.claim/renew` refuse (`not-authority`) on a node whose `AuthorityState` doesn't allow them:

| State | Commands, timers, lease grants | Effect dispatch |
| --- | --- | --- |
| `coordinator` | yes | yes |
| `recovering` | yes | no, until `factory coordinator resume` |
| `handing_off` | no (503 `unavailable`) | no new ones; in-flight ones finish |
| `retired`, `replica` | no | no |

- **The proxies follow the leases.** The coordinator opens a git session or mints a model token only for a lease it granted under its authority, and it revokes them all when it retires. A node that doesn't hold the authority holds no access to hand out.
- **The authority changes only in a commit,** in the same transaction as the epoch's `coordinator.epoch_bumped` event. The generation bump, the authority record and the recovery state are one write, so a crash leaves all or none of them (H5).
- **One writer id per tenure.** At epoch 1 the writer id is the node id, as in Phase 1. At every later epoch it is `<node>.e<epoch>`. No writer id ever spans two tenures, so a node that coordinated before can't collide with its own old commits.
- **Equal epochs conflict.** A node that holds epoch *e* under coordinator X refuses a peer that claims epoch *e* under Y (`epoch_conflict`) and stops syncing until a person acts. Two standbys can't both promote, because only one node may hold the `standby` role (`SYNC_LIMITS.standbys`), and the coordinator refuses a second.
- **Trust is configured, not discovered.** A replica or worker follows only the coordinators in its candidate list (`--coordinator a --coordinator b`). It moves to a new coordinator only:
  - on a `retire` commit that names a candidate; or
  - when an operator runs `factory replica --coordinator b` or `factory worker --coordinator b`.

  A high epoch from a node outside the list is ignored, so no peer can hijack replicas by claiming one.
- **A peer's claims are diagnostics** (H1). A hello's `epochSeen` or `last` never stops a healthy coordinator. A claim to hold more of the coordinator's own commits than it has is refused (`ahead`) and logged. One exception: at startup, a coordinator configured with a standby hellos it first. If the standby, a trusted node holding the credentials, holds commits of the coordinator's writer beyond its head, or follows a higher epoch, the coordinator doesn't start writing. It was restored from a copy, or it was replaced.

### Planned handoff (lossless)

`factory coordinator promote` on the standby, while the coordinator is reachable. It is the only promotion the 2a checkpoint uses.

1. **Readiness.** The standby is caught up and holds every referenced blob (below). It refuses otherwise and says what is missing.
2. **Handoff.** The standby calls `POST /sync/v1/handoff` (`HandoffRequest`). The coordinator:
   1. moves to `handing_off`: the API answers 503 with the successor, workers' renewals answer `stale_epoch`, and timers, lease grants and new dispatch stop;
   2. waits up to `SYNC_LIMITS.handoffDrainMs` (60 s) for effect deliveries already in flight;
   3. revokes every lease's git session and model token;
   4. commits `retire { successor, inFlight }` and moves to `retired`;
   5. answers `HandoffResult { final, inFlight }`.

   A repeated request from the same successor gets the same answer. A coordinator that crashes before step 4 hasn't retired, and the standby retries.
3. **Catch up.** The standby pulls until it holds `final`, with a matching chain.
4. **Promote.** In one commit, the standby:
   - takes epoch *e*+1, with writer `<node>.e<e+1>`, `adopted = final` and `how: "handoff"`;
   - appends `coordinator.epoch_bumped`;
   - activates its replicated queues (below).
5. **Hold in-flight attempts** for one lease TTL (ADR-0014), then reclaim them.
6. **Everyone moves.** The old coordinator becomes a replica of the new one. Replicas and workers ingest the `retire` commit and switch to the named successor, checking its transport key.

### Recovery promotion (lossy, operator-fenced)

`factory coordinator promote --recover --confirm old_coordinator_stopped[,forge_key_rotated,model_keys_rotated]`, when the coordinator is unreachable.

- **The standby can't verify the fence,** so Phase 2 doesn't pretend to (H1).
  - `old_coordinator_stopped` is required: the operator confirms that the old process is stopped and won't restart as coordinator.
  - The CLI recommends the other two: deleting the GitHub App key the old coordinator used, then waiting an hour for its installation tokens to expire, and revoking its model keys. It records which were confirmed (`fencedBy`).
  - If the operator is wrong and the old coordinator is alive behind a partition, both write. Rotating the keys is what bounds the damage: the old coordinator's forge access ends within the hour.
- **Readiness.** With blobs missing, recovery refuses unless `--allow-missing-blobs`. A run that needs a missing blob is held until the bytes arrive (below).
- **Promote.** In one commit, the standby:
  - takes epoch *e*+1, with `adopted` = the last commit it holds and `how: "recovery"`;
  - appends `coordinator.epoch_bumped`;
  - moves to `recovering`.
- **Recovering.** People can act, agents can run and timers fire, but no effect is dispatched. The banner says that the old coordinator may have acted after the standby's last commit. If its store survives, `factory coordinator orphans <old store>` lists what it holds beyond `adopted`: decisions, results and effects the new coordinator never saw.
- **`factory coordinator resume`** (an admin, on the owner socket) commits `resume`. Then every effect pending at the adopted commit is redelivered as one that may already have run (below).
- **What can be lost:** whatever the old coordinator committed after the standby's last commit. Approvals decided there must be decided again. Results recorded there are found again by the effectors' lookups, or by the person reconciling. Phase 2 accepts this loss for recovery only, and says so in the UI.

**If the old coordinator comes back:** at startup it hellos its standby and finds the higher epoch. If its own commits go beyond `adopted`, they are orphans: it stops, exports them (`factory coordinator orphans`) and rebuilds as a replica. It never writes under its old writer id again.

### History: a common committed prefix (H2)

- **The log is made of commits,** one per store transaction, chained per writer (ADR-0013). A replica ingests one commit in one transaction. A standby's head is therefore always a whole decision: never the first event of a command without the rest.
- **Each epoch names what it adopted** (`CoordinatorAuthority.adopted`). Every node's log is a prefix of the current coordinator's log, or it has a tail that was never adopted:
  - A replica that holds `A:11` while the new coordinator adopted `A:10` gets `orphaned` when it asks for commits after `A:11`. It exports its tail, empties its log and rebuilds from the coordinator. It keeps its blob cache, which is content-addressed.
  - Projections are rebuilt with the log, so a cancellation that only the orphaned tail held disappears from that replica's view. It was never part of the team's history.
  - A divergent prefix of equal length differs in its chain, so it is a `fork`: syncing stops until a person looks.
- **Which decisions must reach the standby before success or dispatch?** None, in Phase 2. Replication is asynchronous. Planned handoff loses nothing; recovery loses the unreplicated tail and holds effects, as above. Synchronous replication is a later option, for teams whose standby is always on.

### Receipts and queues replicate with the log (H4)

- **Receipts.** A commit carries a `CommandReceipt` for each command it decided:
  - the key;
  - a digest of the command (`{ actor, body, correlationId?, stream }`, canonical JSON);
  - the authenticated actor;
  - for worker commands, the lease holder;
  - the event ids it appended.

  Any node that holds the commit answers a retry from it.
- **Receipts are read before the fence** (P2-01a changes `handle`). An identical retry gets its original answer even after the lease has expired, been released or been superseded by a promotion. Only a new mutation needs a live fence. A different command under the same key is `key-conflict`. So a worker whose report committed, but whose reply was lost, learns that it landed, and a retried `rerun_gate` from before a promotion returns its first answer instead of starting a second pass.
- **Conflict records are idempotent.** `lease.conflict_detected` is recorded under the key `conflict:<stale lease id>:<current lease id>`.
- **Queues.** A commit carries its queue changes: each `enqueue` with the row, each `finish` and each `fail`. A replica applies them to dormant queues it never runs. On promotion, the standby runs what is left. So every finished row has its settlement in the log, including a revert watch that found nothing and so appended no event. `rebuildQueues` and `Domain.settles` (ADR-0013's first design) are dropped: the queues are replicated, not re-derived.
- **Phase 1 history** has no receipts or queue changes. When a store first migrates, it writes one legacy commit per existing event. A last legacy commit enqueues every row still pending. Commands decided before the migration have no replicated receipt; a retry of one after a promotion is decided again, as before.

### Effects (H3)

- **Each effector declares a guarantee** (`EffectGuarantee` in the workflow contract): `idempotent`, `lookup` or `at_least_once`.

| Effector | Guarantee | Why |
| --- | --- | --- |
| `github.open_pull_request` | idempotent | GitHub allows one open pull request per head and base; a repeat finds the first |
| `github.merge_pull_request` | idempotent | The merge is guarded by the head SHA; a second merge is refused and finds the merged one |
| `github.mark_ready` | idempotent | It sets a state |
| `github.revert` | lookup | It looks, newest first back to the original merge, for a pull request carrying its hidden marker before opening one |
| `github.comment` | lookup | It looks for its hidden marker before posting; GitHub has no conditional create |
| Linear comments, Slack posts (P2-27, P2-26) | lookup | A marker, or message metadata |
| Outbound webhooks, web push (P2-25) | at least once | The receiver may ignore `Idempotency-Key` |

- **The rules:**
  1. Only the coordinator, in `coordinator` state, dispatches.
  2. `effect.started` is recorded, and replicated, before every delivery, as Phase 1 already does.
  3. An effect with an `effect.started` and no result may have run. This covers a redelivery after the visibility timeout, a restart, a handoff's `inFlight` keys, and every pending effect after a recovery promotion. Such an effect is redelivered:
     - `idempotent`: at once;
     - `lookup`: only once `EffectAmbiguityMs` (2 minutes, longer than any effector's request timeout) has passed since its last `effect.started`, so the first call has ended on the factory's side before the lookup runs. If the lookup can't settle the outcome after three tries, the effect fails with `outcome_unknown`, and the run blocks for a person to check and retry;
     - `at_least_once`: at once, with its key.
  4. **An effector that requires approval must be `idempotent`.** Today that is the merge. A `lookup` effector can still duplicate when the provider commits the first call after the wait, so it may never carry an approval.
- **The in-memory map in `packages/effectors`** that serialises overlapping deliveries stays as an optimisation. Correctness across processes rests on the rules above.
- **Notifications stay at least once.**

### Leases and their access (H5)

ADR-0014 has the worker side. The coordinator's side:

- **Lease ids name the fence:** `<runId>:<stage>:<attempt>:g<generation>e<lease epoch>` (`LeaseId`). With the holder in `lease.granted.worker`, the durable grant record names the full fence. A standby with an empty lease table issues lease epoch 1 again, but at a new generation, so the id is new.
- **The access lives as long as the lease,** not as long as its first expiry. The git session and the model token are opened with a hard cap: the attempt's time limit plus ten minutes, or six hours when the attempt has none. The coordinator revokes both:
  - on release, reclaim and cancel;
  - within one heartbeat of the lease's expiry, through a sweep that also runs at startup;
  - on retirement.

  Renewing a lease never reissues them, so the git proxy's fixed session expiry is no longer a problem.
- **The coordinator keeps what it needs to check a report** in its store, keyed by lease id:
  - the request it built;
  - the session and token ids (never the secrets);
  - a snapshot of the session's push records, taken before it closes the session.

  Closing a session never loses the evidence a report is checked against.

### Standby readiness (H6)

- **A standby fetches every referenced blob as it ingests.** That is everything `BlobReferences` names: pinned configurations, triage content, inputs and outputs, resume archives, transcripts, feedback and intake payloads. P2-02 implements `BlobReferences` for the run domain.
- **Readiness is reported** (`StandbyReadiness`): caught up, and the number of blobs still missing. `HealthResponse.node.ready` shows it in the UI.
- **A missing blob is retryable.** The standby keeps asking for it. A blob that fails its hash is refused and asked for again.
- **Retention.** The coordinator keeps every referenced blob until a tombstone removes it. Its collector only removes uploads that nothing references. A tombstone is a commit, so the standby drops its copy in step.
- **Promotion waits for readiness.** A handoff waits for the standby to be ready. A recovery needs `--allow-missing-blobs`, and then each run that needs a missing blob is held, with the blob named, until its bytes arrive.
- **Browsing replicas still fetch on first view** (ADR-0013).

## Consequences

- **Core (P2-01a), in `packages/core` and `packages/store`:**
  - the commit journal: commits, chains, receipts and queue changes;
  - receipts before fences;
  - the authority record and its gates;
  - `engine.authority()`, `handoff` (which retires), `promote` and `resume`, each in one transaction;
  - commit ingest with dormant queues;
  - the commit size limit;
  - `clock-ahead` (ADR-0013);
  - the legacy migration;
  - `composeDomains`.
- **Workflow and effectors (P2-02):**
  - the guarantee declarations;
  - the ambiguity wait and `outcome_unknown`;
  - `BlobReferences` for runs;
  - the lease access lifecycle and the promotion hold.
- **Sync (P2-01b):**
  - the handoff route;
  - the standby's eager blob fetch and readiness;
  - `orphaned` handling.
- **CLI (P2-20):**
  - `factory coordinator promote`, with `--recover`, `--confirm` and `--allow-missing-blobs`;
  - `resume` and `orphans`;
  - candidate lists for `worker` and `replica`.
- **Architecture plan §5.9 should read:** "`factory coordinator promote` hands off from a reachable coordinator without loss. When the coordinator is gone, an operator confirms it is stopped and promotes the standby in recovery mode: unreplicated work may be lost, and effects wait until the operator resumes them."

### Conditions

1. **Tests in P2-01a:**
   - a crash at every step of promote and retire leaves either the old authority or the new one, never a mix;
   - `handle`, `fireTimer`, `dispatch` and `claim` refuse outside the states the table allows;
   - an identical command after its lease ended returns its receipt;
   - a replica of a copied store reproduces the original's pending outbox and timer keys from commits alone.
2. **Tests in P2-01b:**
   - a replica holding `A:11` against a coordinator that adopted `A:10` gets `orphaned`, quarantines and rebuilds, and its projections then equal the coordinator's;
   - a same-length forgery is a `fork`;
   - two candidates at one epoch stop the replica;
   - a peer outside the candidate list is never followed.
3. **Tests in P2-02:**
   - a fake provider that commits a comment after a replacement's first lookup posts once when the replacement waits out `EffectAmbiguityMs`;
   - the test names the duplicate it can still produce when the commit is later than that;
   - a merge redelivered after a promotion merges once;
   - an effector declared `lookup` with `requiresApproval` is refused at startup.
4. **Tests in P2-20, across processes:**
   - a handoff while two attempts run and an effect is in flight gives one PR, one comment and one merge;
   - a recovery promotion dispatches nothing until `resume`.

## Not verified

- **How long GitHub keeps processing a request after the client gave up.** `EffectAmbiguityMs` assumes well under two minutes.
- **Whether deleting a GitHub App key revokes installation tokens already minted with it.** Assumed not: hence the hour's wait.
- **The cost of one commit row per transaction and per legacy event** at Phase 2 sizes (tens of thousands of events). Not measured.
- **Eager blob fetching on a standby with a large transcript history.** Not measured.

## Open questions

- **Synchronous replication to an always-on standby,** so a recovery loses nothing. Not in Phase 2.
- **Automatic failover** with an external lease (a cloud KV, a lock in the forge). Phase 3 at the earliest.
- **Should `outcome_unknown` offer a "mark done" action** beside "retry", for effects a person confirms happened? Retry after the wait is safe today, because the lookup finds the earlier result.
