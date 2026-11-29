# ADR-0024: Hosted beta architecture

- **Status:** proposed
- **Date:** 2026-11-29
- **Task:** P3-30 through P3-37 · **Author:** Codex (GPT-6.2 Astra)
- **Plan sections:** §5.2, §5.3, §5.6, §5.9 and §9 Phase 3. [Architecture plan](../architecture-plan.md) · [Phase 3 task board](../phase-3/plan.md)

## Question

How can several customers share the hosted service while each team retains one fenced writer, control over credentials and compute, and a verifiable route back to a peer coordinator?

## Options considered

| Deployment | Benefit | Cost or constraint |
| --- | --- | --- |
| Database and deployment per customer | Simple physical isolation | Fleet migrations and idle capacity grow with customer count |
| Shared Postgres with explicit tenant transactions (chosen) | One hosted schema, independent team journals, testable boundary | Every storage path, constraint and worker must carry verified scope |
| Shared journal with application filters | Small initial schema change | A missed predicate exposes other customers and ties their migration histories together |

## Evidence

Postgres currently locks all engine transactions on one key. Both engines represent journal entries and projections in `sf_state`, alongside `sf_event` and `sf_queue`. One team transaction is the unit to preserve. Backup already has a manifest, baseline and cross-writer verifier. The hosted design adds a physical namespace around each existing history. [Store schema](../../packages/store/src/migrate.ts) · [Transaction interface](../../packages/store/src/types.ts) · [Lineage verifier](../../packages/core/src/lineage.ts) · [Backup implementation](../../packages/cli/src/backup.ts)

## Decision

One tenant is one customer organization. Within it each team owns one coordinator history, directory and team policy. A project belongs to exactly one team. A server-derived scope follows authenticated work through the transaction, blob client, worker grant and meter. Existing team event IDs, signed bytes and approval bindings keep their meaning. All interfaces below are proposed additions for hosted composition. Shared types such as `LogCommit`, `BlobStore`, `DirectoryView` and `SandboxProvider` retain their existing contracts.

### P3-30 · Tenant transactions and RLS

~~~ts
type TenantId = string // canonical lower-case UUID, validated against the authenticated grant
type TeamScope = Readonly<{ tenantId: TenantId; teamId: string }>
interface TenantScopedStore {
  transaction<T>(scope: TeamScope, work: (tx: StoreTransaction) => Promise<T>): Promise<T>
}
~~~

Resolve scope from the authenticated session, enrolled device or admitted job and verify active membership/grant and ownership before pool checkout. Internal jobs enumerate assigned scopes from a separate provisioning plane. `transaction` rejects absent, malformed, unauthorized or mismatched scope before any application SQL. Bind the existing team engine to a closure over its validated scope. A pinned connection begins a serializable transaction and executes parameterized `SELECT set_config('app.tenant_id',$1,true), set_config('app.team_id',$2,true)`, equivalent to transaction-local `SET LOCAL app.tenant_id = '…'` and `SET LOCAL app.team_id = '…'`. Only then expose a typed transaction. Every attempt, including a serialization retry, repeats setup. Commit or roll back before release, discard connections of uncertain state, invalidate escaped transaction handles. No raw client, caller SQL, session-wide settings or tenant switching inside a transaction.

Use a separately migrated hosted schema. Every customer row has `tenant_id uuid NOT NULL`. Team-owned tables additionally have `team_id text NOT NULL`. Prefix primary keys, uniqueness constraints, foreign keys, joins, upserts and scan indexes with the full owning scope. Allocate history positions, heads, clocks and queue ordinals within team. Every table and accessible partition gets ENABLE and FORCE. Example physical policy:

~~~sql
ALTER TABLE hosted.sf_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE hosted.sf_state FORCE ROW LEVEL SECURITY;
CREATE POLICY team_rows ON hosted.sf_state FOR ALL TO sf_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true),'')::uuid
     AND team_id = NULLIF(current_setting('app.team_id', true),''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true),'')::uuid
          AND team_id = NULLIF(current_setting('app.team_id', true),''));
~~~

Apply that exact predicate to `sf_event`, `sf_queue`, and all `sf_state` buckets (commit, receipt, projection, lease, authority, clock, checkpoint, attempt, effect, orphan). It covers ledger, budget windows, directory and team-policy rows both in projection buckets and in future dedicated tables. Use the tenant clause alone on organization-owned hierarchy/configuration rows, with separate privileged operations for their management. Keep only deployment schema metadata outside RLS. No parallel permissive policies. Only a separate migration owner can alter this layout. `sf_app` is a non-owner NOSUPERUSER NOBYPASSRLS role with narrowly granted DML, no ownership membership, DDL, TRUNCATE, privileged functions or replication privileges. A shared app credential is trusted to set these parameters. Arbitrary SQL access is outside this boundary. [PostgreSQL row security](https://www.postgresql.org/docs/current/ddl-rowsecurity.html)

Use `pg_advisory_xact_lock($1::bigint)` with the first eight SHA-256 bytes of UTF-8 `tenantId + ":" + scope` interpreted as signed big-endian int64, bound as a decimal string. For engine serialization set `scope = canonical(["engine",teamId])`. Hash collisions only serialize unrelated transactions. Bind caches, notifications, cursor and job routing to the same namespace. Solo and peer select the existing SQLite or Postgres factory directly, with their existing schema, lock, queries and pool. Hosted mode requires explicit configuration.

**Gate.** Run real Postgres property tests as the deployed app role, interleaving tenants and sibling teams with identical object IDs on a reused single connection and concurrent connections. Compare each visible history, cursor, queue claim, receipt, ledger, policy and notification to an independently executed isolated history. Include rollback, retry, pagination, wrong-scope writes and missing context. Require zero foreign rows, mutations, markers or observable foreign positions and catalog coverage for every customer table. Compare single-tenant schema and SQL traces to current fixtures.

### P3-31 · Object storage and key custody

~~~ts
type BlobTarget = { endpoint: string; region: string; bucket: string; prefix: string;
  authRef: string; encryption: { mode: "bucket-default" | "AES256" } |
    { mode: "aws:kms"; kmsKeyId: string } }
interface HostedBlobStore extends BlobStore {
  remove(hash: Sha256): Promise<void> // internal fenced collector only
}
type Purpose = "vault" | "signing" | "integration" | "provider-account" | "relay" | "blob"
type KeyContext = Readonly<{ tenantId: TenantId; purpose: Purpose; keyId: string }>
type WrappedKey = { kekVersion: string; bytes: Uint8Array }
interface KmsProvider {
  generateDataKey(ctx: KeyContext): Promise<{ plaintext: Uint8Array; wrapped: WrappedKey }>
  decryptDataKey(ctx: KeyContext, key: WrappedKey): Promise<Uint8Array>
  wrap(ctx: KeyContext, plaintext: Uint8Array): Promise<WrappedKey>
  unwrap(ctx: KeyContext, key: WrappedKey): Promise<Uint8Array>
  rewrap(ctx: KeyContext, key: WrappedKey, targetKekVersion: string): Promise<WrappedKey>
}
type Sealed = { version: 1; ctx: KeyContext; wrapped: WrappedKey;
  nonce: Uint8Array; ciphertextAndTag: Uint8Array }
~~~

Construct a `HostedBlobStore` per authorized team and approved bucket binding (platform or customer owned). Use standard fetch, Web Crypto and SigV4 with short-lived prefix-limited credentials, explicit HTTPS origin/region, signed headers and redirect refusal. Normalize and validate the configured prefix once. Append encoded tenant/team IDs and the validated lowercase digest hex. Apply ACL/reference visibility before any metadata or byte read. Hash plaintext on put, derive its key and verify stored bytes by a verified read before registering the reference, including duplicate-object hits. Verify length and SHA-256 again on get before release. Use capability-tested bucket policy or signed SSE headers. Refuse an unsupported required KMS mode at enrollment. An ETag alone cannot prove the content digest. [BlobStore](../../packages/workflow/src/contract.ts) · [R2 compatibility](https://developers.cloudflare.com/r2/api/s3/api/)

Commit per-reference tombstones before GC. Serialize register, last-live/hold check and physical delete under the same scoped hash fence. Track retryable deletion to completion, including previous object versions in versioned buckets. Require customer lifecycle, permissions and retention settings compatible with the promised expiry before enabling deletion. Return reference-aware 410, concealed 404 or retryable missing-live failure as specified by [ADR-0023](0023-restricted-artifacts-retention-filtered-replicas.md).

For each new secret revision create a fresh 32-byte DEK, encrypt with AES-256-GCM, random 96-bit nonce, 128-bit tag and AAD = UTF-8 canonical JSON of the expected KeyContext. keyId identifies an immutable logical secret within purpose and tenant. Resolve it from trusted ownership, bind the same context when wrapping the DEK, and check it against the envelope before decrypting. Map tenant and purpose to approved KEK versions server-side. Encrypt vault records, signing material, integration secrets and BYO account credentials before persistence. Plaintext keys live only in the authorized control-plane operation, never in queues, telemetry or sandbox env. Persist binary fields as base64url.

Provide AWS KMS HTTPS GenerateDataKey/Encrypt/Decrypt with encryption context, and Cloud KMS HTTPS encrypt/decrypt with additional authenticated data and a locally CSPRNG-generated DEK. Local dev/test uses a separate AES-256-GCM KEK and independent nonce per wrap. Rotate KEKs by wrapping the same DEK under the new version, verifying and compare-and-swapping the wrapper; concurrent secret revision wins. Retain old KEKs until active records and retained backups are accounted for. [Existing vault](../../packages/broker/src/encrypted-vault.ts)

**Gate.** Node/Bun SigV4 and envelope vectors, customer-prefix denial, corrupted/new/duplicate blob reads, KMS outage, wrong tenant/purpose/key, interrupted rotation and versioned deletion with concurrent holds. Require successful staging round trips on S3 and R2 and each advertised KMS before enabling its configuration.

### P3-32 · Worker placement and BYO

~~~ts
type ComputeOrigin = "hosted" | "byo"
type Placement = TeamScope & { pool: string; provider: "e2b" | "vercel" | "worker";
  accountRef: string; computeOrigin: ComputeOrigin; leaseId: string; epoch: number }
interface HostedPoolRouter {
  reserve(scope: TeamScope, attemptId: string, pool: string, spec: SandboxSpec): Promise<Placement>
  release(placement: Placement): Promise<void>
}
~~~

Implement Vercel Sandbox as a second microVM driver behind the same create/list/capabilities and Sandbox lifecycle as E2B. The router intersects pinned runner requirements, network controls, region, tenant allowlist, account ownership, remaining budget and concurrency/seconds quotas. Reserve quota and persist one fenced placement per attempt atomically before create. Label provider resources with scope, lease, account and attempt. On ambiguous create, reconcile in that account before failover. Fail over only after confirming absence or destruction, to another eligible provider of the same cost origin. Cap TTL, reap orphaned reservations/resources and settle usage once. Never reuse a live VM, image containing private bytes, token or writable cache across customers. [Provider contract](../../packages/sandbox/src/index.ts) · [E2B implementation](../../packages/sandbox/src/e2b.ts)

Customer workers connect out using the HTTPS worker control and streaming protocol. Redeem a one-use scoped enrollment for a device key and fixed pools/tags. Re-resolve tenant, team, device, lease, epoch, origin and stream grant before handover and on reconnect. Revoke at promotion/expiry and close existing streams. A customer provider account uses its own broker-held KMS credential, restricted quotas and usage dimension. Both BYO modes have zero platform compute fee. A failed BYO placement cannot authorize platform spend. [ADR-0022 §3](0022-review-previews-take-control-https-workers.md)

**Gate.** Both providers pass the same lifecycle, egress, destroy and usage suite. Simulate ambiguous create, quota races, provider outage and tenant/account collisions. Confirm one billed placement and zero cross-account fallback. Exercise outbound-only enrollment through push/report, revoke a live stream, and reject a sibling tenant's device or grant.

### P3-33 · Identity, project authorization and offline audit

~~~ts
type SsoIdentity = { kind: "oidc"; issuer: string; sub: string } |
  { kind: "saml"; issuer: string; nameId: string; format: "persistent"; spEntityId: string }
type SsoProof = { identity: SsoIdentity; groups: readonly string[]; expiresAt: string }
interface SsoAdapter {
  complete(tenantId: TenantId, connectionId: string, response: Request): Promise<SsoProof>
}
type SsoBinding = { id: string; connectionId: string } & (
  { identity: Extract<SsoIdentity, { kind: "oidc" }>; provedBy: "oidc" } |
  { identity: Extract<SsoIdentity, { kind: "saml" }>; provedBy: "saml" })
type ScopeRef = { kind: "org" | "team" | "project"; id: string }
interface OrgHierarchy {
  tenantId: TenantId
  orgId: string
  teams: readonly { id: string; projects: readonly string[] }[]
  grants: readonly { userId: string; scope: ScopeRef; role: Role; source: "sso" | "admin" }[]
}
~~~

Resolve a preconfigured tenant connection at login start. OIDC uses authorization code, S256 PKCE, single-use state and nonce, exact redirect, pinned issuer discovery and JWKS. Verify allowlisted algorithm, signature, issuer, audience/authorized party, nonce and validity before mapping (iss, sub). SAML uses a maintained XML signature verifier with pinned IdP metadata/certificates. Disable DTDs and external references, reject duplicate IDs and consume only the exact signed assertion. Check issuer, SP audience, destination, recipient, time, InResponseTo and single-use request/assertion IDs. Accept persistent scoped NameID only. Persist no tokens or assertions in the directory.

Add these identity variants and matching provedBy values to versioned directory bindings and readers. Bind unique stable subjects within the tenant and connection trust domain. Email/display name never links accounts. JIT provision viewer only within the configured admission scope. Sync allowlisted claims/groups to explicit scoped roles, remove stale SSO grants atomically, keep admin grants separate and honor disabled users. Bound session lifetime and revalidate membership/role revision at action time. Maintain project/team parent uniqueness, reject cross-tenant references. An ancestor grant applies only to descendants. Construct the existing DirectoryView for the target scope from active grants and team membership, preserve historical aliases for exclusions and enforce separation-of-duties, restricted reads and team-policy floors. Tenant-wide administration requires an explicit org grant. [Directory view](../../packages/directory/src/view.ts) · [ADR-0019](0019-team-policy-budgets.md)

~~~ts
type AuditAnchor = TeamScope & { version: 1; tip: CommitRef; count: number;
  bodySha256: Sha256; keyId: string; issuedAt: string }
type AuditLine = { kind: "commit"; commit: LogCommit } |
  { kind: "anchor"; anchor: AuditAnchor; ed25519: string }
~~~

GET /api/v0/audit/export and `factory audit export` capture one complete team history through a fixed tip. Require explicit team-wide audit-export and restricted-history authority, log the export request, recheck on download. Emit canonical UTF-8 JSONL in commit order, LF after every record. Hash all commit lines including their LFs. Sign domain-separated bytes `UTF8("agentrail/audit/v1\n" + canonical(anchor))` with a tenant audit key; append one final anchor line. Publish the signed tip independently to customer-controlled append-only storage. Offline verification pins the public key/version from a separate trust channel, checks expected scope and independent checkpoint, signature, count and byte digest, then validates genesis, baseline, ordering and every cross-writer transition through the named tip. An old valid bundle proves its historical cut; freshness requires an expected checkpoint. Full commits may contain restricted history, so project viewers cannot request a redacted stream under this format.

**Gate.** OIDC and SAML fixtures demonstrate stable bindings, JIT, role removal, disabled-user refusal and sibling-project denial. Reject replay, wrong issuer/audience, wrong XML signature target and unsigned claims. With pinned public keys and networking disabled, verify a multi-epoch bundle and reject altered, reordered, truncated, foreign or stale-at-checkpoint exports.

### P3-34 · Webhook ingress and optional ARR

~~~ts
type RelayPacket = { v: 1; endpointId: string; deliveryId: string;
  mode: "hosted"; sealed: Sealed } |
  { v: 1; endpointId: string; deliveryId: string; mode: "customer";
    recipientKeyId: string; hpkeCiphertext: Uint8Array; encapsulatedKey: Uint8Array }
interface HostedResources {
  client(scope: TeamScope, catalogId: string): ArrClient
}
~~~

Provision a distinct opaque endpoint and pull key per tenant/source. Map endpoint to scope before storage, rate limiting, sequence allocation, loss accounting or delivery. Hosted mode terminates TLS and seals the exact request body and verification headers with a per-tenant relay key before enqueue/ack. Bind endpoint and delivery ID in the logical keyId. Decrypt only for authorized delivery, suppress payload/header logging, enforce bounded per-endpoint bytes/TTL. The coordinator verifies the provider proof and durably records admission before the signed pull acknowledgement advances. Keep nonce, query, body digest, sequence and loss semantics from [ADR-0017](0017-webhook-relay.md) and the [relay storage interface](../../packages/relay/src/storage.ts).

For customer-controlled ingress, point the webhook at the customer's TLS receiver. That receiver encrypts the original signed bytes and verification headers to the customer's pinned coordinator public key (HPKE base mode, X25519/HKDF-SHA256/AES-256-GCM), binding version, tenant/team, endpoint, delivery and recipient key ID as canonical AAD. Authenticate the uploading receiver with an enrolled per-endpoint signing key. The platform spools and forwards ciphertext only. Retain previous recipient private keys at the customer until the queue drains. A plaintext provider posting directly to the platform necessarily trusts it with the body. In either mode a compromised relay can delay or drop deliveries.

ARR is opt-in per tenant following design-partner demand. Authorize the private catalog on lock, export, search, skill/pack fetch and cache hit. Bind broker credentials and mirror keys to that catalog and tenant/team. Resolve immutable releases, compare export and server locks, recompute component and factory digests, require the profile/pack lock pin before materializing. Default git catalogs remain available. [ADR-0003](0003-arr.md) · [Existing ARR client](../../packages/resources/src/arr.ts)

**Gate.** Restart the hosted relay with a backlog, inspect persisted bytes and logs for plaintext markers, and prove only the customer key recovers a customer-ingress packet. Verify original provider signatures after forwarding. Reject endpoint/key swaps, replayed acknowledgements and foreign pulls. ARR rollout additionally requires a design partner and private-catalog isolation and digest-drift tests.

### P3-35 · Portable, lossless migration

~~~ts
type Inventory = { count: number; digest: Sha256 }
type Parity = Record<"commits" | "events" | "receipts" | "queues" | "blobs", Inventory>
type ExportManifest = { format: "agentrail/export/1"; schemaVersion: number;
  sourceTeam: string; authority: CoordinatorAuthority; tip: CommitRef; baseline: Baseline;
  contents: Parity; blobs: { hash: Sha256; sizeBytes: number }[] }
type ImportReport = { manifestDigest: Sha256; target: TeamScope; adopted: CommitRef;
  recoveryTip: CommitRef; source: Parity; restored: Parity; verified: true }
~~~

`factory export <dir>` requires full-history authority. Reuse the consistent backup snapshot and GC pin barrier across the snapshot's live **and execution-held** hashes. Capture the complete journal, including legacy commits and the verified start baseline. An old solo store must first complete the existing journal migration on an isolated copy. Publish a private portable directory with canonical `manifest.json`, `manifest.sha256`, `commits.jsonl` (one complete canonical LogCommit plus LF in chain order) and `blobs/<64 lowercase hex>` (verified plaintext bytes, one per hash). Events, command receipts, ordered queue changes, including attempts/finish/fail, and authority transitions travel inside commits. Cross-check replay against the snapshot's actual event, receipt and queue inventories before export. Retain tombstones and approvals even after bytes expire. Refuse missing required blobs and filtered stores. Stage, verify, fsync and atomically publish; transfer restricted bundles over an authenticated confidential channel with an independently pinned manifest digest. [ADR-0021](0021-coordinator-promotion-recovery-backup.md) · [ADR-0023](0023-restricted-artifacts-retention-filtered-replicas.md)

For parity hash canonical JSONL inventories with one LF per row. Commits use journal order, events use journal then event order, receipts sort by key, materialized queues by (kind,key), blobs by hash, all string sorts by UTF-8 bytes. Include full receipt and queue values at the cut (including order, attempts and completion state), and hash/verified byte length per blob. Compare actual bytes to each blob hash. Counts alone cannot detect replacement. Installation keys, credentials, live sessions and machine-local notification files are outside the portable authority defined in ADR-0021.

`factory import <dir> --into <target>` accepts a new peer store or an empty hosted team within an authorized tenant. Reject unsafe paths, symlinks, undeclared or duplicate files, oversized input, unknown versions and duplicate logical rows. In private read-only-to-clients staging, validate the trusted digest, recompute the whole chain and authority lineage from genesis, verify the baseline, derive the exact required blob set independently and verify every file. Replay into typed store transactions; write only outer tenant/team columns from the authorized target. Keep original envelopes, IDs, approved digests and commit bytes intact. Preserve/revoke imported identities according to explicit target enrollment before authorizing users or workers. Resolve target project bindings and install target-owned secrets out of band.

At the same cut, reread target rows and blobs and compare all five inventories. Abort on any difference. For cutover, freeze and fence the source at the exported tip, confirm it is current and reconcile outstanding credentials/effects per ADR-0021. A source that advanced requires a new export. Atomically install the verified store with a fresh installation key, next unused epoch/writer, incremented lease generation and first promotion commit `how: "recovery"` adopting the verified tip. Use the existing recovery variant for imports. Record the report's recoveryTip after that commit, sign the canonical report with the target audit/installation key, and publish it with the sealed target. Keep execution disabled until tombstones, in-flight effects, bindings and grants are reconciled and an operator resumes. Recovery metadata is post-cut and excluded from parity. Retry by (target, manifest digest), returning the same recovering store/report after publication.

**Gate.** Migrate SQLite solo → Postgres peer → hosted and hosted → fresh SQLite peer with multi-epoch history, held blobs, tombstones, completed/pending queue work and identical IDs in a neighboring tenant. Require 100% equality of all inventories, original tip and verified blob bytes, plus a distinct valid recovery successor. Crash either side of publish, retry and verify one successor, zero pre-resume effects. Tampering, missing holds, nonempty targets, an unfenced source or an advanced source tip must refuse cutover.

### P3-36 · GitLab and Bitbucket Cloud

~~~ts
type ChangeKey = { repoId: string; number: number }
type ForgeChange = ChangeKey & { head: string; base: string; state: "open" | "closed" | "merged";
  approvals: readonly string[]; checks: "pending" | "passed" | "failed" | "unknown" }
type ForgeWrite = { change: ChangeKey; approvedHead: string; effectKey: string } & (
  { op: "status"; name: string; state: "pending" | "passed" | "failed" } |
  { op: "comment"; text: string } | { op: "merge"; approvedBase: string } |
  { op: "revert"; mergedCommit: string; approvedBase: string })
type ForgeOutcome = { state: "applied"; externalId: string } |
  { state: "blocked" | "unknown"; reason: string }
interface ForgeAdapter {
  readonly webhook: IntakeAdapter
  poll(cursor?: string): Promise<{ observations: IntakeObservation[]; next?: string }>
  read(change: ChangeKey): Promise<ForgeChange>
  reviews(change: ChangeKey, cursor?: string): Promise<{ observations: IntakeObservation[]; next?: string }>
  apply(request: ForgeWrite): Promise<ForgeOutcome>
  reconcile(request: ForgeWrite): Promise<ForgeOutcome>
}
~~~

Construct each adapter with a tenant/team/project, source, canonical forge origin, immutable provider repository ID and broker credential. Pin paginated reads to this binding. Feed webhook and poll observations into the same durable admission, deduping equivalent provider object revisions. Extend intake's existing proof union with `auth: "token"` for GitLab's bearer-secret webhook; require direct verified TLS or customer-controlled sealed ingress. Compare the configured X-Gitlab-Token in constant time and strip it from logs. This bearer authenticates the sender but supplies no independently verifiable body signature. Read back the MR/review state from the bound repo before acting. Bitbucket verifies X-Hub-Signature HMAC-SHA256 over untouched bytes before parse. For both, enforce source-specific secrets, durable redelivery keys and repo matching. Resolve users by provider-scoped stable ID and treat comments as untrusted intake.

| Surface | GitLab | Bitbucket Cloud |
| --- | --- | --- |
| Intake and change read | MR, note and pipeline events, poll project MRs by stable project ID and IID | PR and comment events, poll workspace/repository UUID and PR ID |
| Checks and reviews | Commit statuses, pipelines, paged discussions/notes and approvals | Commit build statuses, PR comments, participants/approvals and activity |
| Apply and undo | Publish status on exact SHA, post marked note, merge MR with expected SHA and protected target, revert a verified merge via reviewed change | Publish status on exact SHA, post marked comment, merge only with enforceable head binding and branch restrictions, revert via reviewed inverse PR |

Keep approval binding, protected-branch policy, required checks and separation of duties across both adapters. A read followed by an unconditional write cannot fence a moving ref. Require provider-enforced preconditions or an immutable, protected source ref for merge and an enforceable target precondition when the approved result binds the base. If unavailable, block automated merge for that configuration. For revert pin the original merge and approved inverse diff, open a reviewable change and reuse the merge gate. Persist operation receipts and deterministic status keys/comment or change markers. On timeout reconcile exact repo/head/key and landed result, honor the existing ambiguity hold and send unresolved outcomes to human review before retry. [Intake proof contract](../../packages/intake/src/contract.ts) · [Existing merge effector](../../packages/effectors/src/merge.ts) · [GitLab MR API](https://docs.gitlab.com/api/merge_requests/) · [Bitbucket PR API](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-pullrequests/)

**Gate.** Run sanitized recorded request/response fixtures on both runtimes through each provider's webhook, polling, pagination, MR/PR reading, statuses, approvals, comments, merge, revert and reconcile paths. Include changed head/base between review and mutation, spoofed repo, duplicate delivery, pending pipeline and ambiguous success. Show one external effect for a retried key and zero writes on missing approval or preconditions. Capture pinned permissively licensed attribution in [THIRD_PARTY.md](../../THIRD_PARTY.md) for any copied T3 code.

### P3-37 · Metering and operations

~~~ts
type Decimal = string // canonical base-10 fixed-point, never binary floating point
type MeterRow = TeamScope & { orgId: string; projectId: string; id: string; at: string;
  sourceRef: string; corrects?: string } & (
  { kind: "model"; provider: string; model: string; tokens: Record<string, number>;
    providerUsd: Decimal; billedUsd: Decimal } |
  { kind: "compute"; provider: string; accountRef: string; computeOrigin: ComputeOrigin;
    seconds: Decimal; providerUsd: Decimal; platformFeeUsd: Decimal; billedUsd: Decimal } |
  { kind: "storage"; bytesDelta: string; objectRef: string })
interface BillingSink {
  submit(row: MeterRow, idempotencyKey: string): Promise<{ receipt: string }>
}
~~~

Append immutable usage facts and an export outbox in the same tenant transaction. Derive IDs from source account, provider usage ID or fenced allocation interval, and metric; duplicate identical facts are no-ops, conflicting facts require reconciliation. Retain the attribution at use time, including a named shared-storage project for shared bytes. Meter actual input/output/cache token classes and exact provider decimal USD, including discounts/credits. For model pass-through billedUsd equals providerUsd. Keep missing prices pending until authoritative settlement. Record corrections as signed deltas linked to original facts. Quota and budget estimates govern admission and never become invoice amounts. [Budget deltas](../../packages/budgets/src/spend.ts) · [Incremental ledger](../../packages/ledger/src/incremental.ts)

Meter hosted compute over confirmed allocation-to-release intervals, recording provider cost and the agreed fee separately. BYO workers/accounts record seconds, carry zero platform fee and zero platform-invoiced compute; the customer settles with their provider. Record scoped physical storage increments/decrements on verified creation/final deletion, charge duplicate references once per stored object, integrate bytes over UTC billing intervals. Export `tenantId/id` as a stable sink idempotency key, checkpoint only acknowledged rows, retry ambiguous writes with the same key. Re-imported historical rows preserve source billing identity; mark the imported prefix non-billable at the destination. Reconcile invoice totals and usage daily against upstream statements and physical inventory.

**Proposed beta objectives.** Over rolling 30-day windows, 99.9% of valid authenticated control-plane requests succeed (5xx and service timeouts fail), 99% of eligible worker claims with free matching capacity receive a lease within 5 s, and 99% of accepted relay deliveries reach an online healthy coordinator within 60 s. Measure from edge receipt/eligibility to durable result. Count dependency outages and publish exclusions and denominators. Report insufficient samples as unknown. Public GET /status returns only component state, observation time and affected region. Publish an independently hosted status page. Keep tenant impact, queue depths and signed incident records on authenticated operator routes.

**Gate.** Crash/replay the billing outbox, simulate late price adjustments, BYO and duplicate storage, reconcile a closed period to provider statements with zero unexplained USD difference. Under [docs/runbooks](../runbooks/) ship owners, alert thresholds, containment, recovery, integrity checks and customer notification procedures for RLS disclosure, key loss/rotation, provider outage, relay backlog, billing divergence and fenced restore. Rehearse each with recorded detection/recovery times. Publish SLO queries, synthetic probes and error-budget alerts before pilot. External penetration-test readiness requires authorized scope and contacts, two isolated test tenants, role/device matrix, data-flow and key inventory, audit evidence, disclosure channel, remediation owner and independent retest. Release requires the external assessment and remediation/retest of blocking findings.

## Consequences and rollout

Implement hosted adapters behind explicit deployment selection after Wave 0 live gates and Wave 1 scaling work. Land isolation and key custody before enrolling tenants. Ship readers for additive identity and intake proof variants before writers. Prove the Wave 2 recovery, restricted-artifact and HTTPS worker gates before enabling dependent capabilities. Each task's gate is a release condition for that capability. ARR can remain disabled. The Wave 3 exit additionally requires ten hosted/hybrid teams, one peer migration with full-history parity, and a passed external penetration test. [Phase 3 exit criteria](../phase-3/plan.md)

## Not verified and open questions

This record is a design review. RLS properties, cloud feature parity, customer key permissions, forge mutation preconditions, billing reconciliation, SLO performance and independent security findings require implementation and deployment evidence. Confirm customer retention terms, provider/region eligibility, the audit checkpoint custodian and pilot demand for private ARR before enabling the respective configurations.

**GO WITH CONDITIONS** for implementing P3-30 through P3-37 after the plan prerequisites. **NO-GO** for hosted beta exit until the task gates and Wave 3 exit evidence above are met.
