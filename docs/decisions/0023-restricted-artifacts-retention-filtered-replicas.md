# ADR-0023: Restricted artifacts, retention and filtered replicas

- **Status:** accepted (revised after [P3-R2a cross-vendor review](../reviews/p3-r2a-design.md))
- **Date:** 2026-11-29
- **Task:** P3-23 · **Author:** Codex, GPT-6.2 Astra (revisions integrated by lead after Claude Fable 5.2 review)
- **Plan sections:** [§2.5 and §5.9](../architecture-plan.md), [Phase 3 Wave 2](../phase-3/plan.md)
- **Related:** ADR-0009 (event versions), ADR-0013 (peer sync), ADR-0015 (disclosure), ADR-0019 (policy ceilings), P3-20 / ADR-0021 (standby readiness)

## Question

How can an approver browse a run offline while a restricted transcript stays on trusted machines, and how can the team expire that transcript while preserving the decision that cites it?

## Options considered

| Option | For | Against |
| --- | --- | --- |
| Full replication with role checks in the replica UI | Reuses every replay path | An owner can read identities, command inputs and event bodies directly from SQLite. |
| Edit expired or private fields out of stored commits | One event format | Changes chain and receipt digests, breaks resume and approval evidence. |
| Immutable references, retention per reference, separate read projection | Auditable expiry and verifiable offline reads from one source of truth | Requires a reference index and a second, versioned wire format. |

## Evidence

Source inspection at `1c8fc6c`:

- `packages/context/src/{domain,model,records}.ts` validates and folds inline content for each revision. The revision digest covers normalized content, kind and ID. Search, relations and packs operate on that model.
- `schemas/v1beta1/events.schema.json` already defines `artifact.tombstoned@1 {hash,reason}`. The server keeps a set of tombstoned hashes. The event and blob routes on this branch are in `packages/server/src/app.ts`, with replay/live delivery in `sse.ts` and context in `context-routes.ts`.
- `packages/workflow/src/decide/artifacts.ts` already records restricted transcripts. `blob-refs.ts` also finds dependencies in resume, feedback, evidence, intake and configuration events. Manifest hashes can represent Git pointers.
- `packages/sync/src/{routes,replicator,blobs}.ts` serves whole commits, fetches blobs on demand, and supports a post-ingest cache drop with optional removal. A full commit contains receipts and queue changes even when it has zero events. Grepping a payload for hashes cannot establish either access or liveness.

## Decision

### 1. Publish handles, authenticate before resolving them

Use the existing canonical JSON encoder and prefixed `Sha256` (`sha256:` plus 64 lowercase hex digits). All new payload objects below are closed. Use the existing ID, timestamp, scope and kind validators. Sizes are nonnegative safe integers bounded by the sync blob limit. Media types are server-selected MIME types without parameters. The envelope supplies actor and occurredAt. Use declared identifiers for routing and opaque correlation IDs. Never copy titles, path globs, command arguments or user-supplied descriptions into envelope fields. Restricted record and artifact IDs are opaque server-assigned IDs.

```ts
type BlobRef = { sha256: Sha256; sizeBytes: number; mediaType: string }
type RoutingScope = ContextTeamScope | ContextRepositoryScope
type RestrictedRevision = {
  recordId: Id; kind: ContextRecordKind; revision: number; digest: Sha256
  scope: RoutingScope; sensitivity: "restricted"; blob: BlobRef
}
type RestrictedArtifact = {
  artifactId: Id; runId: RunId; stage: StageInstance; kind: ArtifactType
  slot: number | "transcript" | "control_transcript"
  sensitivity: "restricted"; blob: BlobRef; manifestBlob: BlobRef
}
```

| Event catalog addition | Exact payload and validation |
| --- | --- |
| `context.record_created@2` | `RestrictedRevision`, revision exactly 1. |
| `context.record_revised@2` | `RestrictedRevision & {previousDigest: Sha256}`, revision increments by one. Compare-and-set against the recorded head. |
| `context.record_retired@2` | `Pick<RestrictedRevision,"recordId"\|"kind"\|"revision"\|"digest"\|"sensitivity">`; reuse prior digest and content reference, increment revision. Refuse free-text retirement reasons for restricted records. |
| `artifact.recorded@2` | `RestrictedArtifact`. Blob addresses exact content bytes. For Git it addresses the canonical Git pointer that the manifest hash identifies. `manifestBlob` addresses the canonical existing ArtifactManifest, including name and provenance. Validate manifest hash, kind, producer, sensitivity and content against the references before appending. Git objects remain under forge access and lifecycle controls. |

Add `sensitivity?: "normal" | "restricted"` to `ContextRecordCreate`; default normal. Sensitivity is fixed at creation. Revisions inherit it. Normal records continue to use the exact v1 inline shape and digest. For restricted revisions persist canonical UTF-8 of the **whole normalized ContextRecordContent** (including title, body, paths, tags, relations and optional runId) as application/json. Coarsen paths scope to repository in the handle. Verify both the byte hash and the existing `revisionDigest(recordId,kind,content)` on authorized hydration. The two digests serve different purposes. Validate write rights and content before publication. Apply the same upload scanning policy as for normal artifacts. Verify durable puts and sizes before the event transaction, protect staged uploads from collection until commit or abort, and recheck actor, sensitivity, ownership and expected revision in that transaction. Errors and receipts must never echo the input. Restricted writes require existing write authority plus restricted access, or an explicitly scoped trusted producer such as the workflow recorder.

Project the handle synchronously, without reading a blob during replay. Private search indexes and private manifest details may be materialized only inside the trusted coordinator. Expiry purges derived copies, including text indexes and cached packs. Use slot (zero-based index in the pinned stage output declaration, or the reserved transcript slot) to recover execution linkage without the private manifest. Any state necessary for replay after expiry must be derivable from durable safe fields. Block an effect whose required bytes are gone. Digests in decisions, manifests, gates and approvals remain valid evidence of the original binding.

**Access rule.** Resolve the caller against the current directory. `read` is required for team reads. Restricted reads additionally require `read_restricted` (maintainer/admin), with the existing solo owner and trusted full-node transport grants from ADR-0013. A worker's lease-scoped endpoint has separate authorization. Apply the same classification at these boundaries:

| Boundary | Required behavior |
| --- | --- |
| Browser blob GET/HEAD and sync blob GET | Check access and reference state before cache lookup, fetch or conditional response; recheck before delivery. A guessed hash, pin or cache hit grants no rights. Inaccessible and unknown objects return the same 404. Unauthenticated callers fail authentication. |
| Context list, search, detail, revision/history, relations, counts, pack and as-of reads | Build results from visible references before matching, scoring, pagination and supersession. Hidden direct lookup returns 404. Resolve restricted content only for an authorized, same-project consumer; team scope confers no cross-project pack access. Until a pack consumer can prove its project and grant, exclude restricted entries. |
| Run detail, global events and `GET /api/v0/runs/:id/events`, including SSE catch-up and live events | Apply ADR-0015 directory disclosure and omit private record, artifact and tombstone events for ordinary readers. Project downstream approval/evidence/gate fields through the same visibility index; suppress an event if its safe shape cannot be represented. Never broadcast hydrated restricted bodies. Recheck rights for each emission and after long polls. |
| Sync/cache/pin/owner-local reads | Require a verified full-replica grant to read restricted bytes. Filtered grants see only explicitly published live normal blob references. Apply that check locally even when offline. Mark replica reads with the last ingested head. |

A hash has one disclosure classification across **all** reference paths, including evidence, approvals, derived content, manifests, Git pointers and context. Register classification before first publication. Reject writes that assign both classes to identical bytes; never downgrade a restricted hash. Derived text, diffs and output referencing restricted inputs inherit restricted status unless a separate reviewed public output is produced. Reject unsafe references from public context to private records, including forward references that would become private. When upgrading legacy stores, inventory all references before enabling filtered sync. Mixed legacy hashes are restricted everywhere. Unclassified blobs, nested references, and arbitrary free text have no public sync grant. Revocation cannot erase bytes already disclosed.

### 2. Expire individual references and reclaim unneeded bytes

Add optional `TeamPolicy.spec.retention` and optional `Factory.spec.retention` with the same closed shape:

```ts
type RetentionClass = "transcripts" | "traces" | "previews" |
  "restricted_artifacts" | "restricted_context"
type Retention = { maxAgeDays: Partial<Record<RetentionClass, number>> }
type AppliedPolicy = {
  class: RetentionClass; maxAgeDays: number
  teamPolicyDigest?: Sha256; repoConfigDigest?: Sha256
}
type Expiry = {
  refEvent: EventId; artifactId?: Id; sha256: Sha256
  reason: "retention"; policy: AppliedPolicy; tombstonedAt: Timestamp
}
```

Require at least one known key in maxAgeDays and integer days 1..36500. Missing class means no local limit. Take the shortest applicable team and repo limit; reject a newly configured repo value above a team ceiling, and enforce a subsequently lowered ceiling immediately on the next sweep. Team-only references use only team policy. Use the latest committed team policy and the owning repository's pinned effective config at creation (record that digest with the reference). Record every contributing config digest and the winning class; break equal limits by ASCII class name. Defaults retain indefinitely. Existing approvals, audit events, and Git history have no retention timer.

Classify actual `harness/transcript` artifacts as transcripts. Reserve `harness/trace` and `factory/preview` for stored trace and preview artifacts. A preview URL/port is a lease, outside this policy. Restricted artifact bodies and private manifests additionally match restricted_artifacts. Each blob-backed restricted record revision matches restricted_context. Use coordinator event occurredAt as the creation clock; expire at `createdAtMs + days * 86_400_000 <= nowMs`. Reads, retirement and cache pins do not restart it.

Add `artifact.tombstoned@2` with payload `Expiry` on the originating stream, emitted only by the active coordinator's system retention component. `refEvent` identifies the exact introducing event (one immutable artifact or context revision); require its hash to match the particular referenced blob. Emit one tombstone per distinct (refEvent, sha256), including the private manifest. For old artifacts without an ID omit artifactId. TombstonedAt equals envelope occurredAt. Replay v1 unchanged as the existing hash-wide deletion, using its occurredAt and reason and no invented policy. Never reconstruct, mutate or rehash an old commit.

1. Fold an indexed reference ledger, keyed by (introducing event, blob hash). Count all byte-consuming references, including transitive bundle members and in-progress execution/standby holds. Separate content consumers from audit-only digest citations; a past approval is a citation. A run that can still apply/resume using an input needs an execution hold. Retirement/supersession preserves historical reference ownership until explicit expiry.
2. At startup, hourly, and on policy change, the fenced writer processes bounded batches. In the commit transaction recheck policy, clock, ownership, reference state and authority. Append the tombstone and enqueue idempotent collection in the same durable decision. Repeated sweeps never append duplicates. Record expiry even when another reference or operational hold retains the bytes.
3. Commit first, then collect. Serialize put/register, final liveness check and unlink per hash across writers and cache fetches; fencing/generation checks prevent stale collectors or in-flight downloads resurrecting content. Missing files count as removed. Retry committed pending work after restart. A new reference requires verified bytes. A pin can retain locally available live public data, never override expiry.
4. Full replicas ingest and commit before local eviction. Filtered replicas ingest only visible reference changes and evict when their own last visible reference expires. Require a removable cache; reconcile all pending deletions before serving on restart. An offline copy learns expiry on its next sync. Backups and externally copied data have their own lifecycle.

**Read contract.** Return 200 for a visible, live reference by hash. When the caller has a visible tombstoned reference and no visible live reference, API and sync return HTTP 410 with `{ok:false,error:{code:"artifact_tombstoned",tombstone:TombstoneInfo}}`. Define `TombstoneInfo = Expiry | {sha256:Sha256,reason:"retention"|"manual"|"secret_detected",tombstonedAt:Timestamp}` (the latter for v1). If several apply, choose the latest visible tombstone in commit order. Operational holds alone never grant downloads. Missing/unreachable live bytes return 503, never proof of expiry. For filtered sync return only public tombstone metadata as specified below.

For an authorized run/context object, resolve its own reference before offering a link, even when a different live reference serves identical bytes. Add `availability?: {state:"live"} | {state:"tombstoned",tombstone:TombstoneInfo}` to artifact views. Add a tombstoned variant of ContextRecordView with content, retiredReason and supersededBy omitted and tombstoned availability required. Show “Expired” with date and reason; suppress download, retry and body-dependent actions. Old as-of links obey current expiry. Normal inline record responses keep their existing shape.

### 3. Give ordinary replicas a separate verifiable read store

Extend NodeRole with `"filtered_replica"`. On tailnet resolve verified WhoIs owner through the live directory. On HTTPS bind the enrolled signed device key and node to an immutable directory user ID at enrollment and recheck both device and user on each request. Only an explicitly bound active team member with read qualifies. Default-role strangers, a self-declared role, or a worker tag do not qualify. A full grant still requires ADR-0013 trust. A filtered credential has a fixed maximum view even if its owner later gains a role. Validate grants on **every** route, including stub/commit fetch, range/HEAD and long-poll return. Bind blob requests to that credential's view; use distinct filtered-only device credentials for machines with full trust and enroll each credential for exactly one view.

Request filtered hello with `roles:["filtered_replica"]` only. Reply with the ordinary protocol, node, state, granted and clock fields, omitting full authority/head and adding `filteredHead: FCursor`. Filtered hello accepts optional `lastFiltered: FCursor` instead of last. Reject mixed roles/cursors. Keep existing full hello, log and standalone commit behavior for full peers. No downgrade fallback to the full routes.

```ts
type FCursor = { view:"filtered/v1"; stream:Id; seq:number; chain:Sha256 }
type FRow =
  | {kind:"run"; id:RunId; status:RunStatus; createdAt:Timestamp; updatedAt:Timestamp}
  | {kind:"approval"; id:Id; runId:RunId; status:ApprovalView["status"]; required:number; received:number}
  | {kind:"inbox"; id:Id; runId:RunId; itemKind:InboxItemKind; since:Timestamp}
  | {kind:"directory"; id:"team"; value:PublicDirectory}
  | {kind:"artifact"; id:Id; runId:RunId; artifactType:ArtifactType;
     blob?:BlobRef; git?:{repo:string; commit:GitSha}; expiredAt?:Timestamp}
  | {kind:"context"; id:Id; record:ContextRecordView}
type FOp = {op:"put"; row:FRow} | {op:"delete"; kind:FRow["kind"]; id:string}
type FCommit = FCursor & { ops:FOp[] }
type FStub = { stub:true; ref:FCursor; sizeBytes:number }
type FPage = { head:FCursor; commits:(FCommit | FStub)[]; more:boolean }
```

Expose `GET /sync/v1/filtered-log?stream=<id>&after=<decimal>&chain=<hash>&limit=<n>&waitMs=<ms>` in the existing sync success/error wrappers. Omit all three cursor parameters to start at genesis. Enforce the existing limit, wait and byte bounds. Provision a random public stream ID once per team/format in the authoritative log. Pin it and the authenticated source on first contact. Seq 0 denotes the empty view. Set `chain0 = H("agentrail/filtered/v1|" + stream)`, with H the prefixed SHA-256 of UTF-8. For each visible transaction, increment seq by 1 and compute `chain = H(previousChain + "|" + H(canonical({view,stream,seq,ops})))`. Full commit IDs, positions, digests, queue state and writer epochs never enter this chain. Neither chain authenticates a malicious source; authenticate the transport.

For each source transaction, fold into trusted state, then diff the **allowlisted** previous and next public rows. Collapse each changed key to one final put or delete, sorted by UTF-8 bytes of (kind,id); omit no-ops and empty transactions. Persist source checkpoint privately and publish output atomically. Never serialize an envelope, receipt, timer, queue entry, command, private key, config blob or error detail into this stream. Unknown types contribute zero rows until reviewed. The v1 projection is frozen; changing its interpretation requires a new view version and fresh bootstrap.

| Public row | Allowed data and behavior |
| --- | --- |
| Directory | Construct PublicDirectory field by field, with directory IDs, public display names, roles, status and groups. Identity-only commits have no output. Never include provider bindings, aliases or external principals masquerading as display names. |
| Run, approvals, inbox | Emit exactly the typed fields above. Approval status is the current approval projection's fixed state enum. Derive updatedAt from the last change to visible run fields; hidden traffic alone never updates a row. Counts are nonnegative integers. List these rows offline, including approvals on restricted artifacts; no private binding hashes, free-text reasons, raw questions, requester identities, viewer-specific actions or queue payloads. |
| Context | Only visible v1 normal records. Build relations and supersession over that public set. Write-info actor is a public directory ID or a fixed system label when the actor is unbound. Never emit restricted record IDs, revisions, tombstones, digests or snippets. |
| Artifacts and diffs | Only classified normal artifacts. Use a stable opaque public ID (legacy: derive from introducing event ID, never from a secret). Emit exactly one live blob or public Git pointer for live rows. A normal diff stored as a blob uses the same fetch path. For a tombstoned reference clear blob/git and set expiredAt. A public client retains the previous visible hash solely for local 410 and eviction. Omit all restricted manifests, bodies, hashes and details. |

Filtered blob GET accepts only hashes backed by a live public row, including for pin/prefetch; filtered peers never submit hashes as evidence of authorization. For a previously public expired hash, emit 410 with `{sha256,reason,tombstonedAt}` only. Shared public live rows take precedence at the hash endpoint. Cache membership by itself carries no rights.

The replica validates closed schemas, stream/version, prior chain, next sequence and recomputed digest before installing rows and cursor in one local transaction. Identical replay is idempotent. A wrong stream, bad digest, gap, fork or ahead cursor stops sync; no partial apply and no progress on empty pages. Page/head come from the same snapshot. Page from genesis on bootstrap/rebuild, serve only after reaching the captured bootstrap head. If one transaction exceeds the limit, page its canonical **filtered** bytes via bounded slices of a filtered-only resource (`/sync/v1/filtered-commits/:stream/:seq`, HTTP Range); substitute `{stub:true,ref:FCursor,sizeBytes:number}` in FPage.commits. Verify length and chain before apply. Never direct a filtered client to a full commit stub.

Store kind `filtered/v1` is persistent, served only over the owner's authenticated local interfaces. It lacks the authoritative log, receipts, execution queues, private blobs and coordinator credentials. Promotion, recovery, writer startup, backup-as-authority and standby registration reject this store before any fence or epoch changes, including under force flags. Conversion to a full standby requires a fresh authorized full bootstrap in a separate store. A legitimate successor continues the stable stream by deterministic replay of full history and the persisted stream ID; require verified continuity or stop and rebuild.

## Consequences and rollout

Implement schemas/types and versioned readers first, then write validation, references, transport disclosure and UI before enabling restricted writes or collection. Inventory legacy restricted manifests and reference reachability at a consistent cut before filtered bootstrap. Record the bootstrap cut and the legacy hash classification in trusted authoritative state so replay cannot publish an early public alias later found restricted. New writes cannot create that conflict. Legacy full history remains available only to trusted peers. Before enabling v2 writes, upgrade the server and require full peers to advertise support for the new event versions at hello and on authenticated full-log requests. Reject old full clients until upgraded. Never run collection with an incomplete index. A filtered local database supports browsing and cannot execute approvals or effects offline.

## Verification conditions

1. Validate old fixtures plus each new closed shape on Node and Bun. Reject mixed inline/blob fields, false lengths, bad hashes, scope mismatch, invalid compare-and-set, and restricted-to-normal revisions. Replay accepted mixed v1/v2 history without modifying a byte. Verify legacy transcript size against stored bytes.
2. Seed distinct private markers in body, title, path, retirement input, artifact manifest, directory identity, approval reference, receipt and queue. Check stored events for inline bodies. Inspect actual filtered wire bytes, stub bytes, SQLite and cache after cold bootstrap, pin, replay and reconnect. Private markers and restricted hashes must be absent. Exercise viewer/requester/approver, maintainer/admin, tagged full replica, revoked device and unauthenticated caller across all read paths, including mid-SSE revocation, history and cached blob hits.
3. With a fake clock exercise omission, invalid policy, overlapping classes, repo ceilings, exact expiry, policy tightening and restart. Give two same-classification references different lifetimes. Verify per-reference badge first, continued authorized 200 for the survivor, then 410 and final deletion. Exercise v1 tombstones, hidden 404, active execution holds, stale as-of reads and nested references. Crash before/after commit and unlink; race sweep, put, pin, promotion and concurrent fetch. Repeated sweeps/ingest produce one tombstone per reference, no dangling live bytes and no post-expiry cache resurrection.
4. Compare full chain, historical revision and approval digests before and after collection. Rebuild all read models after physical deletion. A run blocked on missing input cannot apply. Disconnect two replicas, expire content, reconnect and verify local purge plus offline tombstone rendering.
5. Compare two independent filtered replays byte for byte, including mixed and invisible-only commits, multiple writers, stubs and arbitrary page boundaries. Histories differing only in private data must yield identical visible rows/cursors given the same public stream ID. Corrupt, omit, reorder and repeat commits; verify atomic rollback or idempotence. Check active member/device re-resolution on both transports, ordinary offline browsing, refusal at every full route, and unconditional rejection by promotion/recovery.

## Not verified and open questions

This is a design based on source inspection. Transport behavior, replay cost, crash recovery and eviction guarantees require the tests above. P3-20's ADR-0021 is absent from this checkout; verify the successor's stream-ID persistence and standby hold inventory against its final contract. Which deployed producers have trace/preview types besides the two reserved names needs an inventory before rollout.

**GO WITH CONDITIONS** for implementation. **NO-GO** for enabling filtered sync or destructive collection until the corresponding compatibility, disclosure, replay and crash tests pass.

### P3-R2a binding revisions (H2, M2–M3, M7–M8, L7–L9)

- **Recovery/restore tombstones (H2):** Cross-referenced with ADR-0021: quarantined tombstones are listed by `factory coordinator orphans` and re-emitted monotonically before `resume`; reads refuse retention-lapsed references even before tombstone commit, and the retention sweep may run in `recovering` before sync reads open.
- **Unified `NodeRole` & standby execution holds (M2, M8):** Uses ADR-0021's unified `NodeRole` (`"worker" | "replica" | "standby" | "filtered_replica" | "mcp_client"`). The `standby` role is authorized to fetch execution-held hashes (while ordinary browser/replica downloads still never succeed on operational holds alone).
- **Filtered replica continuity & closed wire schema (M3, L9):**
  - Filtered replicas accept configured candidate transport identities and filtered hello returns a node-only `successor?: { node: string }` hint on handoff.
  - On a lossy recovery adopting below the last published filtered head, the new coordinator mints a fresh filtered `stream` ID (journaled in the authoritative log) to force a clean bootstrap.
  - Journal every filtered projection input (including bootstrap cut and legacy hash classification) in the authoritative log so any promoted standby reproduces identical filtered bytes.
  - Replace `FRow.context.record: ContextRecordView` with a closed `FContext` type (`{ id, kind, revision, digest, scope, title, body, tags, paths, relations, updatedAt, actor }`, with a golden-bytes fixture) so API changes in `api.ts` never alter frozen `filtered/v1` bytes.
  - Extend `FRow.run` with safe non-sensitive summary fields `repo?: string; stage?: string` (keeping free-text titles/descriptions out) so offline browsing identifies runs without bare IDs.
- **Additional disclosure boundaries (M7):**
  - `GET /api/v0/runs/:id/session` (live SSE stream): require `read_restricted` whenever the attempt's transcript/session is classified restricted.
  - Factory MCP context & artifact tools (`context.*`, `artifacts.*`): apply the identical `read_restricted` and same-project visibility checks.
  - Outbound effect and notification payloads derived from restricted inputs: redact/omit restricted content before leaving the coordinator.
  - Control console output stream (`GET /session/control/:controlId/output`, ADR-0022): holder-only plus `read_restricted` for audit replay.
- **Policy & oracle clarifications (L7–L8):** Retention intentionally uses the latest committed team policy and rejects over-ceiling repo values (deviating from ADR-0019's per-run clamping because retention governs post-run expiry). Return a uniform opaque `conflict` error (never revealing whether a hash is restricted) if identical bytes collide across classes; a v1 hash-wide tombstone permanently blocks re-registration of that hash unless explicitly superseded under v2 per-reference rules.
