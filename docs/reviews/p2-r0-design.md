# P2-R0: review of the Phase 2 design (GPT-6.2 Astra, 2026-11-25)

**Reviewed:** `969685c...phase-2/p2-00` at `06af980`. The review is read-only; it made no edits and no live calls.

**Verdict:** **No.** The twelve parallel Wave 1 briefs aren't ready, even with the high findings fixed. The lead must first:
- publish the corrected cross-package interfaces;
- settle file ownership;
- settle the relay's path mapping.

Independent leaf tasks can start earlier. No correction needs a live account.

## High

1. **Promotion doesn't fence the old writer.**
   - **Where:** ADR-0014 "promotion"; ADR-0013 "follow"; `packages/core/src/engine.ts` (dispatch, around line 191).
   - **Problem:** A partition can hide coordinator A from standby B while A still reaches the forge. B promotes, and both schedulers then accept approvals, fire timers and dispatch effects. Removing A's tailnet access leaves its upstream credentials usable.
   - **Also:** Two standbys can each compute the same `max(current, floor) + 1`, and `follow` rejects only *lower* epochs.
   - **Fix:**
     - Require positive fencing for every promotion, including when the primary is unreachable. A manual handoff works only if the operator can verify that the old writer and its effect access are disabled.
     - Persist the authorised `(generation, coordinator identity)` pair, and reject equal-generation conflicts.
     - Gate startup, writes, timers, dispatch and the proxies on that authority.
     - Treat a peer's claimed `heads` or `epochSeen` as a diagnostic until corroborated. Otherwise an ordinary replica can stop a healthy coordinator by reporting an invented head.

2. **Backfill can't establish a common committed history.**
   - **Where:** ADR-0013 "cursors and backfill"; ADR-0014 "orphan handling".
   - **Problem:** B promotes holding `A:1…10`, while replica R already has `A:11`, a cancellation B never received. R sends `{A:11}` and gets `B:1`. Every per-origin sequence check passes, yet R keeps a cancellation B lacks.
   - **Also:**
     - The vector filter hides a divergent prefix of equal length.
     - Pages can split one command's transaction, so a standby can promote after ingesting only the first event of it.
   - **Fix:**
     - Add transaction boundaries and a verifiable common-prefix checkpoint.
     - Add a recovery rule that quarantines divergent tails and rebuilds projections.
     - Define which acknowledged decisions must reach a standby before success or external dispatch.
     - If losing an acknowledged tail is acceptable, make it an explicit recovery mode that requires reconciliation.

3. **An external lookup can't guarantee exactly-once effects.**
   - **Where:** ADR-0014 "effect invariants"; `packages/effectors/src/index.ts` (around line 45); `packages/effectors/src/pulls.ts` (the comment lookup, around line 170).
   - **Problem:** A comment POST can still be in flight at the provider when the coordinator crashes. The replacement sees no marker yet and posts again. Phase 1 serialises overlapping deliveries with an in-memory map, and an outbound webhook receiver is free to ignore `Idempotency-Key`.
   - **Fix:**
     - Specify the guarantee per effector.
     - For automatic replay of consequential operations, require atomic idempotency at the receiver or a conditional write.
     - Give ambiguous outcomes a durable reconciliation state.
     - Keep notifications explicitly at least once.
     - Test a provider that commits the original write *after* the replacement's lookup.

4. **Receipts and queue settlements can't be rebuilt from the proposed log.**
   - **Where:** `packages/core/src/engine.ts` (receipt ordering, around line 99); the P2-02 settlement contract in `docs/phase-2/plan.md`; `packages/workflow/src/decide.ts` (revert-watch completion, around line 1676).
   - **Problem:** A report commits, its lease ends, and the reply is lost. Core checks the stale fence before reading the receipt, so the worker's durable outbox can't tell success from rejection.
   - **Also:**
     - After promotion, retrying an old `rerun_gate` key can start another pass if the run has since become blocked again.
     - Some queue rows finish with no closing event at all, such as a revert-watch search that found nothing.
   - **Fix:**
     - Replicate a command receipt holding the authenticated caller, the key, a digest of the request and the result.
     - Record an explicit settlement for every finished queue row.
     - Let an identical authenticated retry get its original result after the lease expires; only a new mutation needs a live fence.
     - Make conflict recording idempotent too.

5. **A lease can outlive its credentials, and a replacement can reuse its lease ID.**
   - **Where:** `packages/workflow/src/contract.ts` (worker access and renewal, around line 686); `go/factory-net/internal/gitproxy/session.go` (expiry around line 155, revocation around line 238); `packages/workflow/src/scheduler.ts` (lease ID, around line 652).
   - **Problem:** `LeaseRenewal` returns timestamps only. The git session has a fixed expiry, and reopening it with a later expiry conflicts. So a healthy worker can keep renewing for several minutes but lose its push capability after the first.
   - **Failure paths to handle:** a partial grant, a lost assignment reply, cancellation, release, expiry, restart and demotion.
   - **Also:**
     - An explicit git close deletes the push evidence the coordinator needs to verify the report.
     - Phase 1's lease ID leaves out the generation, so a standby with an empty lease table can issue `lease1` again for the same attempt.
   - **Fix:**
     - Put the full fence in the durable grant identity and the audit record.
     - Specify how both capabilities are renewed or reissued, and how in-flight access is revoked.
     - Keep immutable push evidence after close.
     - Make the generation bump, the promotion record and the recovery state crash-safe.

6. **A fully synchronised standby can still lack the bytes it needs to run.**
   - **Where:** ADR-0013 "blob transfer"; `packages/workflow/src/engine.ts` (configuration recovery, around line 122).
   - **Problem:** Reading every manifest doesn't fetch the pinned configuration, the triage content, the resume archive or the evidence. If A fails after B gets the manifest but before anyone opens the blob, B has zero event lag and still can't resume the run.
   - **Fix:**
     - Define a standby readiness checkpoint covering the transitive set of required blobs, with verified hashes, a retryable missing-bytes state, and retention through the checkpoint.
     - Gate promotion, or the resumption of each run, on that checkpoint.
     - Lazy fetching stays right for browsing replicas.

7. **Worker report checks leave part of the approved artifact under the worker's control.**
   - **Where:** ADR-0014 "report validation"; `packages/workflow/src/decide.ts` (output checks, around line 914); `packages/sync/src/contract.ts` (`BlobAuthority`, around line 316).
   - **Problem:** The ADR checks only the last pushed head, so a report can pair a genuine head with a different base ref or base commit. Phase 1 checks the reported hash, repo and push ref, but the hash is computed from the submitted fields, and the PR effector uses the reported base ref.
   - **Fix:**
     - Build the git metadata from the durable assignment and the proxy's push record, and compare the complete tuple before describing or recording the change.
     - For blob outputs, persist successful upload provenance by full fence and hash, including when the bytes were already present. `mayWrite(peer, lease)` alone can't supply that evidence.

8. **WhoIs proves a device identity, but the design grants human authority from reachability.**
   - **Where:** ADR-0015 "channel proofs"; `go/factory-net/internal/api/expose.go` (forwarding, around line 214); `packages/sync/src/contract.ts` (peer grants, around line 105).
   - **Problem:**
     - A local process on a shared coordinator can reach loopback and act as the owner.
     - A worker on an untagged, maintainer-owned device can reach a human route with the maintainer's WhoIs identity.
     - factory-net correctly overwrites the forwarded address, but that protects only requests that actually pass through it.
   - **Fix:**
     - Use an authenticated owner session or an owner-only socket for privileged local actions.
     - Use an isolated backend for factory-net forwarding.
     - Use distinct worker and human credentials where one device serves both.
     - Bind nodes to the stable transport key.
     - Make authorised pools and security-sensitive tags explicit grants; `WorkerHello.tags` is self-reported.

9. **An unbound identity can inherit a role, and rebinding can change separation of duties.**
   - **Where:** ADR-0015 "principal IDs"; `packages/workflow/test/contract-phase2.test.ts` (directory example, around line 143); `packages/workflow/src/decide.ts` (authorisation, around line 2292).
   - **Problem:**
     - The schema and tests accept an active user `alice` with no identities. An unbound GitHub login `alice` resolves to the same principal, so a role lookup by ID can grant it that user's authority.
     - An unbound Slack requester can be the same person as a bound GitHub approver without the factory knowing.
     - Resolving an old alias against its *current* owner changes historical exclusions when the alias moves.
   - **Fix:**
     - Use immutable internal person IDs, stable provider subjects scoped by issuer, and versioned bindings, with an explicit mapping for Phase 1 principals.
     - Require established identity for cross-channel approvals where independence must be proved.
     - Apply canonical exclusions, current roles and revocation inside the command transaction, on every channel.
     - Note that Phase 1's workflow decider has its own identity checks outside `packages/approvals`.

10. **Viewer replicas receive data the API promises to hide.**
    - **Where:** ADR-0013 "replica permissions"; ADR-0015 "directory events"; `DirectoryResponse` in `packages/contracts/src/api.ts` (around line 441).
    - **Problem:** Every viewer can pull the raw log, and `user.identity_bound` carries the identity that `GET users` promises to show only to admins. Filtering the directory response or refusing a blob GET can't remove those bytes from the viewer's SQLite file.
    - **Fix:**
      - Limit full-fidelity replication to trusted nodes, or define a separately authorised read projection with its own cursor.
      - Apply the same disclosure rules to SSE and cached reads.
      - Give the public directory response its own type. The current `Directory` base requires `users[].identities`, so leaving them out breaks the contract.

11. **The hosted relay can read every delivery, and its envelope can't attest arrival time or order.**
    - **Where:** ADR-0017 "accepting and handing over deliveries".
    - **Problem:**
      - The provider posts plaintext to the relay. The relay reads the body, can echo a Slack challenge, and only then seals it. HPKE protects only the stored ciphertext.
      - Anyone with the endpoint's public key can seal a once-valid provider body with a chosen `receivedAt` and sequence.
      - Provider HMAC verification still protects the signed body. It doesn't prove when the relay first saw it, and deduplication can't catch an old delivery the coordinator never received.
    - **Fix:**
      - Choose and document a trusted plaintext ingress, or move encryption to an ingress the provider or customer controls before using the hosted relay.
      - Authenticate ACKs explicitly. Sign the endpoint, the method, the query, a body digest that includes `through`, and a replay-resistant request ID.
      - Advance an ACK only after durable, contiguous processing.

12. **Push intake has no replay and admission contract bound to its source.**
    - **Where:** ADR-0016 "intake pipeline" and "provider signatures"; `packages/intake/src/contract.ts` (the observation, around line 71).
    - **Problem:**
      - Under the ADR's signature formulas, Sentry's body HMAC covers neither its timestamp nor its resource header.
      - PagerDuty's `event.occurred_at` is in the authenticated body, but an occurrence time doesn't prove a delivery is fresh.
      - **Most important:** verification is per source, but the matcher searches sources by type, and `IntakeObservation` drops the authenticated source. So a valid delivery for source A could start source B's workflow.
    - **Fix:**
      - Carry the verified installation and source through matching.
      - Scope the durable dedupe key to that source and the authenticated event material.
      - Specify freshness per provider.
      - Make the intake transaction recoverable before the ACK.
      - Let only the authenticated Socket Mode transport construct input marked as connection-verified.

## Medium

1. **The clock checks need explicit recovery rules.**
   - **Where:** ADR-0013 "clocks"; ADR-0014 "worker deadline".
   - **Problem:** A coordinator's clock can jump forward, append, then correct itself. The hello then passes while the next event's HLC is still too far ahead.
   - **Fix:**
     - Keep per-event skew enforcement, keep the cursor when an event is refused, and say when to retry.
     - For workers: define the first deadline before any renewal has succeeded; measure on both clocks from when the request was sent; and stop a delayed renewal reply from reviving an expired assignment.
   - **Tests:** a delayed first claim, sleep, wall-clock rollback, and replies out of order.

2. **The page limit has no progress rule for one oversized event.**
   - **Where:** `packages/sync/src/contract.ts` (limits, around line 69; `BackfillRequest`, around line 240).
   - **Problem:** A valid legacy event larger than 4 MiB fits in no page. Retrying at the same cursor loops forever, and skipping it loses the event.
   - **Fix:**
     - Define a transfer path for existing oversized events, and a size bound on admitting new ones.
     - For a filtered backfill, the cursor tracks the last position *examined*.
     - The switch to tailing uses a consistent high-water mark, including on empty pages.

3. **The worker relay's stated route rejects Phase 1 git session URLs.**
   - **Where:** P2-06's acceptance criteria in the plan; `go/factory-net/internal/gitproxy/session.go` (URL construction, around line 168).
   - **Problem:** P2-06 must accept only `/git/` and `/model/`. ADR-0014 says to change only the git URL's origin, but the real data URL starts `/<session-id>/<secret>`, so a legitimate clone misses the allowed prefix.
   - **Fix:** Specify the exact mapping from external to internal paths, on a fixed data-plane listener. Keep the owner-only `/git/sessions` management API unreachable from the relay.

4. **The Wave 1 lanes still share files and lack interfaces.**
   - **Where:** the Wave 1 roster; `packages/net/src/transport.ts` (around line 24).
   - **Problems:**
     - P2-01 needs real HTTP cancellation in `net/src/transport.ts`, which belongs to P2-06.
     - The sync lane excludes the worker *source* files but includes the worker *tests*, which belong to P2-02.
     - P2-02 must prove that an upload belongs to a lease. P2-01 owns upload handling, and their shared interface has no upload receipt.
     - The approval changes also need workflow-decider work outside P2-03's lane.
   - **Fix:**
     - Publish the shared signatures on the base.
     - Assign each file and each test to exactly one task.
     - Split P2-01 into a core-recovery checkpoint, then replication and transport.
   - **Sound as is:** the order of the serialised scheduler lane.

5. **Budget admission doesn't specify spend deltas or reservations.**
   - **Where:** `packages/workflow/src/contract.ts` (spend and admission types, around line 803); `schemas/v1beta1/factory.schema.json` (workflow budget scope, around line 120).
   - **Problem:** `SpendRecord` is a run's "spend so far" at one instant, so summing two cumulative samples double-counts. Two simultaneous starts can also both pass the same remaining limit.
   - **Fix:**
     - Define timestamped deltas, with attribution to repository and group.
     - Make the estimate reservation atomic, with settlement and release.
     - Add a run that crosses midnight and two concurrent admissions to P2-08's acceptance cases.

## Low

1. **The contract tests give more confidence than their fixtures warrant.**
   - **Where:** `packages/workflow/test/contract-phase2.test.ts` (around lines 33 and 137).
   - **Problem:**
     - The assignment casts `{ runId }` to `AgentStageRequest`.
     - The fake fence check leaves out `stream`.
     - Release leaves the fake lease valid.
     - `canonical` returns its argument unchanged.
     
     So these tests pass with broken assignment serialisation, retries after release, and historical identity binding.
   - **Fix:**
     - Replace the casts with complete `satisfies` fixtures.
     - Exercise real JSON success and refusal bodies, a lost report ACK, a retry after release, and identity rebinding.
     - Give `Result<void>` an explicit success shape on the wire, because JSON drops `value: undefined`.

2. **Solo `role:` resolution changes behaviour.**
   - **Where:** ADR-0015, "existing resolver" and "solo behaviour".
   - **Problem:** Phase 1 leaves role references unresolved. The ADR now resolves three roles to the owner, which can change the fallback a pre-existing approval policy takes.
   - **Fix:** Document the change or gate it on team initialisation, and add a fixture with a legacy policy.

## What is sound
- **Pull replication.** Per-origin sequence checks, immutable event IDs, and advancing the cursor only after ingestion all support ordinary reconnects and mid-page retries against the same authority. Core's suppression of intents during ingest is the right default for a browsing replica.
- **Worker RPCs.** Fenced RPCs keep approval sequencing and authoritative workflow decisions at the coordinator.
- **Credentials.** Exact-ref git sessions, and keeping the upstream model and forge credentials at the coordinator, are sound foundations.
- **Intake boundaries.** Verifying the signature on the raw bytes before any business parsing, provider-specific adapters, and separate ingress and browser listeners are the right boundaries.
- **Relay keys.** The relay's separate encryption and pull-authentication keys serve distinct purposes.
- **Compatibility.** The factory schema addition is optional, the user schema is new, and the existing TypeScript response and policy fields stay source-compatible.
- **Owner checks.** The live checks that need the owner are clearly separated from the offline work.

**Verification:** `bun run test packages/sync packages/contracts packages/workflow/test/contract-phase2.test.ts` passed (146 tests, Node v24.22.3). `git diff --check` passed.

## Fix status (P2-00b, 2026-11-25)

Answered on `phase-2/p2-00b` by the design agent (Claude Opus 5.5). "Design" means the ADR and the contract now say how it works. "Scope" means Phase 2 promises less, and the plan's milestones and exit criteria say so. Nothing is implemented beyond the contracts and their tests.

| Finding | Answer | Where |
| --- | --- | --- |
| H1 Promotion doesn't fence the old writer | Design and scope. A persisted `CoordinatorAuthority` (epoch, coordinator, key, writer id) gates commands, timers, dispatch and lease grants. A planned handoff makes the old coordinator drain, revoke and retire in a commit before the standby promotes. When the old coordinator is unreachable, promotion is a recovery that the operator fences (`--confirm old_coordinator_stopped`, with key rotation recommended) and that dispatches no effect until `factory coordinator resume`. Equal epochs conflict, one standby at most, and nodes follow only configured candidates. Peer claims are diagnostics, except the standby's at startup. Automatic failover is out of Phase 2 | ADR-0018 "Authority", "Planned handoff", "Recovery promotion"; `CoordinatorAuthority`, `AuthorityState`, `FenceCheck` (workflow contract); `AuthorityChange`, `SYNC_ROUTES.handoff`, `epoch_conflict`, `ahead` (sync contract); plan milestones 2a (5) and (7) |
| H2 No common-prefix checkpoint or transaction boundary | Design and scope. The log is made of commits (one per store transaction), chained per writer, ingested whole. Each epoch names the commit it adopted. A replica with an unadopted tail gets `orphaned`, quarantines it and rebuilds; a same-length divergence is a `fork`. Replication stays asynchronous: a handoff is lossless, and a recovery may lose the unreplicated tail, says so, and holds effects | ADR-0013 "Commits", "Resuming"; ADR-0018 "History"; `LogCommit`, `CommitRef`, `LogPage`, `ReplicaLog.quarantine` |
| H3 External lookup isn't exactly-once | Design and scope. Each effector declares `idempotent`, `lookup` or `at_least_once`. A `lookup` redelivery waits `EffectAmbiguityMs` (2 min) after its `effect.started`, then looks. An unsettled outcome fails `outcome_unknown` for a person. An effector that requires approval must be `idempotent` (the merge is). Notifications stay at least once. The late-commit test is in P2-02's acceptance | ADR-0018 "Effects"; `EffectGuarantee`, `Effector.guarantee`, `EffectAmbiguityMs`, `OutcomeUnknown` (workflow contract); P2-02 brief |
| H4 Receipts and queue settlements aren't replicated | Design. Commits carry `CommandReceipt`s (key, digest, actor, worker, event ids) and every queue change, including settlements with no event. Core reads the receipt before the fence, so an identical retry gets its first answer after the lease ended or a promotion. `lease.conflict_detected` has an idempotent key | ADR-0018 "Receipts and queues"; `CommandReceipt`, `QueueChange` (sync contract); `ReportAccepted`, `WorkerService` (workflow contract) |
| H5 Lease and credentials out of step; lease ids reused | Design. Lease ids name the fence (`LeaseId`: generation and lease epoch). Git sessions and model tokens are capped, not lease-timed, and revoked on release, reclaim, cancel, expiry (within a heartbeat, and at startup) and retirement. Grants unwind on partial failure, and a lost assignment is recovered by `claimId`. Push records are snapshotted before close. The authority change is one transaction | ADR-0018 "Leases and their access"; ADR-0014 "Claiming", "Heartbeats"; `LeaseId`, `WorkClaim.claimId`, `AttemptAccess` |
| H6 Standby blob readiness missing | Design. The standby fetches every blob `BlobReferences` names as it ingests, and reports `StandbyReadiness`. A handoff waits for readiness. A recovery needs `--allow-missing-blobs`, and then holds the runs whose blobs are missing. The coordinator retains referenced blobs until tombstoned | ADR-0018 "Standby readiness"; `BlobReferences` (workflow contract); `StandbyReadiness`, `ReplicatorOptions.blobRefs` (sync contract) |
| H7 Worker reports pick their base ref and commit | Design. The coordinator builds the `GitChange` from the request it kept and the session's last accepted push, and refuses any reported field that differs. Every named blob needs an `UploadReceipt` under the lease's full fence, written even when the bytes already existed. Lease uploads moved to P2-02's worker routes | ADR-0014 "What a worker may tell the coordinator"; `AttemptReport`, `UploadReceipt`, `WORKER_ROUTES.blob` |
| H8 WhoIs proves a device, not a person | Design. In team mode, loopback proves nothing: owner actions need the owner's 0600 socket or a `factory login` session. The tailnet browser and sync listeners are Unix sockets only factory-net reaches, and loopback ignores `Factory-Net-Remote-Addr`. A person's machine may be a worker only with egress-enforcing providers; otherwise it must be tagged. Node ids are bound to stable keys. Pools and tags come from grants, not from `WorkerHello` | ADR-0015 "Where identities come from"; ADR-0013 "Transport and identity"; ADR-0014 "Joining"; `AuthChannel`, `NodeGrant.tags`, `PeerIdentity.key`, `WorkerWelcome.tags` |
| H9 Unbound identity inherits a role; rebinding changes SoD | Design. Directory ids always contain `.` or `_`, so they are never GitHub logins. Identity principals never hold roles. GitHub bindings carry the numeric id. `aliases` and `samePerson` compare every binding ever made, so a rebinding only adds exclusions. `defaultRole` is `viewer` only, so Slack and Linear requesters are directory users. The decider reads the directory in the command's transaction, its own checks included (P2-24) | ADR-0015 "Principal ids", "Separation of duties"; `UserId`, `GithubIdentity.id` (user schema); `DirectoryView.aliases`, `samePerson` |
| H10 Viewer replicas receive hidden data | Scope. Full replicas only to trusted nodes: the standby, tagged replicas, and owners who may `read_restricted`, which now also covers directory identities. Everyone else uses the HTTP API. A replica's server serves its owner on loopback. The public directory has its own type | ADR-0013 "Who may replicate"; ADR-0015 "Restricted data"; `PublicDirectory`, `PublicUser` (user schema); `DirectoryResponse` (`full` and `public`) in `api.ts`; plan milestone 2a (4) |
| H11 The relay sees plaintext and can't attest order | Scope and design. The relay is trusted with confidentiality; the end-to-end claim and HPKE are removed. Its metadata is never trusted: freshness comes from provider-signed times or the event's maximum age, and dedupe is per source. Pulls and acks are signed over the method, path, query, body digest, timestamp and nonce, with a nonce cache. Acks advance only after durable, contiguous processing. Only Sentry and PagerDuty use the relay | ADR-0017 (rewritten); plan P2-05 brief, milestone 2b (3), exit criteria |
| H12 Push intake isn't bound to its source | Design. `InboundDelivery.sourceId` is required. `verify` takes that source's secrets and returns a `VerifiedDelivery` with an `eventKey` from signed material. Observations carry their source, and the matcher considers no other. Dedupe keys are `<source>:<event key>`. Freshness is per provider, unsigned headers never decide anything, and only the Socket Mode client builds `connection` deliveries. Acks come after recording | ADR-0016 "The pipeline", "Providers"; `VerifiedDelivery`, `SourceSecrets`, `IntakeObservation.source` (intake contract); `packages/intake/test/contract.test.ts` |
| M1 Clock checks need recovery rules | Design. A commit ahead of the replica's clock waits until `retryAt`, keeping the cursor. A coordinator refuses local appends while its HLC is more than the skew ahead of its wall clock (`clock-ahead`). The worker's first deadline comes from the claim's send time, and late or out-of-order replies never extend it. The tests are listed | ADR-0013 "Clocks"; ADR-0014 "Heartbeats"; `IngestResult.retryAt` |
| M2 No progress rule for an oversized event | Design. New commits are capped at `commitBytes` when written. A page always carries its first commit, up to `legacyCommitBytes`, and the migration refuses a larger legacy event by name. There is no filtered backfill any more. `head` is read with the page, and `more` defines tailing, empty pages included | ADR-0013 "Commits", "Resuming"; `SYNC_LIMITS`, `LogPage.head` |
| M3 The worker relay's route rejects Phase 1 git URLs | Design. Exact `DATA_PLANE` mapping: `/model/<provider>/…` and `/git/<session>/<secret>/<service>`, to a fixed coordinator data-plane listener. The session API is unreachable. The remote URL rewrite changes the origin and adds `/git` | ADR-0014 "The coordinator relay and the data plane"; `DATA_PLANE` (sync contract) with its test |
| M4 Wave 1 lanes share files and lack interfaces | Board. P2-01 is split into P2-01a (core recovery checkpoint) and P2-01b (replication and transport). P2-01b and P2-02 branch from P2-01a's merge. Every file and test has one owner: `net/src/{client,transport}.ts` go to P2-01b; worker routes, lease blobs and `packages/effectors` to P2-02; the decider's directory checks to P2-24. Every cross-task signature is in a contract on this branch, or in ADR-0013's typed block for P2-01a | Plan "Roster", "File ownership in Wave 1", "Ready to brief" |
| M5 Budget admission lacks deltas and reservations | Design. `SpendDelta` (id, groups, increment, time) replaces cumulative records. `BudgetReservation` holds `max(usd − spent, 0)`. `admit` returns the reservation to record, and P2-40 decides it inside the transaction that starts the run. The midnight and concurrent cases are in P2-08's acceptance | `SpendDelta`, `BudgetReservation`, `BudgetAdmission` (workflow contract); plan P2-08 brief |
| L1 The contract tests' fixtures are weak | Fixed. Complete `satisfies` fixtures, with no casts. Every wire `Result` has a JSON value. Tests cover JSON success and refusal bodies, the full fence (stream too), a lost report reply, a retry after release, a claim retry, lease ids across generations, rebinding, two concurrent admissions, and the late-commit lookup | `packages/workflow/test/contract-phase2.test.ts`, `packages/sync/test/contract.test.ts`, `packages/intake/test/contract.test.ts` |
| L2 Solo `role:` resolution changes behaviour | Scope. Solo mode leaves `role:` unresolved, as in Phase 1. P2-03 adds a legacy-policy fixture | ADR-0015 "`role:x` in approval policies"; `resolverInputs.roles` and `DirectoryView.expand` comments |

**Update (P2-00c).** The re-check [P2-R0b](p2-r0b-recheck.md) found 15 of these findings only partly closed, and 11 new high problems. The lead then deferred promotion, the handoff and recovery to Phase 3. The re-check's "Fix status" answers both: the rows above that rest on promotion (H1, H2, H6, and the handoff parts of H4 and H5) are superseded by it.
