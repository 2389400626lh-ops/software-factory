# ADR-0024: Hosted beta architecture

- **Status:** accepted (revised after P3-R3a cross-vendor review)
- **Date:** 2026-11-29
- **Task:** P3-30 through P3-37 · **Author:** Codex (GPT-6.2 Astra)
- **Plan sections:** §5.2, §5.3, §5.6, §5.9 and §9 Phase 3. [Architecture plan](../architecture-plan.md) · [Phase 3 task board](../phase-3/plan.md)
- **Review:** [P3-R3a findings and resolutions](../reviews/p3-r3a-design.md)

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

One tenant is one customer organization. Within it each team owns one coordinator history, directory and team policy. A project belongs to exactly one team. A server-derived scope follows authenticated work through the transaction, blob client, worker grant and meter. Existing team event IDs, signed bytes and approval bindings keep their meaning. The [Contracts](#contracts) section identifies the implementation changes.

### P3-30 · Tenant transactions and RLS

~~~ts
type TenantId = string // canonical lower-case UUID, validated against the authenticated grant
type TeamScope = Readonly<{ tenantId: TenantId; teamId: string }>
interface TenantScopedStore {
  transaction<T>(scope: TeamScope, work: (tx: StoreTransaction) => Promise<T>): Promise<T>
}
~~~

Before scope is known, use a separate pool and read-only `sf_scope_lookup` role over dedicated lookup tables. Each lookup takes a credential kind and the hash of a presented high-entropy session token, device-key fingerprint, relay access token, SSO transaction state/request ID or enrollment token. It returns only `(tenantId, teamId)`. Use kind-separated hashes, unique within kind, and parameterized exact-match queries. Only the provisioning plane may update these mappings. This role has no application-table access. A device key maps to one scope for its lifetime. Relay setup issues an opaque routing credential per endpoint, including for provider POSTs, and independent pull credentials. SSO state is created from a provisioned connection at login start. A scope hit only routes the request. Verify proof, expiry, revocation, ownership and membership inside that scope before reading protected data or changing state. Redeem one-use credentials atomically in the scoped store. Internal jobs enumerate only their assigned scopes from the provisioning plane.

`transaction` rejects absent, malformed or mismatched scope before application SQL. Bind the existing team engine to a closure over the server-resolved scope. On the pinned connection use `BEGIN ISOLATION LEVEL READ COMMITTED`, then parameterized `SELECT set_config('app.tenant_id',$1,true), set_config('app.team_id',$2,true)`. The **first statement after** `set_config` is the per-team advisory lock below. Expose a typed transaction after the lock so reads start with a fresh statement snapshot after any wait. Every retry repeats setup. Commit or roll back before release, discard connections of uncertain state and invalidate escaped transaction handles. Disallow raw client access, caller SQL, session-wide settings and tenant switching.

Use a separately migrated hosted schema. Birth hosted teams at store schema version 4 with a validated baseline on initial publication. The deployment schema version is migration-owned and read-only to the app. Disable legacy per-store `sf_version` writes and migration methods in hosted mode. Older input completes the legacy migration outside hosted Postgres. Every customer application row has `tenant_id uuid NOT NULL`. Team-owned tables additionally have `team_id text NOT NULL`. Prefix primary keys, uniqueness constraints, foreign keys, joins, upserts and scan indexes with the full owning scope. Allocate history positions, heads, clocks and queue ordinals within team. Every customer application table and accessible partition gets ENABLE and FORCE. The team policy uses both scope columns.

~~~sql
ALTER TABLE hosted.sf_state ENABLE ROW LEVEL SECURITY;
ALTER TABLE hosted.sf_state FORCE ROW LEVEL SECURITY;
CREATE POLICY team_rows ON hosted.sf_state FOR ALL TO sf_app
  USING (tenant_id = NULLIF(current_setting('app.tenant_id', true),'')::uuid
     AND team_id = NULLIF(current_setting('app.team_id', true),''))
  WITH CHECK (tenant_id = NULLIF(current_setting('app.tenant_id', true),'')::uuid
          AND team_id = NULLIF(current_setting('app.team_id', true),''));
~~~

Apply that exact predicate to `sf_event`, `sf_queue` and all `sf_state` buckets (commit, receipt, projection, lease, authority, clock, checkpoint, attempt, effect, orphan). It covers ledger, budget windows, directory and team-policy rows in projection buckets and dedicated tables. On organization-owned rows give `sf_app` a tenant-only SELECT policy and no write privileges. Give the separate `sf_org_writer` role tenant-scoped write policies with the appropriate USING and WITH CHECK clauses. Exercise that role only after the control plane authorizes the org action. Disallow overlapping permissive policies and app-accessible views without `security_invoker`. Check catalogs at boot against the declared table, partition, policy, privilege and view inventory. Refuse startup on missing or unexpected coverage. The migration owner alone may alter this layout. Application roles are non-owner NOSUPERUSER NOBYPASSRLS with narrow DML, no ownership membership, DDL, TRUNCATE, privileged functions or replication privileges. The dedicated lookup plane and deployment metadata are outside application RLS. The app credential is trusted to set these parameters and cannot be exposed to arbitrary SQL. [PostgreSQL row security](https://www.postgresql.org/docs/current/ddl-rowsecurity.html)

Use `pg_advisory_xact_lock($1::bigint)` with the first eight SHA-256 bytes of UTF-8 `tenantId + ":" + scope` interpreted as signed big-endian int64, bound as a decimal string. For engine serialization set `scope = canonical(["engine",teamId])`. Hash collisions only serialize unrelated transactions. Bind caches, notifications, cursor and job routing to the same namespace. Solo and peer select the existing SQLite or Postgres factory directly, with their existing schema, lock, queries and pool. Hosted mode requires explicit configuration.

#### Tenant state outside Postgres

Hosted composition replaces the local file adapters below. All hosted rows use team RLS and the given keys are prefixed by `(tenantId, teamId)` unless they already include it. Any process cache, callback, lock or live stream uses the same full key.

| Existing state | Hosted disposition |
| --- | --- |
| `people-outbox.json` | RLS outbox by notification ID, including attempts and dead letters. Claims use scoped leases. |
| `slack-links.json` | RLS pending challenges and active links by integration/workspace and challenge or user ID. Store challenge digests and redeem once. |
| `push-subscriptions.json` | RLS subscriptions by recipient and subscription ID. Resolve devices and endpoints in scope. |
| `check-publications.json` | RLS publish outbox and receipts by forge source and publication ID. |
| Broker `runs.json` | RLS registry by run and lease, with authority/expiry checks on every access. |
| Broker `replay.json` | RLS replay claims by credential and nonce, with atomic insert and expiry. |
| Intake cursors | RLS cursors by source and feed/partition, advanced with durable admission. |
| `AcceptedHead` | Existing RLS workflow state by run and ref, rebuilt from scoped history on adoption. |
| MCP session holds | RLS holds by session and run/lease. Live handles and close signals also carry full scope and authority. |
| In-memory join tokens in `packages/directory/src/nodes.ts` | RLS token digest and one-use state, bound to scope, epoch, purpose and expiry. |
| Effector serialization map | Key every in-process entry by `(tenantId, teamId, serializationKey)`. Use a scoped durable claim for exclusion across processes and restart. |

**Gate.** Run real Postgres property tests as deployed roles, interleaving tenants and sibling teams on a reused single connection and concurrent connections. Seed identical IDs in **every row of the disposition table**, then compare reads, claims, writes, replay/expiry, revocations, emitted markers and lock behavior against isolated histories. Cover restart and contention, rollback, retry, pagination, wrong-scope writes, missing context, and team-role writes to org rows. Check lookup role privilege and response shape, device-key reuse denial, fresh post-lock reads, and boot refusal on a missing policy, unprotected partition or unsafe view. Require zero foreign rows, mutations, markers or observable positions. Compare single-tenant schema and SQL traces to current fixtures.

### P3-31 · Object storage and key custody

~~~ts
type BlobTarget = { endpoint: string; region: string; bucket: string; prefix: string;
  authRef: string; expectedBucketOwner?: string;
  encryption: { mode: "bucket-default" | "AES256" } |
    { mode: "aws:kms"; kmsKeyId: string } }
interface HostedBlobStore extends BlobStore {
  remove(hash: Sha256): Promise<void> // internal fenced collector only
}
type Purpose = "vault" | "signing" | "integration" | "provider-account" | "relay"
type KeyContext = Readonly<{ tenantId: TenantId; teamId: string; purpose: Purpose;
  keyId: string; revision: number }>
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

Construct a `HostedBlobStore` per authorized team and approved bucket binding. Derive `BlobTarget.endpoint` from the pinned provider and region/account, using HTTPS on port 443 and path-style requests. Allow only `s3.<approved-region>.amazonaws.com` and `<32 lowercase hex account ID>.r2.cloudflarestorage.com`. Refuse custom hosts, IP literals, userinfo, path/query/fragment and redirects. Use standard fetch, Web Crypto and SigV4 with short-lived, prefix-limited credentials and signed headers.

Customer-owned buckets require an S3 role with a platform-generated per-tenant STS `ExternalId` enforced by its trust policy. Pin the AWS owner account at enrollment and sign `x-amz-expected-bucket-owner` on every bucket/object request. Refuse configurations or operations that cannot enforce both conditions. R2 is platform-owned only for the beta because its S3 API lacks the bucket-owner check. [S3 bucket owner condition](https://docs.aws.amazon.com/AmazonS3/latest/userguide/bucket-owner-condition.html) · [R2 compatibility](https://developers.cloudflare.com/r2/api/s3/api/)

Normalize and validate the configured prefix once. Append encoded tenant/team IDs and the validated lowercase digest hex. Apply ACL/reference visibility before any metadata or byte read. Stream access through authenticated factory routes and forbid presigned URLs to clients. Hash plaintext on put, derive its key and verify stored bytes by a verified read before registering the reference, including duplicate-object hits. Verify length and SHA-256 again on get before release. Use capability-tested bucket policy or signed SSE headers. Refuse an unsupported required KMS mode at enrollment. An ETag alone cannot prove the content digest. [BlobStore](../../packages/workflow/src/contract.ts)

Commit per-reference tombstones before GC. Serialize register, last-live/hold check and physical delete under the same scoped hash fence. Track retryable deletion to completion, including previous object versions in versioned buckets. Require customer lifecycle, permissions and retention settings compatible with the promised expiry before enabling deletion. Return reference-aware 410, concealed 404 or retryable missing-live failure as specified by [ADR-0023](0023-restricted-artifacts-retention-filtered-replicas.md).

For each new secret revision create a fresh 32-byte DEK, encrypt with AES-256-GCM, random 96-bit nonce, 128-bit tag and AAD = UTF-8 canonical JSON of the expected KeyContext. The key ID identifies the logical secret within tenant, team and purpose. Get the expected revision from the authoritative scoped revision pointer independently of the sealed envelope. Advance it monotonically with the record in one CAS transaction and retain a revision high-water mark across deletes. Bind the full context when wrapping the DEK and compare it with the envelope before decrypting. This prevents replaying an older envelope or substituting a sibling team's record. Map tenant and purpose to approved KEK versions server-side. Encrypt vault records, signing material, integration secrets and BYO account credentials before persistence. Plaintext keys live only in authorized control-plane operations. Persist binary fields as base64url. Blob encryption uses bucket policy or SSE and has no envelope-key purpose.

Provide AWS KMS HTTPS GenerateDataKey/Encrypt/Decrypt with encryption context, and Cloud KMS HTTPS encrypt/decrypt with additional authenticated data and a locally CSPRNG-generated DEK. Local dev/test uses a separate AES-256-GCM KEK and independent nonce per wrap. Rotate KEKs by wrapping the same DEK under the new version, verifying and compare-and-swapping the wrapper; concurrent secret revision wins. Retain old KEKs until active records and retained backups are accounted for. [Existing vault](../../packages/broker/src/encrypted-vault.ts)

**Gate.** Node/Bun SigV4 and envelope vectors, endpoint and redirect denial, wrong external ID/owner, customer-prefix denial, corrupted/new/duplicate blob reads, KMS outage, wrong tenant/team/purpose/key/revision, interrupted rotation and versioned deletion with concurrent holds. Require successful staging round trips on S3 and R2 and each advertised KMS before enabling its configuration.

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

Implement Vercel Sandbox as a second microVM driver behind the same create/list/capabilities and Sandbox lifecycle as E2B. The router intersects pinned runner requirements, network controls, region, tenant allowlist, account ownership, remaining budget and concurrency/seconds quotas. Reserve quota and persist one fenced placement per attempt atomically before create. Label provider resources with scope, lease, account and attempt. On ambiguous create, reconcile in that account before failover. Fail over only after confirming absence or destruction, to another eligible provider of the same cost origin. Cap TTL. The reaper acts only on persisted placements in its assigned scope, matching the recorded provider, account, lease, epoch and resource ID or unique create marker. Unknown resources go to operator review. Trigger cleanup at expiry, authority change and scoped admin revoke or forget, retaining a cleanup record until destruction or verified absence and settlement. Never reuse a live VM, image containing private bytes, token or writable cache across customers. [Provider contract](../../packages/sandbox/src/index.ts) · [E2B implementation](../../packages/sandbox/src/e2b.ts)

Customer workers connect out using the HTTPS worker control and streaming protocol. Redeem a one-use scoped enrollment for a device key and fixed pools/tags. Re-resolve tenant, team, device, lease, epoch, origin and stream grant before handover and on reconnect. Revoke at promotion, expiry and admin revoke/forget, and close existing streams. A customer provider account uses its own broker-held KMS credential, restricted quotas and usage dimension. Use only platform-configured provider API origins and refuse customer-supplied provider base URLs. Both BYO modes have zero platform compute fee. A failed BYO placement cannot authorize platform spend. [ADR-0022 §3](0022-review-previews-take-control-https-workers.md)

**Gate.** Both providers pass the same lifecycle, egress, destroy and usage suite. Simulate ambiguous create, quota races, provider outage and tenant/account collisions. Confirm one billed placement and zero cross-account fallback. Exercise outbound-only enrollment through push/report, revoke a live stream, and reject a sibling tenant's device or grant.

### P3-33 · Identity, project authorization and offline audit

~~~ts
type SsoIdentity = { kind: "oidc"; issuer: string; sub: string } |
  { kind: "saml"; issuer: string; spEntityId: string; subject:
    { kind: "nameId"; format: "persistent"; value: string } |
    { kind: "attribute"; name: string; value: string } }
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

Resolve a preconfigured tenant connection at login start. OIDC uses authorization code, S256 PKCE, single-use state and nonce, exact redirect, pinned issuer discovery and JWKS. Verify allowlisted algorithm, signature, issuer, audience/authorized party, nonce and validity before mapping (iss, sub). Pin the signed Google Workspace `hd` or Entra directory `tid` to the configured domain or tenant for shared-issuer logins. Refuse absent or mismatched claims and validate the issuer against the pinned tenant where the provider uses tenant-specific issuer templates. [Google OIDC](https://developers.google.com/identity/openid-connect/openid-connect) · [Microsoft Entra claims validation](https://learn.microsoft.com/en-us/entra/identity-platform/claims-validation)

SAML uses a maintained XML signature verifier with pinned IdP metadata/certificates. Accept only SP-initiated responses matching the live login transaction. Disable DTDs and external references and reject duplicate IDs, ambiguous claims and XML comments within NameID or attribute elements before processing them. Verify and extract from the exact same parsed DOM and signed assertion node. Check issuer, SP audience, destination, recipient, time, signed InResponseTo and single-use request/assertion IDs. Each connection pins one subject selector, either persistent scoped NameID or an exact single-valued attribute with a directory-guaranteed immutable, non-reassignable value. Email is never a subject selector. A selector change requires relinking. Persist no tokens or assertions in the directory.

Bind unique stable subjects within the tenant and connection trust domain. Link an unbound SSO subject to an existing directory user only through a single-use linking transaction that proves both the existing authenticated session and a fresh SSO login. Bind both proofs to the same scope, user, connection and login transaction. Email and display name cannot link users. JIT provision viewers only within the configured admission scope. If both proofs already resolve to different users, require an explicit, journaled merge by an authorized administrator with evidence for both identities. A merge preserves historical IDs and bindings as aliases for exclusions, revokes old sessions, and recomputes grants without implicitly combining privileges.

Map allowlisted claims/groups to explicit scoped grants with provenance and expiry. Group-derived `approver`, `maintainer` and `admin` grants stay inactive for actions on a change until the canonical user has a current proven identity on that change's configured forge and origin. Resolve forge authors and contributors and all SSO, forge, device and MCP actors to canonical users and historical aliases before exclusion, quorum and final apply. A separate JIT viewer cannot qualify using an already bound forge account. Tenant administration requires an explicit org grant. Maintain project/team parent uniqueness, reject cross-tenant references and apply ancestor grants only to descendants. Construct the DirectoryView for the target scope from active grants and membership, enforcing restricted reads and team-policy floors. [Directory view](../../packages/directory/src/view.ts) · [ADR-0019](0019-team-policy-budgets.md)

SSO-sourced grants expire at the earlier of proof expiry or 15 minutes after the last successful authoritative group and account-status check. Enforce that upper bound at action time across web sessions, forge callbacks, devices and MCP, including approval rechecks before apply and ongoing privileged streams. Keep admin grants separately sourced and honor disabled users. Refresh with a new authoritative check. Remove revoked grants and invalidate derived capabilities on a known change. Stale or unavailable proof fails closed when the deadline passes.

Record org hierarchy, grant and control-plane actions in a separate tenant-scoped org journal. Each entry chains to its predecessor and records actor, action, reason, affected scopes and revision. Sign its tip, count and body digest under a distinct org audit domain and publish the anchor independently using the same custody policy as the team audit below. Persist org grant changes and the affected-team fanout in the org transaction. In each affected team, materialize changes as versioned directory events tied to the org journal ref and revision, using a durable idempotent fanout. Block authorization through affected org grants until the team projection reaches the authoritative revision. Replay consumes the team events, preserving historical decisions without consulting current org state.

~~~ts
type AuditAnchor = TeamScope & { version: 1; tip: CommitRef; count: number;
  bodySha256: Sha256; keyId: string; issuedAt: string }
type AuditLine = { kind: "commit"; commit: LogCommit } |
  { kind: "anchor"; anchor: AuditAnchor; ed25519: string }
~~~

GET /api/v0/audit/export and `factory audit export` capture one complete team history through a fixed tip. Require explicit team-wide audit-export and restricted-history authority, log the export request and recheck on download. Emit canonical UTF-8 JSONL in commit order, LF after every record. Hash all commit lines including their LFs. Sign domain-separated bytes `UTF8("agentrail/audit/v1\n" + canonical(anchor))` with a scoped team audit key and append one final anchor line. Publish the signed tip independently to customer-controlled append-only storage. Offline verification pins the public key/version from a separate trust channel, checks expected scope and independent checkpoint, signature, count and byte digest, then validates genesis, baseline, ordering and every cross-writer transition through the named tip. An old valid bundle proves its historical cut. Freshness requires an expected checkpoint. Full commits may contain restricted history, so project viewers cannot request a redacted stream under this format.

**Gate.** OIDC and SAML fixtures demonstrate stable bindings, dual-proof linking, refused duplicate linking, admin-only merges, viewer-only JIT, role removal, disabled-user refusal and sibling-project denial. An author already bound by forge identity logs in through SSO with an approver group and must be refused a vote on their own change, both before linking and after resolving to the canonical author. Exercise expiry and revocation through forge, device and MCP paths, and replay org grant changes into each affected team after interrupted fanout. Reject replay, wrong issuer/audience/`hd`/`tid`, unsolicited SAML, commented fields, wrong XML signature target and unsigned claims. With pinned public keys and networking disabled, verify the chained org log and a multi-epoch team bundle and reject altered, reordered, truncated, foreign or stale-at-checkpoint exports.

### P3-34 · Webhook ingress and optional ARR

~~~ts
type RelayPacket = { v: 1; endpointId: string; deliveryId: number } & (
  { mode: "hosted"; keyRevision: number; nonce: Uint8Array; ciphertextAndTag: Uint8Array } |
  { mode: "customer"; uploadId: string; recipientKeyId: string;
    hpkeCiphertext: Uint8Array; encapsulatedKey: Uint8Array })
interface HostedResources {
  client(scope: TeamScope, catalogId: string): ArrClient
}
~~~

Provision a distinct opaque endpoint and pull key per scoped source. Resolve scope before storage, rate limiting, sequence allocation, loss accounting or delivery. Reject token-auth sources, including GitLab, at hosted relay registration in either mode. Serve those sources through direct verified TLS at the coordinator. The spool assigns its endpoint sequence `seq` as `RelayPacket.deliveryId` in the append transaction. The provider's redelivery identity remains an intake concern. Hosted mode terminates TLS and seals the exact request body and verification headers before committing the append. Use a short-lived per-endpoint DEK with a wrapped revision and bind version, scope, endpoint, key revision and sequence in the AES-GCM AAD. Use a unique nonce per encryption under that key, including aborted appends, with bounded key lifetime and encryption count. Rotate before either bound and retain wrapped old revisions only while packets need them. Decrypt only for authorized delivery, suppress payload/header logging and enforce bounded per-endpoint bytes and TTL. The coordinator verifies provider proof and durably records admission before the signed pull acknowledgement advances. Keep nonce, query, body digest, sequence and loss semantics from [ADR-0017](0017-webhook-relay.md) and the [relay storage interface](../../packages/relay/src/storage.ts).

Customer-controlled ingress requires a customer-run coordinator. Point the webhook at the customer's TLS receiver. That receiver encrypts the original signed bytes and verification headers to the pinned coordinator public key (HPKE base mode, X25519/HKDF-SHA256/AES-256-GCM), binding version, tenant/team, endpoint, receiver-generated upload ID and recipient key ID as canonical AAD. Authenticate the uploading receiver with an enrolled per-endpoint signing key and assign the outer spool sequence after upload verification. The platform spools and forwards ciphertext only in this mode. The customer holds the recipient private keys and retains prior keys until the queue drains. For a hosted team the platform operates the coordinator and holds its recipient key. In either mode a compromised relay can delay or drop deliveries.

ARR is opt-in per tenant following design-partner demand. Authorize the private catalog on lock, export, search, skill/pack fetch and cache hit. Bind broker credentials and mirror keys to that catalog and tenant/team. Resolve immutable releases, compare export and server locks, recompute component and factory digests, require the profile/pack lock pin before materializing. Default git catalogs remain available. [ADR-0003](0003-arr.md) · [Existing ARR client](../../packages/resources/src/arr.ts)

**Gate.** Restart the hosted relay with a backlog spanning key revisions, inspect persisted bytes and logs for plaintext markers, and prove only the customer key recovers a customer-ingress packet for a customer-run coordinator. Verify original provider signatures after forwarding. Reject token-auth registration, sequence/endpoint/key swaps, replayed acknowledgements and foreign pulls. ARR rollout additionally requires a design partner and private-catalog isolation and digest-drift tests.

### P3-35 · Portable, lossless migration

~~~ts
type Inventory = { count: number; digest: Sha256 }
type Parity = Record<"commits" | "events" | "receipts" | "queues" | "blobs", Inventory>
type ExportManifest = { format: "agentrail/export/1"; schemaVersion: number;
  sourceTeam: string; authority: CoordinatorAuthority; tip: CommitRef; baseline: Baseline;
  targetInstallationKey: string;
  contents: Parity; blobs: { hash: Sha256; sizeBytes: number }[] }
type ImportReport = { manifestDigest: Sha256; target: TeamScope; adopted: CommitRef;
  promotionTip: CommitRef; source: Parity; restored: Parity; verified: true }
~~~

Portable migration uses planned handoff. Provision the empty destination as the one authorized standby and reserve its exact installation public key and writer for the next epoch via the durable handoff operation. The target proves possession of the private key, which stays local to that installation and scope. An old solo store completes the legacy journal migration before handoff. Bring the standby to final readiness at the frozen checkpoint, including baseline and live and execution-held bytes. Populate its private staging area from the source snapshot and verified tail or use the ADR-0021 standby sync path. Readiness data stays outside the serving store. Follow ADR-0021 for admission stop, drain, capability revocation and readiness. Append `retire` naming that exact successor and persist `retired` in the same transaction. Retirement survives restart. Only the pre-retire phase permits cancellation. A lost target after retirement follows the separate ADR-0021 recovery runbook. [ADR-0021](0021-coordinator-promotion-recovery-backup.md)

`factory export <dir>` requires full-history authority and reads only the immutable cut of that retired coordinator. Refuse active, recovering, replica or filtered stores and any unreplayed quarantined tombstones. Require the last commit to be the durable `retire` and copy its reserved `targetInstallationKey` into the manifest. Reuse the consistent snapshot and GC pin barrier across live **and execution-held** hashes. Capture the complete journal, including legacy commits and the verified start baseline. Publish a private portable directory with canonical `manifest.json`, `manifest.sha256`, `commits.jsonl` (one complete canonical LogCommit plus LF in chain order) and `blobs/<64 lowercase hex>` (verified plaintext bytes, one per hash). Events, command receipts, ordered queue changes, including attempts/finish/fail, and authority transitions travel inside commits. Cross-check replay against the snapshot's actual event, receipt and queue inventories before export. Retain tombstones and approvals even after bytes expire. Refuse missing required blobs. Stage, verify, fsync and atomically publish. Transfer restricted bundles over an authenticated confidential channel with an independently pinned manifest digest. [ADR-0023](0023-restricted-artifacts-retention-filtered-replicas.md)

For parity hash canonical JSONL inventories with one LF per row. Commits use journal order, events use journal then event order, receipts sort by key, materialized queues by (kind,key), blobs by hash, all string sorts by UTF-8 bytes. Include full receipt and queue values at the cut (including order, attempts and completion state), and hash/verified byte length per blob. Compare actual bytes to each blob hash. Counts alone cannot detect replacement. Installation keys, credentials, live sessions and machine-local notification files are outside the portable authority defined in ADR-0021.

`factory import <dir> --into <target>` accepts only the reserved installation and scope, using a new peer store or an unpublished hosted team. Require the local bound key and proof of possession to match both the manifest and the verified retire successor. Verify the named writer, next epoch and exact retire tip from the chain. Reject mismatches before publication, even if the target has an empty store and the same team ID. Reject unsafe paths, symlinks, undeclared or duplicate files, oversized input, unknown versions and duplicate logical rows. In private staging, validate the trusted digest, recompute the whole chain and authority lineage from genesis, verify the baseline, derive the exact required blob set independently and verify every file. Replay into typed store transactions and write only outer tenant/team columns from the authorized target. Keep original envelopes, IDs, approved digests and commit bytes intact. Preserve/revoke imported identities according to explicit target enrollment before authorizing users or workers. Resolve target project bindings and install target-owned secrets out of band.

Use an owner-only staging directory for a peer. In hosted mode the migration owner precreates team-RLS staging tables keyed by target scope and import operation. Stage any object bytes under an isolated target-scope/import prefix. Use typed DML under `sf_app`, with no per-import schema, database creation or DDL. Normal readers and workers cannot see unpublished teams or staging objects. Make verified bytes available at their final private prefix before atomically selecting the validated rows and promoting under the per-team lock. A durable import operation tracks staged and copied bytes for crash recovery and cleanup.

At the same cut, reread target rows and bytes and compare all five inventories. Abort on any difference. Atomically install the adopted cut with the reserved epoch/writer/key, incremented lease generation, and first promotion commit `how: "handoff"` adopting the exact retire tip. Keep a durable serving barrier after promotion. Replay known quarantined tombstones before cutover, refuse reads of retention-lapsed references even before tombstones commit, and complete a retention sweep before opening any reads. Reconcile unresolved effects and target grants before enabling execution. Record the promotion tip and sign the canonical parity report with the target audit/installation key. Promotion and sweep metadata are post-cut and excluded from parity. Retry by (target scope, target key, manifest digest), returning the same promotion/report after publication.

The cutover runbook must treat bundles as restricted data, delete scope-bound staging bundles and temporary copies after successful publication or terminal abandonment, and reconcile interrupted cleanup. Verify target promotion, parity, retention and effect reconciliation before repointing clients. Confirm the target serves and the retired source stays fenced before decommissioning. Destroy retired source state, credentials and leftover transfer copies after successful cutover and after satisfying applicable retention and legal holds. Preserve the minimal non-secret retirement and promotion record for audit. [Backup runbook](../runbooks/backups.md)

**Gate.** Migrate SQLite solo → Postgres peer → hosted and hosted → fresh SQLite peer with multi-epoch history, held blobs, tombstones, completed/pending queue work and identical IDs in a neighboring tenant. Require 100% parity at the retire tip and a valid handoff successor. Import the same bundle into two installations. The reserved target succeeds and the second MUST refuse, including with the same team ID and when racing the intended target. Crash either side of retire and publish, retry and verify one successor, zero pre-cutover effects and an intact serving barrier. Refuse tampering, missing holds, nonempty destinations, invalid source roles and unreplayed quarantined tombstones. Exercise retention-lapsed read denial, sweep before read enablement and scoped staging cleanup on success and abandonment.

### P3-36 · GitLab and Bitbucket Cloud

~~~ts
type ChangeKey = { repoId: string; number: number }
type AdditionalForgeIdentity =
  { kind: "gitlab"; origin: string; userId: string } |
  { kind: "bitbucket"; accountUuid: string }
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
  readonly guarantees: Readonly<Record<ForgeWrite["op"], EffectGuarantee>>
  poll(cursor?: string): Promise<{ observations: IntakeObservation[]; next?: string }>
  read(change: ChangeKey): Promise<ForgeChange>
  reviews(change: ChangeKey, cursor?: string): Promise<{ observations: IntakeObservation[]; next?: string }>
  apply(request: ForgeWrite): Promise<ForgeOutcome>
  reconcile(request: ForgeWrite): Promise<ForgeOutcome>
}
~~~

Construct each adapter with a tenant/team/project, source, canonical forge origin, immutable provider repository ID and broker credential. Pin paginated reads to this binding. Feed webhook and poll observations into the same durable admission, deduping equivalent provider object revisions. Extend intake's existing proof union with `auth: "token"` for GitLab's bearer-secret webhook on direct verified coordinator TLS. Compare the configured X-Gitlab-Token in constant time and strip it from logs. This bearer authenticates the sender and requires reading back MR/review state from the bound repo before acting because it supplies no independent body signature. Bitbucket verifies X-Hub-Signature HMAC-SHA256 over untouched bytes before parse. For both, enforce source-specific secrets, durable redelivery keys and repo matching. Treat comments as untrusted intake.

Add directory variants `gitlab: { origin, userId }` and `bitbucket: { accountUuid }`. Project them to `user:gitlab/<origin>/<userId>` and `user:bitbucket/<accountUuid>`, with the canonical origin encoded as one unambiguous path component and provider IDs canonicalized. The GitLab origin is the configured normalized HTTPS origin. No non-GitHub identity enters the bare GitHub login namespace. Directory `initialize` can use a verified stable GitLab or Bitbucket owner identity through the existing trusted owner bootstrap. Use provider login proof bound to the configured origin/account and journal the initial binding. Keep the legacy GitHub path.

Resolve authors, pushers and reviewers using provider-scoped stable IDs. Make `DirectoryView.expand` and CODEOWNERS resolution use the change's forge, origin and immutable repository from server context. Resolve provider handles and groups in that namespace to stable directory mappings, including historical aliases for exclusions. Provider-specific CODEOWNERS syntax requires explicit support and ambiguous or unsupported ownership fails closed. Stable policy refs use the namespaced user IDs. Keep bare login fallback only for GitHub context. If provenance for contributors comes from a factory-only source branch, require provider write restrictions and the recorded accepted head and authenticated push/control history. Otherwise any unmapped committer email enters the unconditional contributor set as unresolved. Hold approval and apply while an unknown contributor could be the voter. Never infer identity from email text. [ADR-0022 contributor exclusion](0022-review-previews-take-control-https-workers.md)

| Surface | GitLab | Bitbucket Cloud |
| --- | --- | --- |
| Intake and change read | MR, note and pipeline events, poll project MRs by stable project ID and IID | PR and comment events, poll workspace/repository UUID and PR ID |
| Checks and reviews | Commit statuses, pipelines, paged discussions/notes and approvals | Commit build statuses, PR comments, participants/approvals and activity |

Both merge adapters recheck the bound repo/change, open state, approved head and base SHA/ref, separation of duties, protected target, required checks and no outstanding auto-merge before submitting. Any movement observed before submission requires a new approval. Bind the approved head and the intended base branch through the provider's protection or disable automation.

- **GitLab.** Submit the MR merge with `sha` equal to the approved source SHA. Require the project to use fast-forward-only, with protected destination and required checks. Disable auto-rebase, squash and deferred merge. Verify the fast-forward lands the approved SHA. [GitLab MR API](https://docs.gitlab.com/api/merge_requests/) · [GitLab merge methods](https://docs.gitlab.com/user/project/merge_requests/methods/)
- **Bitbucket Cloud.** Require an immutable factory-only source branch in the bound repo, with enforced write, force-push and delete restrictions against other actors, and persist a fence against factory updates until the outcome is known. Freshly read the source and destination on the exact PR, then request fast-forward merge on that PR with server-enforced destination restrictions/checks. Disable automated merge if restrictions, strategy or resolved PR binding cannot be enforced. [Bitbucket PR API](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-pullrequests/) · [Bitbucket branch restrictions](https://developer.atlassian.com/cloud/bitbucket/rest/api-group-branch-restrictions/)

Both beta profiles have the existing GitHub base-race boundary. They re-read the base just before submission and protect fast-forward eligibility. The endpoints lack an atomic expected-base SHA, so a concurrent base advance that still permits a fast-forward can land the same approved head. Declare this parity in provider capability/configuration and audit. Disable automation for policies requiring exact base equality at mutation unless the destination is provider-fenced against concurrent changes. An incompatible base advance must fail. [Existing merge effector](../../packages/effectors/src/merge.ts)

| Operation | GitLab `EffectGuarantee` | Bitbucket Cloud `EffectGuarantee` |
| --- | --- | --- |
| `status` on exact commit | `lookup` via persisted effect marker, SHA, ref and pipeline | `idempotent` via PUT on exact commit and deterministic build status key |
| `comment` | `lookup` via marked MR note | `lookup` via marked PR comment |
| `merge` | `idempotent` via expected SHA and the single MR merge transition | `idempotent` via fenced immutable source and the single PR merge transition |
| `revert` preparation | `lookup` via marked inverse MR | `lookup` via marked inverse PR |

Persist operation receipts and deterministic status keys or markers. Reconcile merge against the same provider change, target ref, approved head and landed result. Never substitute a new MR/PR for a retry. Hold ambiguous outcomes according to ADR-0018 before any retry. The revert operation pins the original merge and inverse diff and prepares a reviewable change. Landing the inverse requires a fresh approval and the idempotent merge effector. Only `idempotent` effectors may require approval under ADR-0018 rule 6. [ADR-0018](0018-coordinator-authority.md) · [Intake proof contract](../../packages/intake/src/contract.ts)

**Gate.** Run sanitized recorded request/response fixtures on both runtimes through each provider's webhook, polling, pagination, MR/PR reading, statuses, approvals, comments, merge, revert and reconcile paths. Cover GitLab and Bitbucket owner bootstrap, identical handles across origins, forge-aware CODEOWNERS, contributor exclusion and unmapped committers. Include observed head/base movement, the residual compatible base race, denied source edits, spoofed repo, duplicate delivery, pending pipeline and ambiguous success. Prove one landing across merge retries and zero merge writes when approval or a required precondition is missing. Exercise lookup waits and ambiguous outcome holds for the other operations. Capture pinned permissively licensed attribution in [THIRD_PARTY.md](../../THIRD_PARTY.md) for any copied T3 code.

### P3-37 · Metering and operations

~~~ts
type Decimal = string // canonical base-10 fixed-point, never binary floating point
type MeterCompute = { kind: "compute"; provider: string; accountRef: string;
  seconds: Decimal; providerUsd: Decimal } & (
  { computeOrigin: "hosted"; platformFeeUsd: Decimal; billedUsd: Decimal } |
  { computeOrigin: "byo"; platformFeeUsd?: never; billedUsd?: never })
type MeterRow = TeamScope & { orgId: string; projectId: string; id: string; at: string;
  sourceRef: string; corrects?: string } & (
  { kind: "model"; provider: string; model: string; tokens: Record<string, number>;
    keyOrigin: "platform" | "byo"; accountRef: string; priceTableVersion: string;
    providerUsd: Decimal; billedUsd: Decimal } |
  MeterCompute |
  { kind: "storage"; bucketOrigin: "platform" | "customer"; bytesDelta: string;
    objectRef: string; billedUsd: Decimal })
interface BillingSink {
  submit(row: MeterRow, idempotencyKey: string): Promise<{ receipt: string }>
  lookup(idempotencyKey: string): Promise<
    { state: "found"; receipt: string } | { state: "absent" | "unknown" }>
}
~~~

Append immutable usage facts and an export outbox in the same team transaction. Derive IDs from source account, provider usage ID or fenced allocation interval, and metric. Duplicate identical facts are no-ops and conflicting facts require reconciliation. Retain attribution at use time, including a named shared-storage project for shared bytes. Quota and budget estimates govern admission and stay out of invoices. [Budget deltas](../../packages/budgets/src/spend.ts) · [Incremental ledger](../../packages/ledger/src/incremental.ts)

Only the platform model proxy produces model usage facts. Meter provider-reported input/output/cache token classes at the request boundary and derive `keyOrigin` and opaque `accountRef` from the credential actually selected. Harness or BYO-worker `Usage` is diagnostic and cannot create or correct billing rows. Direct BYO requests outside the proxy generate no platform model rows. Record the immutable `priceTableVersion` used for rating, keep unresolved prices pending, and reconcile provider cost against authoritative statements. Bill platform-key requests at settled `providerUsd` and customer-key requests at `billedUsd: 0`.

Apply request-specific credits or discounts directly to the matching usage. Allocate shared adjustments within the eligible provider account, billing period and product scope in proportion to pre-adjustment eligible charges. Use fixed-point arithmetic and distribute rounding residuals by largest remainder with stable scoped meter-ID tie breaks. Hold unattributable adjustments for reconciliation. Post signed decimal deltas referencing the original rows and upstream adjustments, preserving original account, project and price table attribution and the zero-billed rule for BYO keys.

Meter hosted compute over confirmed allocation-to-release intervals, with provider cost and the agreed fee separate. BYO workers/accounts record seconds and omit both fee and billed fields. Enforce that structurally in the type and with a DB CHECK requiring both columns NULL for BYO compute and both present for hosted compute. Scope physical storage increments/decrements to verified creation/final deletion, charge duplicate references once per stored object, and integrate bytes over UTC billing intervals. Customer-bucket rows have `billedUsd: 0`. Enforce zero billed USD for BYO model and customer-bucket rows, including adjustments.

Use `tenantId/teamId/id` as the sink idempotency key, with unambiguous component encoding. Checkpoint only acknowledged rows. Before a late retry, look up the exact key in the sink's durable receipt history. Reuse any existing receipt, retry with the same key only on authoritative absence, and hold unknown outcomes for reconciliation. If the sink retention window cannot establish absence, require independent settlement evidence before resubmission. Re-imported historical rows preserve source billing identity and never enter the destination billing outbox. Reconcile invoice totals and usage daily against upstream statements and physical inventory.

**Proposed beta objectives.** Over rolling 30-day windows, 99.9% of valid authenticated control-plane requests succeed (5xx and service timeouts fail), 99% of eligible worker claims with free matching capacity receive a lease within 5 s, and 99% of accepted relay deliveries reach an online healthy coordinator within 60 s. Measure from edge receipt/eligibility to durable result. Count dependency outages and publish exclusions and denominators. Report insufficient samples as unknown. Public GET /status returns only component state, observation time and affected region. Publish an independently hosted status page. Keep tenant impact, queue depths and signed incident records on authenticated operator routes.

**Gate.** Crash/replay the billing outbox across tenants and sibling teams with the same meter IDs. Test late retry lookup, rejection of fee-bearing BYO writes, proxy-only attribution, zero-billed BYO keys and customer storage, duplicate objects and allocation of late credits and discounts. Reconcile a closed period to provider statements with zero unexplained USD difference. Under [docs/runbooks](../runbooks/) ship owners, alert thresholds, containment, recovery, integrity checks and customer notification procedures for RLS disclosure, key loss/rotation, provider outage, relay backlog, billing divergence and fenced restore. Rehearse each with recorded detection/recovery times. Publish SLO queries, synthetic probes and error-budget alerts before pilot. External penetration-test readiness requires authorized scope and contacts, two isolated test tenants, role/device matrix, data-flow and key inventory, audit evidence, disclosure channel, remediation owner and independent retest. Release requires the external assessment and remediation/retest of blocking findings.

## Contracts

| Surface | Implementation delta |
| --- | --- |
| Store and hosted auth | Add `TeamScope`, scoped transactions, narrow pre-scope lookup, scope-unique placements and credentials, RLS state adapters and version-4 provisioning. |
| Storage and KMS | Add hosted `BlobTarget`, `HostedBlobStore`, revision-bound `KeyContext`, `KmsProvider` and sealed records. Preserve the base `BlobStore` API. |
| Workers and broker | Add scoped placement/router and capability fences to hosted composition. Reuse `SandboxProvider` and existing worker protocol semantics. |
| Directory and approval | Add versioned SSO, GitLab and Bitbucket bindings and proof values, non-GitHub initialization, link/merge and org grant events, and forge-aware expansion and contributor exclusions. Extend generated schemas and readers before enabling writers. |
| Audit | Add org journal and independent anchors, team audit export/verification and scoped API/CLI authorization. |
| Relay and resources | Add scoped relay registration/storage and `RelayPacket` key/sequence binding. Preserve ADR-0017 pull and acknowledgement semantics. Scope the optional `ArrClient` factory by catalog and team. |
| Export/import | Add `ExportManifest` and signed `ImportReport`, target-key proof and scoped staging/barrier records. Reuse ADR-0021 retire/promote commits and preserve `LogCommit` bytes. |
| Intake and effectors | Add the token-auth intake proof variant, forge change/write/outcome adapters and provider guarantee declarations under existing `EffectGuarantee`. |
| Metering | Add scoped `MeterRow`, sink submit/lookup, stable receipt keys, immutable price/correction attribution and DB billing constraints. |

## Consequences and rollout

Implement hosted adapters behind explicit deployment selection after Wave 0 live gates and Wave 1 scaling work. Land isolation and key custody before enrolling tenants. Ship readers for additive identity and intake proof variants before writers. Prove the Wave 2 recovery, restricted-artifact and HTTPS worker gates before enabling dependent capabilities. Each task's gate is a release condition for that capability. ARR can remain disabled. The Wave 3 exit additionally requires ten hosted/hybrid teams, one peer migration with full-history parity, and a passed external penetration test. [Phase 3 exit criteria](../phase-3/plan.md)

## Not verified and open questions

This record is a design review. RLS properties, cloud feature parity, customer key permissions, forge mutation preconditions, billing reconciliation, SLO performance and independent security findings require implementation and deployment evidence. Confirm customer retention terms, provider/region eligibility, the audit checkpoint custodian and pilot demand for private ARR before enabling the respective configurations.

**GO WITH CONDITIONS** for implementing P3-30 through P3-37 after the plan prerequisites. **NO-GO** for hosted beta exit until the task gates and Wave 3 exit evidence above are met.
