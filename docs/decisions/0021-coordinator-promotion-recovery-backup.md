# ADR-0021: Coordinator promotion, recovery and backup

- **Status:** accepted (revised after [P3-R2a cross-vendor review](../reviews/p3-r2a-design.md))
- **Date:** 2026-11-29
- **Task:** P3-20 · **Author:** Codex, GPT-6.2 Astra (revisions integrated by lead after Claude Fable 5.2 review)
- **Plan sections:** [Architecture §2.5, §5.2 and §5.9](../architecture-plan.md), [Phase 3 Wave 2](../phase-3/plan.md)

## Question

How can an operator move the team's sole writer to a standby, or recover from the last surviving checkpoint, while preserving a verifiable history and control over effects already sent?

## Options considered

| Option | For | Against |
| --- | --- | --- |
| Planned transfer at a sealed tip, with a separate operator-fenced recovery | Lossless planned transfer. Recovery works with the source offline. Both use the same log verifier | Recovery can lose the unreplicated suffix and requires control of the old installations |
| Resume a copied database under its former authority | Simple startup | Reuses sequence numbers and can dispatch effects whose settlements were lost |
| Elect the most advanced reachable replica | Fast failover | A partition supplies neither exclusive authority nor proof that external credentials have expired |

## Evidence

Source inspection at `1c8fc6c`. The following searches reproduce the design inputs.

| Command | Result |
| --- | --- |
| `rg -n -e 'genesis\(' -e 'last\(.*writer' -e 'log.find' packages/core/src/{log,engine}.ts packages/store/src/journal.ts` | The journal indexes both global position and writer sequence. Append, duplicate verification, ingest and cursor lookup currently assume one writer. |
| `rg -n -e baseline -e promoted -e standing packages/core/src/{authority,engine,log}.ts` | The replica records legacy counts and completion. Core's team admission rejects a generation above one today. |
| `rg -n -e maxExpiresAt -e MaxExpiresAt -e leaseCap -e renewLease -e WithDeadline packages/{net,broker,model-proxy}/src go/factory-net/internal/gitproxy` | Git sessions, relay grants, broker leases and model lease tokens already have bounded lifetimes. The data plane has a separate management interface. |
| `rg -n -e AuthorityChange -e WorkerRefusal -e BlobReferences -e NodeView -e CommitRef packages/{sync,workflow}/src/contract.ts packages/contracts/src/api.ts` | The initial start includes a baseline, commit cursors include the chain, and run events supply blob references. |

The failure cases and legacy migration ordering come from [ADR-0018, including its appendix](0018-coordinator-authority.md), the [P2-R0b re-check](../reviews/p2-r0b-recheck.md) and [ADR-0013](0013-peer-sync.md). No promotion spike accompanies this design.

## Decision

**GO WITH CONDITIONS.** Permit one configured standby per team. Planned transfer requires proof of retirement at the adopted tip. Disaster recovery requires an independently enforced operator fence. A timeout alone grants no authority.

### Contracts

These are the proposed public declarations and member deltas. Existing fields and union arms carry forward unless widened below. Persisted Phase 2 commits retain their exact bytes. Keep core's structural copies, runtime schemas and store admission in lockstep when implementing.

`packages/workflow/src/contract.ts` owns the authority types. A key below names the installation binding from ADR-0018. Provision its association with the authenticated transport peer separately. A self-reported key or node name cannot establish that association.

```ts
export type AuthorityTip = { writer: NodeId; seq: number; chain: Sha256 };
export type Successor = { node: NodeId; key: string };
export type FenceCheck = "old_coordinator_stopped" | "forge_key_rotated" | "model_keys_rotated";
export type OperatorFence = { operator: Principal; confirmed: FenceCheck[]; at: string; burnedEpochs?: number[] };
type AuthorityBase = { epoch: number; coordinator: NodeId; writer: NodeId; key: string };
export type CoordinatorAuthority = AuthorityBase & (
  | { how: "initial" }
  | { how: "handoff"; adopted: AuthorityTip }
  | { how: "recovery"; adopted: AuthorityTip; fencedBy: OperatorFence }
);
export type AuthorityState =
  | { state: "coordinator"; authority: CoordinatorAuthority }
  | { state: "handing_off" | "retired"; authority: CoordinatorAuthority; successor: Successor }
  | { state: "replica"; following?: CoordinatorAuthority }
  | { state: "recovering"; authority: CoordinatorAuthority };
export type CapabilityAuthority = { epoch: number; coordinatorKey: string };
// WorkerHello gains epochSeen?: number and coordinatorKeySeen?: string.
// WorkerWelcome gains coordinatorKey?: string and opening?: AuthorityTip.
// WorkerRefusal.code gains "stale_epoch" | "epoch_conflict".
// WorkerRefusal.reason gains "superseded" | "retired".
```

`packages/sync/src/contract.ts` uses the workflow types above. A transition carries the adoption evidence in the new writer's first commit. Only the original start carries baseline counts.

```ts
export type AuthorityChange =
  | { kind: "start"; authority: CoordinatorAuthority; baseline: Baseline }
  | { kind: "retire"; epoch: number; successor: Successor; inFlight: string[] }
  | { kind: "promote"; authority: Extract<CoordinatorAuthority, { how: "handoff" | "recovery" }> }
  | { kind: "resume"; by: Principal };
export type StandbyReadiness = {
  caughtUp: boolean; missingBlobs: number; missing?: Sha256[]; ready: boolean;
};
export type HandoffRequest = { operation: string; epoch: number; successor: Successor; checkpoint: CommitRef };
export type HandoffResult = { epoch: number; final: CommitRef; inFlight: string[] };
export type Candidate = Successor & { address: PeerAddress };
export type NodeRole = "worker" | "replica" | "standby" | "filtered_replica" | "mcp_client";
// SYNC_ROUTES.handoff = "/sync/v1/handoff" (POST)
// SYNC_LIMITS gains standbys: 1, handoffDrainMs: 60_000
// SyncHello gains epochSeen?: number, coordinatorKeySeen?: string, promotionVersion?: 1
// SyncWelcome gains successor?: Successor, promotionVersion?: 1
// SyncErrorCode gains "stale_epoch" | "epoch_conflict" | "orphaned" | "standby_not_ready"
// SyncError gains epoch?: number, adopted?: CommitRef, reason?: "retired" | "handing_off" | "recovering"
// ReplicaStatus gains readiness?: StandbyReadiness
// ReplicatorOptions gains candidates?: readonly Candidate[]
// SourceLog gains the following optional method (required on a transfer-capable source)
type Handoff = (peer: PeerIdentity, req: HandoffRequest) => Promise<Result<HandoffResult, SyncError>>;
// SourceLog.handoff?: Handoff
// ReplicaLog gains quarantine?(adopted: CommitRef): Promise<Result<{ exported: number; path: string }, SyncError>>
// ReplicaLog.follow retains its signature. Its result now includes the new SyncError codes.
```

`packages/contracts/src/api.ts` exposes these deltas. Keep contracts independent of sync/workflow by declaring the wire view structurally. Show run details only to callers entitled to the run and hashes only with restricted-read permission.

```ts
export type MissingBlobHold = { runId: RunId; missing: Sha256[] };
export type StandbyReadinessView = {
  caughtUp: boolean; missingBlobs: number; missing?: Sha256[]; ready: boolean;
};
// NodeView gains the optional members below
type PromotionView = {
  authority?: "active" | "handing_off" | "retired" | "recovering";
  successor?: { node: string };
  ready?: boolean;
  readiness?: StandbyReadinessView;
  missingBlobHolds?: MissingBlobHold[];
};
// NodeSummary.roles widens to ("worker" | "replica" | "standby")[].
// AccessRefusal gains "not_coordinator" (503).
// AccessError gains reason?: "retired" | "handing_off" | "recovering".
```

Advertise transfer support only after the store, listeners and all capability enforcers implement it. Refuse transfer to an incompatible peer. Upgrade old workers before assignment in epoch 2+, and require the authority pair on their handshake. Old read replicas can continue serving their verified prefix and need an upgrade to cross a transition. Advance the writable store schema before retirement or promotion so an older binary cannot reopen a transitioned store as writable.

### Planned handoff and crash boundaries

`factory replica --standby --coordinator <addr>` uses the configured candidate binding and restricted-read grant. `factory coordinator promote` runs on that standby via the owner's socket. Only the one appointed standby, authenticated for the current epoch, may invoke the handoff endpoint. Serialize lifecycle changes with all engine instances at the store transaction boundary. Keep a durable operation keyed by old epoch, successor pair and a standby-generated operation nonce. Permit one open operation. Keep a cancellation tombstone for delayed retries. Reject competing requests.

| Step | Durable action | Crash, timeout or retry |
| --- | --- | --- |
| 1. Prepare | Standby verifies the baseline and pins all live blob references through the authenticated source head. When ready it persists its intent, then POSTs its epoch, installed successor pair and checkpoint. | Before POST either process may restart normally. A stale checkpoint gets the new head and retries. A lost POST is replayed under the same operation key. |
| 2. Stop admission | Source compares epoch, successor and head in the transaction that enters `handing_off`. Reject new commands, timers, grant installs/renewals, reports and dispatch on every entry point, including local and solo entry. Keep sync reads available. | After restart read durable role before opening listeners or starting loops. Resume this same operation. Before retirement the source owner may run `factory coordinator handoff cancel <operation>` after quiescing outstanding work, restoring only coordinator admission with freshly issued grants. The standby still has no promotion proof. |
| 3. Drain and revoke | Allow only internal settlement of already recorded attempts for up to 60 s. Track unresolved effect keys, cancel outstanding I/O, explicitly revoke all old capabilities and obtain holder acknowledgments. Reconcile late replies under the admission lock. Freeze the resulting tip. Until the submitted checkpoint matches, POST returns `standby_not_ready` with a retry delay and hello exposes the current head. The standby pulls and re-POSTs the ready checkpoint at this frozen tip. | Retry revocations idempotently. A missing acknowledgment leaves the source draining. A failed standby or missing final blob permits pre-retire cancellation. A revoked capability stays revoked after cancellation. |
| 4. Seal | With exact frozen checkpoint acknowledged, append the metadata-only `retire` with successor and unresolved effect keys. Persist `retired`, immutable final ref and result in the same transaction. No later old-writer commit is legal. | Before commit retry step 3. After commit restart read-only. Never time out back to active. The first reply may be lost completely. |
| 5. Adopt | Standby reads through the exact retire commit, checks its chain, appointed pair and readiness at final. In one transaction compare replica role and head, append `promote` at new writer sequence 1, bind epoch/identity, invalidate prior leases and enter `coordinator`. Preserve receipts and queue state. Carry unresolved effects as durable holds for reconciliation. | Before commit it is still a standby and can fetch final again. After commit its identity-bound restart observes the same promotion and returns the existing result. No reply to the old source is required for safety. |

A retired installation serves authenticated read-only **POST /sync/v1/hello** with `successor` and final head, **GET /sync/v1/log**, **GET /sync/v1/commits/:writer/:seq** and **GET /sync/v1/blobs/:hash** until the operator stops it, including after restart and after adoption. Preserve restricted-read checks and referenced bytes. Hello requires no enrollment write. A repeated matching handoff can read its immutable result. All mutation paths refuse `not_coordinator` with reason `retired`. Stop the source only after verifying the successor's promotion ref. Temporary loss of either process requires only a restart and retry. Permanent loss before adoption requires the recovery procedure below. No protocol can retrieve an unreplicated commit from a destroyed disk.

### Capability fence and recovery

Every authority-sensitive grant, management call (including delayed installs, refresh and reclaim), and signing/verification context carries `CapabilityAuthority`. Authenticate management calls against the locally provisioned owner. Compare both fields with the admitted authority on every issue, use and renewal. A newer authenticated binding invalidates the previous generation atomically. Persist the highest accepted binding or restart empty and require trusted re-provisioning. Refuse equal epoch with different key. A fresh enforcer cannot trust an epoch selected by a client. Bound local and remote attempts alike to a finite lease deadline and immutable cap. Use the enforcing process's clock and cancel open streams at expiration. An expired or tombstoned grant cannot be renewed or resurrected by a delayed install.

| Holder | Enforcement and explicit planned revocation |
| --- | --- |
| factory-net git sidecar | Bind session and refreshable forge credential to lease and authority. Freeze pushes, drain/cancel active requests, revoke sessions and erase upstream credentials. Direct session URLs obey the same deadline. |
| factory-net data plane | Bind plane owner and each peer/route grant to authority. Revoke grants, cancel open relays, disable old management/reclaim, preserve tombstones through the hard cap. Retained read-sync listeners are independent. |
| Broker run tokens | Sign the authority pair, run, audience, scopes, lease and cap. Check live deadline and revocation on each exchange. End old runs/leases, invalidate signing and gateway client bindings. Bound cached upstream tokens too. |
| MCP gateway | Check authority, broker lease and token audience on each request, including existing sessions and streams. Drop cached clients/tokens, sandbox bindings and local Factory MCP sessions, abort forwarding and invalidate gateway credentials. |
| Model proxy | Bind hashed token records and reservations to authority and deadline. Check before forwarding, revoke local and worker tokens, stop outstanding streams and reject restoring old records. Account ambiguous spend before redispatch. |
| HTTPS data-origin grants (ADR-0022) | Bind device key + grant ID + authority; cancel open TLS streams on revoke/expiry and tombstone through `maxExpiresAt`. |
| Review leases & DB branches (ADR-0022) | Bind fetch-only sessions and DB branch bindings to authority + review-lease cap; withdraw viewers and drop branches on transition. |
| Control holds & directive channel (ADR-0022) | Abort active console holds and quiesce worker directives on transition; invalidate pending command cursors. |
| Off-host Factory MCP sessions & holds (ADR-0022) | Invalidate all remote Factory MCP sessions and local run holds on promotion (sessions are local-registry state). |
| Unconsumed join tokens | Expire/revoke unconsumed node join tokens bound to the retired epoch so they cannot enroll against the successor. |

### State outside the commit journal (P3-R2a H1)

| Local state | Disposition on handoff / recovery | Consequence |
| --- | --- | --- |
| `AcceptedHead` (`packages/workflow/src/dispatch-records.ts`) | **Rebuild** from adopted `git/change` artifacts & lease-close events on promotion | Resumed attempts with an unchanged pushed head report cleanly on the successor (mandatory Handoff gate row). |
| Per-lease upload receipts & path reservations | **Declared lost** (scoped to pre-promotion leases) | In-flight attempts are aborted at handoff (L4) and reclaimed on fresh leases with new reservations. |
| Intake cursors (`up-intake-cursor.ts`) & `push-admission` | **Rebuild / dedupe** from recorded delivery IDs in adopted log | Intake resumes cleanly with deterministic delivery-ID deduplication. |
| `people-outbox.json`, `slack-links.json`, `push-subscriptions.json`, `check-publications.json` | **Declared lost / at-least-once** (side files outside DB backup) | Notifications remain at-least-once; Slack links and push subscriptions are re-established if not copied out-of-band. |
| Broker `runs.json` & `replay.json` | **Invalidated on promotion** | New attempts mint fresh broker run tokens under the new epoch authority. |
| Factory MCP `sessions.ts` local hold registry | **Invalidated on promotion** | Remote/local external MCP sessions terminate on promotion; owner re-issues if needed. |

### P3-R2a binding revisions (H2, M1, M3, M8, L2–L4)

- **Tombstones across recovery/restore (H2):** `factory coordinator orphans` lists any `artifact.tombstoned` events found in quarantined tails and re-emits them monotonically before `resume`. Reads MUST refuse references whose retention age has lapsed even before a tombstone commits; the retention sweep is a permitted system append in `recovering` before opening sync reads. Backup bundles are restricted-custody and may outlive retention.
- **Operator inventory & lost epochs (M1):** The operator inventory is a JSON file (`{ version: 1, revision: number, maxCapabilityLifetimeMs: number, epochs: Array<{ epoch: number, key: string, writer: NodeId, adopted?: AuthorityTip, status: "active" | "retired" | "burned" }>, candidates: Candidate[], holders: string[] }`) updated with compare-and-set on `revision`. If epoch `N+1` was issued and its only store is destroyed, recovery may burn that epoch by listing it in `OperatorFence.burnedEpochs` and advancing directly past it.
- **Filtered stores (M3) & execution holds (M8):** `promote`, `restore`, and standby registration MUST unconditionally reject store kind `filtered/v1`, and filtered peers never count as standbys. Standby readiness and backup manifests cover live references **plus execution-held hashes**, and the `standby` role is authorized to fetch execution-held bytes (ADR-0023 M8).
- **Existing code reconciliation & runbooks (L2–L4):** Reconcile `leases.promote()` and `PromotedStore` (`packages/core/src/{leases,authority}.ts`) so team promotion increments lease generation via the new `promote` commit (and emits `coordinator.epoch_bumped` only as informational audit or removes dead usage); compare installation keys against bound `Stored.identity` (handling legacy `""` `start` keys). If an appointed standby is lost after seal, bootstrap a new standby from the retired source's read routes and run `--recover` adopting the `retire` commit; "selected tip" means the local verified whole-log head. Handoff explicitly aborts in-flight attempts, with a deadline-lapse fallback (waiting past `maxCapabilityLifetimeMs`) if a holder fails to acknowledge revocation. Also add to the **Handoff** acceptance gate: *"a resumed attempt with an unchanged pushed head reports successfully on the successor."*

`factory coordinator promote --recover --confirm old_coordinator_stopped[,forge_key_rotated,model_keys_rotated] [--allow-missing-blobs]` is an owner-local operation. Comma-delimited confirmations record facts the operator established. Refuse missing required facts. Execute in this order:

1. Isolate or power off the old writer and **every previous standby or restored copy capable of promotion**. Disable automatic restart, revoke old candidate/management access, and provision only the chosen replacement. Serialize the operation in the operator’s inventory, reserving epoch + 1 for exactly this target key. Verify the current epoch and uniquely appointed replacement against that inventory. A partition or failed ping cannot establish this fence. If an installation may still mint or renew, stop here.
2. Inventory surviving sidecars, vaults, gateway clients and proxy processes independently of the surviving log (the tail may be lost). Shut them down, or isolate their control paths and wait from verified isolation through the maximum remaining capability lifetime, including delayed requests, skew and upstream token expiry. Use an independently established deployment-wide upper bound, never the shorter expiry in a stale backup. Revoke or rotate any upstream credential still usable outside that bound, including broker OAuth grants/client credentials. Require the forge and/or model rotation confirmations whenever copies of those keys could remain usable. Revoke already issued installation/access tokens or wait through their lifetimes. Missing inventory, an unbounded credential or an unconfirmed fence blocks promotion. Keep old stores offline until restarted retired or rebuilt as replicas.
3. Verify the local start/baseline and selected whole-log tip. Apply the blob policy below. Atomically compare replica role and adopted tip, append `promote` for epoch + 1 with the actual local key, `how: "recovery"` and authenticated fence record, advance lease generation, and enter `recovering`. Repeated CLI invocation recognizes that commit. No old worker assignment survives.
4. In `recovering` permit sync reads and owner reconciliation only. Keep ordinary commands, timers, grants and dispatch closed across restarts. Review **every pending effect**, including ones with no attempt recorded at this checkpoint. List unresolved effect keys and prior attempt evidence, check external outcomes, record settlements or operator-authorized retries under their original idempotency keys. Apply ADR-0018 lookup waits and durable outcome-unknown holds. Treat at-least-once deliveries as potentially delivered. Planned handoff applies the same rule to its explicit in-flight list.
5. `factory coordinator resume` requires that review and the fence to be complete. Commit the operator's `resume` and active role atomically, retaining individual effect/blob holds. Retry returns the existing decision. A credential rotation or epoch announcement alone cannot stop writes from an independently running partition.

### History, discovery and divergent tails

Preserve epoch 1 bytes and their existing genesis `sha256("agentrail-commits/v1|" + writer)`. For each commit in **global journal position order**, compute `digest = sha256(canonical(commit without chain))` and `chain = sha256(prevChain + "|" + digest)` over UTF-8 with the existing `sha256:<hex>` encoding. At a transition, sequence 1's predecessor is exactly `adopted.chain`. Validate the full adopted ref against the immediately preceding journal position. All subsequent entries extend the global head. Validate repeats against the predecessor at their stored position. Only the active writer can append, with gapless per-writer sequence. This binds the transition and all preceding writers inductively to one ref, subject to SHA-256 collision resistance.

Mint every promoted writer as `e<epoch>-<first 12 lowercase hex of sha256(UTF-8 key)>`, excluding the digest prefix. Epoch is a positive decimal integer without leading zeros, capped at **999999** (1 + 6 + 1 + 12 = 20 characters). Refuse exhaustion before draining. Reserve the exact minted shape `^e[1-9][0-9]{0,5}-[0-9a-f]{12}$` at node creation, enrollment and join (so real hostnames such as GCP `e2-*` remain valid). Before enabling promotion, scan existing identities, event authors and legacy writers for reserved IDs and refuse activation on a namespace conflict. Never rewrite epoch 1. Equal truncated hashes do not authenticate a writer. Compare full keys, epoch, writer and opening commit. Never reuse a previously allocated writer identity for recovery.

Workers and replicas persist the highest authenticated epoch and binding for the team. Follow only configured, key-pinned candidates. A hello or redirect is discovery, never proof of continuity. Validate the chain from the common prefix through each transition (including skipped epochs), increment by one, require retire naming the exact successor for handoff, and a configured recovery authority and recorded operator fence for recovery. A new replica bootstraps from the original history and baseline even if the serving peer is several epochs newer. A worker persists the opening ref from its authenticated welcome. For a one-step handoff it checks the retired predecessor’s pinned hello (successor and final head) against the new candidate’s hello (authority and adopted ref) and worker welcome (key and opening ref). If the predecessor is offline, epochs were skipped, or the move is recovery, require the owner to provision the exact new epoch, key and opening ref independently after verifying the lineage on a restricted-read replica. Discard prior assignments before claiming. Workers need no full-log access.

| Observation | Replica | Worker |
| --- | --- | --- |
| Lower epoch (`stale_epoch`) | Keep durable high-water mark. Read a retired source only to fetch historical bytes. | Refuse downgrade and stale renew/report. |
| Same epoch, competing authority or opening commit (`epoch_conflict`) | Halt, surface both bindings. Require operator fencing and selection/rebuild. | Cancel assignments, deny both candidates, require operator resolution. |
| Verified recovery adopts an exact matching ancestor, local old tail extends it (`orphaned`) | Export unadopted commits and pin their evidence under a local quarantine ID. Atomically replace active materializations with replay through adopted, then ingest the transition. | Discard superseded lease and local claim replies, retain diagnostics. Never report old work as current. |
| Same ref with different chain within one authority, wrong adoption hash or invalid transition (`fork`) | Preserve local log, refuse ingest. Owner inspects and may export/rebuild from a verified candidate. | Stop work on contradictory evidence. Require operator rebind. |
| Behind adopted, or ahead with no authenticated transition | Fetch and verify the missing prefix in the first case. Preserve ADR-0013 `ahead` in the second. | Wait for verified authority. An ahead claim cannot retire a source. |

Quarantine includes receipts, queue changes and blob references as evidence. Rebuild projections, receipts, timers, outbox and lease state exclusively from the adopted history, behind a serving barrier. Publish the replacement only after export and replay succeed. Interrupted replay retries by quarantine ID. A divergence before adopted cannot be discarded as an orphan. `factory coordinator orphans` on each affected installation lists local quarantine ID, old authority, adopted ref, tail range/count and export path, including after restart. It never imports commands or dispatches orphan effects.

### Baseline and blob readiness

In the same transaction as promotion, require the original `start` and validated baseline (legacy events, receipts and queue rows), including a zero baseline on a fresh team. Neither recovery nor a flag bypasses this test. On standby ingest, durably index live `BlobReferences` by hash and affected run, including shared inputs. Apply tombstones at journal position. Eagerly fetch, hash-check and pin referenced bytes, retrying outstanding work after restart. Keep source bytes pinned through the readiness checkpoint and successor adoption. A tombstone releases a pin only after all checkpoint/backup pins release.

Report `caughtUp` for exact verified local ref equality with the sampled authenticated head, `missingBlobs` as the distinct unresolved live-hash count, `missing` as an optional bounded sample, and `ready = baselineComplete && caughtUp && missingBlobs === 0`. A stale sample cannot authorize handoff. Recheck at the frozen tip and at adoption. Offline recovery can adopt a verified local prefix without claiming it is caught up. By default any missing live blob refuses recovery and lists the affected runs. `--allow-missing-blobs` permits recording the new epoch with durable per-run holds, **never** executing work that needs missing bytes. Record the full hash-to-run set atomically with promotion, expose it in restricted health/CLI output, and block claim, timer and effect paths for each affected run even after resume. An unresolved global dependency holds every dependent run, or the whole queue if attribution is unknown. Clear a hold only after all its bytes verify and the clearance is durable.

### Backup and restore

`factory backup <dir>` publishes an owner-only bundle to a new destination. Take a consistent SQLite snapshot via `VACUUM INTO` or the online backup API, or a single-snapshot PostgreSQL logical dump. Under a retention/GC barrier pin the live blob set at that snapshot before allowing deletion. Read authority, baseline, ordered commits, head and live references **from the snapshot**. Include one verified copy per referenced hash. Capture only factory state, exclude installation secrets, vaults and bearer/signing material. Require a complete baseline and verified authority lineage. Never publish a partial bundle.

```ts
type BackupManifest = {
  version: 1; backend: "sqlite" | "postgres"; schemaVersion: number;
  authority: CoordinatorAuthority; tip: AuthorityTip; databaseSha256: Sha256;
  blobs: { hash: Sha256; sizeBytes: number }[];
};
```

Sort blobs by hash. Store canonical UTF-8 JSON and its SHA-256 separately. Write into private staging, reopen the snapshot, verify database digest, recompute the entire chain and compare the tip, derive and compare the exact manifest set, verify blob sizes and digests, then fsync and atomically publish. A standalone digest detects damage. Authenticate bundle provenance separately when transferring custody.

`factory backup restore <dir> --into <empty-target> --confirm <checks>` uses the same operator fence as recovery. Verify everything above in isolated staging, including backend/schema compatibility, before touching the destination. Restore only a trusted factory logical dump into an isolated fresh database. Refuse partial, tampered, foreign-team or incomplete bundles, including missing blobs. Do not import live sessions, lease credentials or the old installation identity. Verify the backed-up epoch is the latest issued epoch against the fenced inventory and any surviving peers. If a later epoch was issued, or allocation of epoch + 1 cannot be established as unused, stop and recover from the later lineage. Require a fresh target installation key.

Treat staged data as a read-only recovery input from its first open. Never call normal writable startup on the copied database. Use the backup tip as adopted and atomically install `recovering`, epoch + 1, new writer, lease generation and first `how: "recovery"` commit with the fence record. Persist missing-effect review state. Publish only this sealed store (atomic directory rename or transactional database selection). An interruption leaves either private staging or the same published recovering authority. A retry recognizes the original bundle digest and target operation. Repoint clients only after verification. Reconcile discarded suffixes on peers and review in-flight effects before `factory coordinator resume`, exactly as for standby recovery.

## Consequences

Planned handoff preserves every committed decision. Recovery preserves only the adopted prefix. An upstream action may have completed beyond it. Operators need an independent inventory of candidates, epochs and credential holders, plus custody of restricted backup and quarantine data. The backup alone cannot establish exclusivity.

**Implementation acceptance gates.** Run the following against both stores, with deterministic fault points, fake holders/upstreams and clocks. Run TypeScript suites on Node and Bun and sidecar suites in Go. Any failing row is a **NO-GO** for enabling promotion.

| Gate | Required observation |
| --- | --- |
| Handoff | Crash each side immediately before/after every durable step, drop each reply, race a command, renewal, late settlement and competing standby. Resume to one promotion or safely cancel before retire. After retire restart, read hello, pages, oversized commit and blob, reject every mutation and activate successor even with lost final reply. |
| Fence | Exercise direct and relayed paths for each of the five holders. Kill the coordinator alone, advance clocks across deadline and cap, leave a stream open, replay delayed installs and renewals across revoke/restart and a new epoch. Old standby, old credentials and management calls cannot mint, extend or forward. A missing required confirmation refuses recovery. |
| Prefix | Cross at least three writers, recompute every chain, replay a duplicate and fetch from an older writer's cursor. Alter/reorder an earlier epoch or use writer genesis at a transition and require refusal. Exercise reserved IDs, equal truncated keys, max epoch, stale/equal-epoch candidates, matching orphan suffix and mismatched adopted hash. Interrupt quarantine/rebuild and prove orphan queues never dispatch. |
| Readiness | Interrupt after each legacy event/receipt/queue batch before start. Both promotion modes refuse. Mismatch counts, corrupt/miss a shared blob, race GC and change the head between readiness and drain. Require final exact readiness for handoff. Prove allowed incomplete recovery holds all affected runs across restart and resume until verified repair. |
| Backup | Back up during writes and GC on both engines, restore offline at an earlier sequence in the latest epoch, verify new sequence 1 links to the manifest tip. Crash during capture, verification, recovery commit and publication. Corrupt manifest, DB, chain and blobs independently. Reject known newer epochs. Prove zero pre-resume dispatch, quarantine the replica's unadopted tail and reconcile an already-delivered effect before any retry. |

## Not verified

The transfer protocol, cross-writer verifier, holder changes, and backend-specific backup/restore paths are implementation work for P3-20. The acceptance gates above describe required results. There are no runtime measurements of handoff downtime, blob catch-up or restore throughput in this ADR.

## Open questions

None blocking the design. Deployment-specific credential expiry bounds and the operator's inventory must be established before enabling recovery for a team.
