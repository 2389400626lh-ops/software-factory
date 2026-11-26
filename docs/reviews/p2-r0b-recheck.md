# P2-R0b: re-check of the revised Phase 2 design (GPT-6.2 Astra, 2026-11-25)

Reviewed `phase-2/p2-00b` at `a28bd0d`.

**Results for the original 19 findings:**
- **Closed:** M3, M5, L1, L2.
- **Partly closed:** the other 15.

**New high problems: 11.**

## The lead's scope decision (pending the owner's objection)
**`coordinator promote` and standby promotion are deferred to Phase 3.** That covers:
- the planned handoff;
- operator-fenced recovery;
- equal-epoch conflict handling;
- standby blob readiness for promotion.

**Why:** Phase 2's exit criteria need only two things: a coordinator **restart**, and a laptop going **offline** mid-run, both recovering without lost or duplicated effects. Neither needs a second writer.

**What Phase 2 has:**
- **one coordinator node,** the only writer, forever, for a team;
- **workers;**
- **trusted read-only replicas.** They can browse offline but never promote.

**What this removes:** new problems 1, 2, 3 and 4 below, and the promotion parts of H1, H2 and H6. One part stays:
- **What:** a single writer's own chain integrity, and the commit and receipt model.
- **Why it stays:** replication still needs it, and so does a restart.

## The new high problems (short form)
1. **Handoff strands both coordinators.** Retirement creates the last commit the standby needs, then closes the only route for reading it. **Deferred with promotion.**
2. **The recovery fence covers fewer processes than the capabilities do.** The git sidecar keeps serving old grants after the coordinator stops, and an old standby isn't fenced. **The promotion part is deferred.**
   - **Still applies:** after a plain coordinator restart, each grant must expire or be revoked on a schedule that factory-net and the broker can enforce. Don't rely on a sweep in a process that has stopped.
3. **The per-writer hash doesn't establish the whole prefix.** It also leaves a writer-ID length and namespace collision.
   - **Promotion part:** deferred.
   - **Still applies:** with a single writer, keep the chain check, and use writer IDs that can't collide or overflow the event-ID validator (`packages/contracts/src/envelope.ts:54`).
4. **Migration can activate half of a legacy decision.** Migration writes one commit per Phase 1 event, then all pending queues in a final commit.
   - **Promotion part:** deferred.
   - **Still applies:**
     - migrating the Phase 1 store into commits must be atomic or resumable, with a completion checkpoint;
     - it must **carry over Phase 1's stored receipts**, or explicitly refuse replay of keys from before the migration;
     - a replica must not serve a partially migrated baseline as complete.
5. **The effect rules allow duplicates inside the advertised guarantee.** This applies on restart too.
   - `openPull` searches only open PRs, so a lost reply plus a closed PR leads to a second PR. **Classify PR creation as `lookup`.**
   - The allowed 5-minute clock skew is longer than the 2-minute ambiguity wait, so time the wait on the **replacement's own clock**.
   - Persist each **delivery attempt**.
   - Phase 1 reuses the start-command key for a redelivery, and `effect.started` is emitted only from `requested`.
   - **Add a durable reconciliation action** keyed to the same logical effect. Today an ordinary non-retryable failure of the current effect ends the run.
   - **Affects:** P2-01a must expose the attempt state, and P2-02 must implement it.
6. **Claim replay can return another worker's credentials, or extend a stale assignment.**
   - Key the cached replies by **authenticated worker + claimId**.
   - Check the **live fence before** returning credentials.
   - Return the **remaining** TTL, or keep the original send deadline.
   - Define restart behaviour when only the token IDs survive.
   - **Affects:** P2-02.
7. **The remote git-report rule rejects a supported resume path.** Phase 1 accepts an unchanged, previously pushed head; that produces no push record in the new session.
   - Persist the previously accepted head and its provenance.
   - Expose a narrow, fenced push-evidence read for the worker, or move finalisation to the coordinator.
   - Freeze or drain the git session before the final evidence snapshot.
   - **Affects:** P2-02, and the factory-net session API (P2-06).
8. **Historical aliases grant present-day authority over someone else's run.** When a Slack identity moves from Priya to Dev, their alias sets intersect forever, so Dev gets `runs.act_own` on Priya's runs.
   - Keep historical overlap **for exclusions only**.
   - Grant positive ownership from the **immutable person recorded on the run**, and validate the authenticated binding inside the action transaction.
   - Require stable provider subjects (the GitHub numeric ID, the Slack user ID) for privileged bindings.
   - Require an established requester when cross-channel independence must be proved.
   - **Affects:** P2-03's authorisation semantics, and the directory contract (`packages/workflow/src/contract.ts`, around line 937).
9. **A trusted replica can disclose its copy through local HTTP.** It serves its owner over loopback, with no proof of who the caller is.
   - Require an owner-only socket or an authenticated replica-owner session.
   - Define and test event-level filtering for viewers on the coordinator, including `user.identity_bound` on an SSE connection that's already open.
   - **Affects:** P2-21 (later) and the ADR-0013 and ADR-0015 permission table.
10. **Relay eviction can permanently stop acknowledgement.** If the next unacknowledged entry is evicted, no contiguous ACK is possible, and a cumulative `dropped` count doesn't say which range is gone.
    - Return an explicit **retention floor or missing range**.
    - Record the loss durably, and define where processing resumes.
    - **Affects:** P2-05's cursor and ACK protocol.
11. **The route-selected source isn't necessarily the authenticated installation.** Two Sentry sources sharing a signing secret both verify the same body, and get two dedupe keys.
    - Require **distinct verification credentials per source**, or a signed installation or project discriminator that selects exactly one source.
    - **Persist the verified admission and the submission intent together**, so a crash after `recordIntake` can't lose the work once the delivery is outside its freshness window.
    - **Affects:** P2-04's matcher and durable admission, and the intake contract.

## What P2-01b and P2-02 need from the merged core before they're briefed
- A stable receipt for the original authenticated report: a digest of the worker's request, not the enriched core command.
- A durable delivery-attempt state for effects.
- The claim-retry and resumed-push rules above.
- Cross-writer tests aren't needed once promotion is deferred. Single-writer chain and restart tests are.

## Fix status (P2-00c, 2026-11-25)

Answered on `phase-2/p2-00c` by the design agent (Claude Opus 5.5), with the lead's scope decision applied: Phase 2 has one coordinator per team, the only writer, plus workers and trusted read-only replicas. "Design" means the ADR and the contract now say how it works. "Scope" means Phase 2 promises less, and the plan says so. "Built" means a Wave 1 task merged it into `phase-2/wave-1`, and the contract now matches it. Nothing else is implemented beyond the contracts and their tests.

### The new problems

| Problem | Answer | Where |
| --- | --- | --- |
| 1 Handoff strands both coordinators | Scope. The handoff is deferred to Phase 3, with the problem recorded for it | ADR-0018 appendix; plan milestones (old 2a check 5 removed) |
| 2 The recovery fence covers fewer processes than the capabilities | Scope for the fence (Phase 3). Design for what stays: every grant lapses at the lease's expiry on the clock of the process that enforces it, renewed with the lease and within the hard cap. A remote worker's data-plane grant in factory-net (P2-06, built), the git session (`GitProxy.extend`, new task P2-06b), the broker lease deadline (P2-07, built), and the model-proxy token checked against the live lease table. The startup sweep runs before the data plane opens; nothing depends on a sweep in a stopped process | ADR-0018 "Leases and their access", "Restart"; ADR-0014 "Heartbeats", "When the coordinator restarts"; `GitProxy.extend`; plan P2-06b |
| 3 The per-writer hash doesn't establish the prefix; writer ids collide or overflow | Scope for the cross-writer prefix (Phase 3). Design for one writer: the writer id is the store's own node id (`workflow` for every Phase 1 store), never derived, so it always fits `envelope.ts:54` and no other writer exists to collide with. The chain is checked on every commit, and with one writer it covers the whole log. A replica binds the writer and key on `start` and refuses any other (`fork`, `not-followed`) | ADR-0018 "The writer"; ADR-0013 "Commits"; `CoordinatorAuthority.writer`; sync contract test "uses the store's node id as the writer id" |
| 4 Migration can activate half of a legacy decision | Design. The migration is one store transaction with the log's `start` commit: legacy events, then every Phase 1 receipt carried over (`CommandReceipt.legacy`), then pending rows split under `commitBytes`, then `start` with a `Baseline`. A crash leaves the untouched Phase 1 store. A replica serves nothing until it holds `start` (503 `replica_syncing`, `baseline: "copying"`) and checks the counts (`baseline-mismatch`) | ADR-0018 "Upgrading a Phase 1 store"; ADR-0013 "A replica's baseline"; `Baseline`, `AuthorityChange`, `ReplicaLog.baseline`; `NodeView.baseline`, `replica_syncing` |
| 5 Effect rules allow duplicates | Design. `open_pull_request` is `lookup`, and its lookup finds closed pull requests. Core persists every delivery attempt before it runs (`EffectAttempt`, `QueueChange` `attempt`). The start command is keyed per attempt and `effect.started` is recorded from `requested` or `started`. The ambiguity wait runs on the delivering process's monotonic clock, from its start or its own previous attempt (`redeliverAfterMs`, held by core). `outcome_unknown` blocks the run with the effect named, and `retry` with `effect` re-requests it under the same idempotency key. The schema addition lands with P2-02's brief | ADR-0018 "Effects"; `EffectAttempt`, `EffectAmbiguityMs`, `OutcomeUnknown`, `Effector.guarantee`; `RunActionRequest` `retry.effect`; plan "Contract changes" (last P2-02 row) |
| 6 Claim replay returns another worker's credentials, or extends a stale lease | Design. Replies are kept in memory by authenticated worker and `claimId`; the live fence is checked before any credential is returned; replies carry `remainingMs`; the worker's first deadline runs from the first send of its claim id. After a restart only ids survive, so a retried claim releases the lease and answers `stale_fence` (`released`) | ADR-0014 "Claiming", "Heartbeats"; `WorkClaim.claimId`, `LeaseGrant.remainingMs`; workflow contract test |
| 7 The remote git-report rule rejects a resumed head | Design. The coordinator persists the run's `AcceptedHead` per push ref, with its lease, session and push record. A report whose session pushed nothing is checked against it. The worker reads its own lease's push records through `WorkerService.pushes` (`WORKER_ROUTES.pushes`, `PushEvidence`); the coordinator reads them over factory-net's management socket. The session is frozen (`GitProxy.freeze`, P2-06b) before the snapshot a report is checked against | ADR-0014 "What a worker may tell the coordinator"; `AcceptedHead`, `PushEvidence`, `AttemptReport`; plan P2-06b |
| 8 Historical aliases grant present-day authority | Design, and built by P2-03. `samePerson` is for exclusions only. `runs.act_own` is an exact comparison with the run's recorded requester. The edge's proof (`DirectoryAuthentication`) is re-checked in the action's transaction (`authenticatedPrincipal`, `canActAs`, `ApprovalDecisionInput.authenticatedBy`, `via.authenticatedBy`, `AuthenticatedDirectoryCommand`). Privileged users need stable provider subjects (`unstable_identity`; new `TailnetIdentity.id`). Cross-channel decisions need a requester bound at intake, else they come from the requester's own channel | ADR-0015 "Principal ids", "Separation of duties"; `DirectoryView`; `api.ts`; `user.schema.json` |
| 9 A replica discloses its copy through local HTTP | Design. A replica serves only its owner's socket and `factory login` sessions, never plain loopback. The coordinator filters events per viewer as it sends them, on every event route and on SSE, with the viewer's roles as of each event: identity events omitted, user identities removed (`EventDisclosure`, `EventDisclosureRule`) | ADR-0015 "Restricted data", "Event disclosure"; ADR-0013 "Who may replicate"; `api.ts`; plan P2-21 |
| 10 Relay eviction can stop acknowledgement | Built by P2-05; ADR matches it. Pages carry `missing` ranges (inclusive) and `next`; the coordinator records each loss through `recordIntake` (`relay_lost`, idempotent id) before moving past it; acks may then pass it; an unexplained gap stops acknowledgement | ADR-0017 "Handing over"; intake contract comment |
| 11 The route-selected source isn't the authenticated installation | Built by P2-04; contract comments match it. Two sources of one provider whose secrets match are refused at startup. The admission and its exact work request are persisted before `recordIntake`, finished at startup, and a signed redelivery of a saved admission finishes it whatever its age; freshness applies only to new decisions (`stale`) | ADR-0016 "The pipeline", "Freshness applies only to new decisions", "Secrets"; `packages/intake/src/contract.ts` |

### The partly closed originals (P2-R0)

| Finding | What stays open after P2-00b | Answer now | Where |
| --- | --- | --- | --- |
| H1 Promotion doesn't fence the old writer | The fence | Scope: no promotion in Phase 2, so there is no second writer to fence. The authority gates stay, for one writer: a replica refuses commands, timers, grants and dispatch | ADR-0018 "The writer", appendix |
| H2 No common committed history | The prefix across writers | Scope for promotion. One writer, one chain over the whole log, checked on every commit | ADR-0018 "The writer"; ADR-0013 "Commits" |
| H3 External lookup isn't exactly once | Problem 5 | As problem 5 | ADR-0018 "Effects" |
| H4 Receipts and settlements | Phase 1 receipts; the receipt of the authenticated report | Phase 1 receipts are carried over by the migration. A worker report's receipt holds the digest of the worker's request (`CommandReceipt.request`), and a retry is compared with it, not with the enriched command | ADR-0018 "Receipts and queues"; `CommandReceipt` |
| H5 Lease and credentials out of step | Problems 2, 6 and 7 | As problems 2, 6 and 7 | ADR-0014; ADR-0018 "Leases and their access" |
| H6 Standby blob readiness | All of it | Scope: no standby. Replicas fetch on view and `pin` runs; the coordinator retains referenced blobs | ADR-0018 appendix; ADR-0013 "How blobs travel" |
| H7 Worker reports pick their base | The resumed head; pushes racing the evidence | As problem 7 | ADR-0014 |
| H8 WhoIs proves a device, not a person | Replica loopback | As problem 9 | ADR-0015 "Where identities come from" |
| H9 Unbound identity inherits a role; rebinding | Positive authority from history; GitHub numeric ids | As problem 8. Privileged bindings need the GitHub numeric id (and the new tailnet id); the review bridge keeps it (P2-03, built) | ADR-0015 "Principal ids" |
| H10 Viewers receive hidden data | Event-level filtering, SSE | As problem 9 | ADR-0015 "Event disclosure" |
| H11 The relay sees plaintext, can't attest order | Losses | As problem 10 | ADR-0017 |
| H12 Push intake isn't bound to its source | Shared secrets; durable admission | As problem 11 | ADR-0016 |
| M1 Clock checks need recovery rules | The ambiguity wait shorter than the allowed skew; a retried claim's deadline | The wait runs on the delivering process's own clock; the worker's deadline runs from the first send of its claim id, capped by `remainingMs` | ADR-0018 "Effects"; ADR-0014 "Heartbeats" |
| M2 No progress rule for an oversized event | Legacy events over 64 MiB; the size of the queue commit | No size refuses the migration: an oversized legacy commit travels as a `CommitStub` and is fetched alone (`SYNC_ROUTES.commit`). Receipts and pending rows are split under `commitBytes`. `legacyCommitBytes` is gone | ADR-0013 "Commits"; ADR-0018 "Upgrading a Phase 1 store"; `CommitStub`, `SYNC_LIMITS` |
| M4 Lanes share files and lack interfaces | The git proxy now needs `extend` and `freeze` | A new task, P2-06b, owns `go/factory-net/internal/gitproxy` and the TS client. P2-01b and P2-02 are re-briefed. Every contract change for a running builder is in the plan's table | Plan "Roster", "File ownership", "Contract changes for running builders", "Brief notes" |

### What P2-01b and P2-02 need, from the end of this review

| Need | Answer |
| --- | --- |
| A stable receipt for the original authenticated report | `CommandReceipt.request`, and `handleWorker(command, fence, { request })` in ADR-0013's typed block (P2-01a) |
| A durable delivery-attempt state for effects | `EffectAttempt`, `QueueChange` `attempt`, `dispatch` passing it (P2-01a) |
| The claim-retry and resumed-push rules | ADR-0014; P2-02's re-brief in the plan |
| Single-writer chain and restart tests, not cross-writer ones | P2-01a's tests 1–9 and P2-01b's tests 3–7 in the plan |

**Ready to brief:** P2-01b and P2-02, as soon as P2-01a merges, with the plan's re-briefs. The lead first adds `outcome_unknown` to the schemas and the web app (the last P2-02 row of the contract changes). P2-06b is ready now.
