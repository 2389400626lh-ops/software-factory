# ADR-0027: Phase 5 scale and enterprise

- **Status:** accepted: go with conditions (P5-R0r GO on `ca6a039e`)
- **Date:** 2026-12-05
- **Task:** P5-D27 · **Author:** Codex, gpt-6.2-astra
- **Plan sections:** [Architecture plan](../architecture-plan.md) §§5.2–5.3, 5.6, 5.9, 6 and 9 (Phase 5)

## Question

How can a hosted installation distribute work across cells, execute native builds and honor enterprise identity and placement policy while a solo installation still runs from a local SQLite database and a human still approves the exact change applied?

## Options considered

| Option | For | Against |
| --- | --- | --- |
| Scale the existing HTTPS workers and polling alone | Small operational surface, already works offline | Each deployment must build its own burst buffering, regional routing and warm capacity management |
| Move the event log, workflow state and authority into mandatory hosted services | One hosted deployment shape | Changes recovery and approval semantics, makes local operation depend on external infrastructure |
| Add selectable adapters around one fenced coordinator per team | Local and hosted runs share receipts, approval checks and replay semantics | Operators must qualify each combination of runtime, storage and region and reconcile ambiguous external effects |

## Evidence

Inspection at commit `0362c6a` establishes the starting contracts. These observations are reproducible from the repository root.

| Inspect | Finding |
| --- | --- |
| `rg -e TransportKind -e PeerTransport -e WORKER_ROUTES packages/sync/src/contract.ts` | The transport union has three members (Unix, tailnet, HTTPS). Workers already have a claim/report protocol. |
| `rg -e 'interface Orchestrator' -e 'interface Coordinator' -e 'interface WorkerService' packages/workflow/src/contract.ts` | Coordinator and worker interfaces exist. The four orchestration operations are a design seam in §5.2. |
| `rg -e sandboxConformance -e capabilityChecks packages/sandbox/src/testkit.ts` | The kit requires checks for advertised capabilities. E2B and Vercel providers and the hosted pool router provide precedents. |
| `rg -e ForgeAdapter -e EffectGuarantee packages/forges/src/contract.ts` | The provider boundary covers change reads, reviews, status and effects. Existing GitLab and Bitbucket bindings include origin and repository identity. |
| `rg -e Notifier -e NotificationTransport packages/notify/src/contract.ts` | Web Push, APNs and FCM have delivery adapters. Slack interactive approvals live separately under packages/slack. |
| `rg -e DirectoryView -e OrgHierarchy packages/directory/src/{view,org}.ts` | SSO identity linking and scoped roles already feed authorization. ADR-0024 binds each hosted transaction to authenticated tenant and team, with FORCE RLS and separate pre-scope routing. |

ADR-0019 pins ordinary policy at run creation and reserves budget until final settlement. Its open question concerns emergency withdrawal during execution. ADR-0018 supplies the receipt and authority rules for an external effect whose reply was lost. [Team policy](0019-team-policy-budgets.md) · [Coordinator authority](0018-coordinator-authority.md) · [Hosted beta](0024-hosted-beta-architecture.md)

## Decision

**GO WITH CONDITIONS.** Implement the following as opt-in capabilities. The default interpreter, store and worker protocol remain usable on a disconnected laptop. An installation may enable an adapter only for a scope that passes its placement, authorization and conformance checks.

### NATS JetStream transport

Add `@agentrail/transport-nats` as an optional publisher/notifier behind the existing outbox. JetStream carries only committed-event and dispatch wake-ups. `TransportKind` in `packages/sync/src/contract.ts` does not gain `"nats"`. All network commands, worker claims and reports use the authenticated sync/worker HTTPS routes. The coordinator never accepts approval, decision or withdrawal commands over the bus. A notice prompts a scoped log read or a fenced HTTPS claim. It conveys no authority.

Use a TLS-protected account per tenant and credentials per service role, with operator/account JWTs and NKey challenge authentication. Construct subjects from provisioned single-token IDs, e.g. `sf.<cell>.<tenant>.<team>.dispatch.<pool>`. Limit publish/subscribe, inbox, durable-consumer and management rights by role. Rotate keys and disconnect revoked clients. Tenant accounts prohibit cross-cell stream sources and mirrors.

Publish after commit with a stable `Nats-Msg-Id` for deduplication and configure streams with `discard: new`. Retain pending outbox entries on refusal. Bound batch size, bytes, pending ACKs and outstanding claims per team. Quarantine poison notices in-cell and alert on oldest pending age. ACK after durable cursor advancement or a completed claim check. On duplicate or missing notices, consumers reconcile against the verified log cursor and current lease state.

Solo uses local SQLite directly. Peers sync over direct HTTPS. Hosted consumers also poll over HTTPS when the broker is unavailable. Broker saturation or loss may delay a wake-up, but cannot grant authority, lose committed work or change placement.

### Kubernetes agent-sandbox warm pools

Implement `KubernetesSandboxProvider` against the portable lifecycle and run `sandboxConformance` for every enabled capability. Use agent-sandbox templates and claims for clean, prestarted pods. Reserve one claim per fenced attempt with quota, TTL, stable allocation ID and a reconciler for ambiguous creates and orphan volumes. Warm stock is per-cell and tenant-neutral until claimed. It contains only approved immutable base images. Destroy claimed pods and writable layers on release. Do not return used pods to stock.

Enforce attested gVisor or Kata RuntimeClass with an in-cluster `ValidatingAdmissionPolicy` and require a policy-enforcing CNI. Disable service-account automount, host mounts, privileged containers and shared process namespaces. Workload pods hold zero credentials, including in sidecars. Any same-pod forwarder only forwards bytes. NetworkPolicy denies all ingress and egress except outbound to the out-of-pod relay Service on its designated port. Supply its ClusterIP directly and deny port 53 entirely (TCP and UDP).

Run the relay per node or per cell in a separate trust domain. The reconciler binds the observed source pod UID or IP to a live claim and lease, with CNI anti-spoofing. Invalidate that binding before address reuse. On each request the relay checks the binding and current lease before attaching scoped git/model/MCP grants. Upstream credentials stay at the coordinator. P5-02 must seed a canary credential in the relay and prove it is unreachable from the workload filesystem, environment, `/proc` and loopback ports. [Sandbox egress](0011-sandbox-egress.md) · [Coordinator and workers](0014-coordinator-workers.md)

Quiesce the workspace before creating an encrypted, tenant/team/cell-bound snapshot. Fork into an independent CoW volume per claim. Exclude sidecar memory, credentials and runtime mounts. Deny restore on owner, region, digest or image-policy mismatch. Advertise snapshot/fork only on a storage driver that passes isolation, parent deletion, crash cleanup and independent-write tests.

### macOS and Windows workers

Place outbound-only native workers by explicit OS, architecture, isolation level and capacity. Attach disposable macOS Virtualization.framework guests only to a host-side gateway via virtio-vsock, with no NAT attachment. Dedicated-account macOS execution is a distinct lower isolation tier comparable to `direct`. It is off by default, prohibited for hosted multi-tenant work, and available for trusted single-tenant jobs only after qualification proves per-UID egress denial with a pf anchor or Network Extension.

Hyper-V guests use only an internal switch or HvSocket to the host gateway. WSL2 admits one tenant per Windows host account at a time. Disable mirrored networking, localhost forwarding, host interop, drive mounts and inherited environment. Enforce gateway-only egress at the host and shut down the shared utility VM between jobs. Job Objects own the process tree and enforce teardown and limits. A Job Object alone cannot isolate mutually untrusted tenants.

Stage archives using canonical relative slash paths. Reject absolute, drive-relative, UNC, reserved device, traversal and alternate stream names, case/Unicode collisions, symlinks or reparse points that escape the root. Check at extraction and open time. Construct an allowlisted environment in the guest and verify with fake host-secret canaries across env, files, credential helpers and agent sockets. Run spawn/kill-tree, quota, timeout, path, archive, egress and teardown conformance on both operating systems. Unsupported isolation fails before a claim consumes work.

### Enterprise forges and collaboration

Bind each Azure DevOps organization/project/repository and Forgejo instance/repository by immutable provider identifiers and pinned HTTPS origin. Authenticate Azure DevOps service hooks using a high-entropy per-subscription secret in Basic auth or a custom header, compared in constant time. Azure DevOps supplies no HMAC. A canonical re-read is mandatory. Verify Forgejo HMAC-SHA256 over the raw request body. Deduplicate verified deliveries by ID and digest. Treat webhooks as hints and re-read canonical state using the scoped connection. Each adapter supplies a change reader with paginated files and commits, exact-SHA status/check publisher, review bridge bound to linked principals and current head, and open/comment/merge/revert effectors. Ambiguous or unlinked reviewers cannot supply approval.

All forge and integration HTTP calls must use the outbound SSRF guard from `@agentrail/net` (`packages/net/src/outbound.ts`), including canonical reads, writes, callback replies and retries. Hosted access to private self-hosted instances goes through an enrolled BYO worker relay bound to the connection. Keep the hosted guard in force.

Persist the intended operation, effect key, approved artifact/head/base and authority fence before an outbound write. Reconcile timeouts through authenticated change state, landed commit and operation-specific receipt evidence. Retry only when the guarantee proves safe. Unknown outcome blocks for reconciliation. For providers without an enforceable exact-revision write precondition, disable automatic merge. Test both providers independently with lost replies and a concurrent head move. [Hosted forge guarantees](0024-hosted-beta-architecture.md#p3-36--gitlab-and-bitbucket-cloud)

Verify the Jira webhook secret by HMAC or validate a Connect JWT including its request-bound `qsh`. Jira intake maps a verified site/project and immutable issue ID to a work item. Apply duplicate or reordered deliveries via a durable cursor and authoritative issue read. The return bridge maps run transitions to permitted project transitions, persists a per-transition receipt, suppresses its own updates and reconciles an ambiguous POST before retry. Jira status changes carry no approval authority.

Microsoft Teams delivers an Adaptive Card via the notification boundary with opaque references and a link to scoped evidence. Bind the action nonce to an expiring approval, artifact hash, installation, tenant and conversation. In `packages/teams`, validate the Bot Framework JWT signature, issuer, audience (app ID) and validity window. Require the activity's `serviceUrl` to match the signed claim and its HTTPS host to match the Microsoft domain allowlist before replying. Resolve the actor by `(tenantId, aadObjectId)`, never by UPN or email. Derive `ApprovalChannel = "teams"` server-side. At decision time recheck the current head, permissions, risk/channel policy and requester/contributor separation of duties. Consume the nonce atomically with the decision receipt. Duplicate actions return the original outcome. Forwarded, stale or high-risk cards give a web handoff wherever web review is required.

### Enterprise governance and placement

**SCIM 2.0.** Provide POST on `/scim/v2/Users` and `/scim/v2/Groups`, GET/list for synchronization and PUT/PATCH/DELETE on each collection's `/{id}` resources. Authenticate a tenant-bound provisioning client. Namespace external IDs by tenant and connection, use stable internal IDs, version preconditions and atomic PATCH. Map users and group membership to directory facts and validated OrgHierarchy bindings consumed by DirectoryView. Never link by email alone or allow an incoming group label to mint an owner. On DELETE or active=false, tombstone the identity and increment its revocation generation in the same transaction. Deny browser/mobile sessions, refresh families, push token delivery and delegated MCP grants at use time. Retry cleanup from a durable outbox. Group removal drops derived privileges immediately. Stale SSO JIT data cannot reactivate a provisioned tombstone. [SCIM protocol](https://www.rfc-editor.org/rfc/rfc7644)

At apply time re-check each approver’s eligibility. If deprovisioning invalidated a required approval, block the effect pending fresh eligible approval. Fence and cancel the deprovisioned owner's queued and in-flight runs, revoke their live grants and worker holds, and reconcile any effect already dispatched before settlement.

**ID-JAG.** Pin a supported revision of the Identity Assertion JWT Authorization Grant profile per connection. The broker exchanges the user's identity assertion at their IdP for a signed ID-JAG targeting the resource authorization server, then redeems it there as a JWT bearer grant for a resource-scoped access token. Bind issuer, client, subject, audience, resource and short validity to the configured trust relationship. Require replay protection at redemption. Intersect upstream scope with live DirectoryView, run lease and per-tool MCP policy at each use. Keep tokens behind the gateway, key caches by the full delegated context, and invalidate on deprovision or lease loss. Refuse unsupported IdPs and overbroad grants. [IETF draft profile, revision 06](https://datatracker.ietf.org/doc/draft-ietf-oauth-identity-assertion-authz-grant/06/)

**Regional cells.** Resolve the tenant's pinned cell and placement generation from authenticated routing before opening a connection or enqueueing work. A cell inventory identifies Postgres, blobs and snapshots, KMS keys, worker pools (including BYO), streams, Temporal history, backups, logs and dead letters. Include model-proxy upstreams and their regions, MCP upstreams, APNs/FCM/Web Push (opaque references only), webhook relay, OTel/telemetry exporters and cross-cell NATS leafnode, gateway and mirror links. Check each sink and link against placement before use and fail closed, including on failover. Tenant stream sources and mirrors across cells are prohibited. Verify actual regional endpoints and worker enrollment at admission, claim and restore. Reject inconsistent, stale or missing placement before sending bytes. RLS still applies inside the cell. A lost cell suspends affected tenants. A move requires an authorized migration with fenced writes, verified destination copies, key custody, routing cutover and audited source retirement. Integrations that would export customer data require an explicit allowed destination.

**Live model kill-switch.** Provide a privileged, audited emergency command distinct from ordinary policy edits. At commit, advance the scoped monotonic generation through P4-01’s kill-switch and per-effect fence interfaces (`GenerationSwitch`, `advanceGeneration`, `AutonomyOperator`, and `SwitchTarget`), using distinct per-model binding counters (`modelScopeSwitchGen`, `modelGlobalSwitchGen`) so per-model withdrawal generations remain orthogonal to P4 autonomy switch counters and can never collide on fence comparisons. Deny new admissions/leases and enqueue cancellation of every matching active run (including retries and queued stages). Match canonical provider/model IDs after alias resolution. Route enterprise model calls through a revocable proxy. Check the current generation on mint and use, invalidate tokens and close active streams, revoke worker/relay grants, kill the process and fence late reports and effects. Serialize withdrawal against new starts. On restart reconcile from the durable withdrawal, record individual cancellation acknowledgements and settle budget once. Ordinary pinned policy still applies to unaffected runs. Immediate withdrawal means denying further authorized use at the enforcement point. A disconnected hosted/enterprise proxy fails closed if it cannot validate authority. In peer mode the coordinator model proxy already enforces authority under ADR-0014. Lifting withdrawal is an ordinary audited policy edit. Cancelled attempts remain terminal. External computation already accepted by a provider can only be cancelled where the provider supports it.

### Temporal and multi-repo coordination

Provide an optional hosted adapter for the architecture's Orchestrator operations (start, await signal, sleep, retry). First extract the smallest neutral port over the existing coordinator/interpreter and prove parity using the local implementation. Pin backend and workflow version for the life of a run. Use stable workflow/activity IDs scoped to tenant/team/run. Give each run a single timer owner. The coordinator timer table owns all deadlines (including approval, lease, budget and sleep) on either backend. Temporal waits for idempotent signals from that owner and never schedules a competing deadline. Run the Temporal SDK worker as a supervised Node process behind typed RPC. The port and client must pass on Node 24 and Bun. Gate live-worker tests to Node. Put I/O, time-dependent reads and effects in activities that carry the coordinator epoch and call the same fenced coordinator and return durable receipts. Signals carry stable command IDs. A replay after a crash between effect and activity completion reads the existing receipt. The factory log remains authoritative for decisions and approvals. Route histories and workers to the pinned cell. Require replay of old histories and identical final decisions under both backends before enabling Temporal.

A change group belongs to one team and cell. Persist a versioned manifest of repository IDs, dependency DAG, target refs, expected bases, heads, artifact hashes and member approvals. Reject cycles. Approval binds the complete manifest digest and satisfies each repository's risk and separation-of-duties policy. Revalidate all members before starting and each member before writing. A changed member invalidates the group approval. Record preparation and the decision to proceed atomically in the coordinator. Offer an atomic external merge mode only if a single backend proves an all-or-none transaction across every named ref. Reject requests for atomic mode on independent forges.

For ordered merges, take reservations in canonical repository order, merge in dependency order with revision preconditions, and journal member intents and landed receipts. A crash resumes at the first unresolved receipt. On conflict or unknown effect stop dependent writes, reconcile remote state, and expose the partial manifest. Record the human choice to stop or compensate as an auditable decision. For compensation, open reverse-order revert runs for confirmed landed commits. Each requires independent human approval bound to the revert artifact hash and current head under the repository’s separation-of-duties policy. Coordinator and bot identities cannot approve. Revalidate before each revert. If compensation conflicts, retain the receipts and hand off to the named repository owners. Never rewrite protected history or report a partially applied group as successful.

### Threat model

| Failure or adversary | Enforcing boundary | Required falsification test |
| --- | --- | --- |
| Another tenant guesses a subject, reply inbox or SCIM ID | Account ACL plus scoped handler, RLS and receipt key | Reuse identical object/command IDs across tenants, assert zero reads, deliveries and mutations |
| Worker reuses a lease after promotion or withdrawal | Authoritative epoch and online grant validation | Partition a worker, rotate authority, reconnect buffered attempts and reject stale writes |
| Warm storage, host helper or sidecar leaks credentials | Disposable layers, isolated runtime, relay grant checks | Seed synthetic canaries, fork, destroy, reallocate and prove tenant isolation and denied egress |
| Callback replay or confused deputy | Bound identity, artifact, one-use decision receipt, policy at time of action | Race a duplicate callback with head movement or deprovisioning |
| Retry duplicates a merge, Jira transition or model charge | Fenced intent, keyed receipt and reconciliation | Drop reply after success, restart, assert one external effect or explicit unknown |
| Regional outage diverts payloads to a healthy foreign cell | Placement inventory and generation at every sink | Remove the local endpoint and assert zero attempts against the foreign endpoint |

### Boundary and runtime neutrality rules

Keep shared types erasable TS 7 and validated at process boundaries. Use workspace exports and declared workspace dependencies. Run neutral contracts and fixtures with Node 24 and Bun ≥1.4.5. Isolate vendor SDKs, native helpers and incompatible runtimes in leaf adapters or supervised processes with typed RPC. Loading the local CLI must require neither cluster credentials nor a native or Temporal SDK. Route new public unions, catalog events, composition roots and generated schema changes through the lead. Version additive facts and preserve old history replay.

## Consequences

Capacity, failure recovery and evidence are cell-specific. A tenant with no compliant pool waits. Operators must reconcile pending receipts before retrying writes, drain already-pinned runs when disabling a backend, and retain deprovision/withdrawal records across restart. Each capability has an independent enablement gate in the [Phase 5 plan](../phase-5/plan.md).

## Not verified

This record covers design and source inspection. Live NATS partition behavior, CNI enforcement and CSI fork isolation, native host boundaries, IdP/SCIM interoperability, real forge preconditions, Teams callbacks, provider cancellation latency and Temporal replay under upgrade require qualified environments. Keep the corresponding capability disabled if its release test is skipped or inconclusive.

## Open questions

- Which customers require a specific jurisdiction, encryption-key custodian or disaster-recovery region? Provision a cell only after those constraints are recorded.
- Which storage classes, OS versions, IdP profile revisions and forge versions pass the qualification matrix? Publish exact versions alongside results.
- What withdrawal propagation bound will operators commit to for connected streams, and which providers can attest upstream cancellation? Measure the local denial and upstream completion separately.

**Go/no-go:** Go for isolated implementation after Wave 0 review. Enable an enterprise capability only when its conformance, isolation and failure-recovery evidence passes in its intended deployment.
