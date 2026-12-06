# P5-R2 Governance Review — Phase 5 Wave 2 (`3946551f`)

- **Reviewer:** `claude-opus-5-5` (independent cross-vendor review; Wave 2 builders were Sol/Astra)
- **Reviewed commit:** `3946551f198c155798c34d7221a8af9081cdcce9` (`phases-4-5/wave-next`), range `main..3946551f`
- **Scope:** P5-06 Jira, P5-07 Teams, P5-08 ID-JAG, P5-09 native runners, P5-10 model withdrawal, P5-I2 hosted governance wiring and P5-R1r follow-ups
- **Verdict:** **NO-GO.** Do not admit Wave 2 to `main` yet. Wave 3 (`P5-P2`, `P5-11`, `P5-12`) stays locked.

Every requested test, lint and typecheck command passes on Node 24.22.3 and Bun 1.4.5. The five leaf packages are mostly careful, fail-closed work. The problems are in the P5-I2 hosted layer:

- It adds a privilege escalation that crosses tenants (B1).
- Several routes accept client-supplied values that the leaf contracts say must be derived on the server (H1, H2, H5).
- Most of the plan's I2 wiring is missing. Withdrawal never reaches the coordinator, scheduler, worker or data plane. The Teams and Jira adapters, peer-key checks and MCP-hold checks exist only as test fixtures (H3, H4, H6).

Governance is off by default: no production composition root builds `HostedOptions.governance` (`apps/hosted/src/bin.ts` and `runtime.ts` never set it). So these defects can't be reached in today's deployment. They still block the wave, because I2's job is to show the wiring works and the wiring is not safe to turn on.

## Blocker

- **B1. Any self-serve workspace owner becomes a factory operator and can withdraw or lift a model globally.** In `apps/hosted/src/phase5-governance.ts:191-199`, when `runtime.factoryOperator` is not supplied, `factoryOperator` defaults to `role === "owner"`. In hosted, every registered user owns the workspaces they create, each with a fresh `tenantId` (`apps/hosted/src/accounts.ts:119-127`). `createModelWithdrawal.change` accepts `target.kind === "global"` whenever `actor.factoryOperator === true` (`packages/workflow/src/withdrawal/index.ts:83-88`).
  - **Failure:** a user signs up, creates a workspace and POSTs `governance/model-withdrawal` with `target: {kind:"global"}`. Every active run in every tenant that uses that model moves to `pending`. The same request then revokes their grants, terminates their workers and settles their budgets (`phase5-governance.ts:218-230`). The same user can POST `governance/model-withdrawal/lift` and reverse a real operator's emergency global withdrawal.
  - **Fix:** default to `false`. Grant global scope only through an explicit, operator-configured predicate that is separate from workspace roles. Add a hosted test where an owner who is not an operator gets a 403 on global withdraw and on global lift.

## High

- **H1. Jira connections have no tenant or workspace binding. The return route accepts transitions supplied by the caller.**
  - `HostedGovernanceOptions.jira` is one map for the whole app, keyed by connection ID (`phase5-governance.ts:68`). The workspace route resolves `options.jira?.[sub]` without checking that the connection belongs to `w` (`phase5-governance.ts:167-173`).
  - `bridge.transition` checks only the issue-ID format and the configured status rule (`packages/intake/src/jira/index.ts:155-158`).
  - **Failure:** a maintainer in workspace X can POST `governance/jira/<Y's connection>/transition` and drive Y's Jira site with Y's credentials. Any maintainer can also push any mapped `status` with a made-up `runId`/`transitionId`. `JiraRunTransition` is documented as coming from the coordinator's persisted work-item link and its `run.status_changed` event ID (`index.ts:30-37`), not from an HTTP body.
  - **Fix:** key connections by `(tenantId, teamId)` and refuse a mismatch. Drive `transition` from the coordinator's event stream, or derive `issueId`/`runId`/`transitionId`/`status` on the server from the persisted run link.

- **H2. `governance/mcp/authorize` trusts a `DelegatedUse` supplied by the client.**
  - `DelegatedUse` is specified as "server-derived context from a verified run token, directory identity and selected MCP tool" (`packages/broker/src/id-jag/contract.ts:31`).
  - The route takes `b.context` verbatim and checks only `context.userId === userId` (`phase5-governance.ts:175-185`). It does not verify the run token (`runTokenJti`/`runTokenExpiresAt` are plain JSON values). It does not check the caller's role, so viewers pass. It does not bind `tenantId`/`teamId`/`cellId` to the workspace in the URL, and `idJag` is also a map keyed only by connection ID.
  - The hosted test shows the gap: it authorizes with `tenantId: "tenant-1", teamId: "team-1"`, which have nothing to do with the workspace the caller selected (`apps/hosted/test/phase5-governance.test.ts:817-838`).
  - **Failure:** any member who knows a live `runId`/`jti`/`leaseId` can make delegated MCP tool calls with arbitrary `input` outside the agent run. The broker's own checks on directory and lease cap the damage. The gateway-only invariant still breaks.
  - **Fix:** build `DelegatedUse` on the server from a verified run token and the run's persisted lease and tool selection. Bind it to `w.tenantId`/`w.teamId`, or remove the human-facing route and reach the broker only from the gateway.

- **H3. Model withdrawal is not wired into any real enforcement point.**
  - Outside tests, `createModelWithdrawal`, `reconcileWithdrawals`, `createWithdrawalProxy`, `guardedBody`, `admit`, `allows`, `assertEffect`, `binding` and `finish` are referenced only from `apps/hosted/src/phase5-governance.ts` and their own packages.
  - Plan §4 Wave 2 requires I2 to wire P4-01's switch and generation into `packages/workflow/src/{coordinator,scheduler,worker}.ts`, `packages/net/src/data-plane.ts` and relay stream close. None of those files changed in `main..3946551f`. `apps/hosted/src/coordinator.ts` never calls `admit`, so a real hosted run never enters the active index.
  - As a result, a withdrawal cancels nothing real, and new real runs, claims, leases and effects are not refused.
  - The hosted test calls `withdrawal.admit` and `binding` directly and counts calls to `settle` (`phase5-governance.test.ts:930-946`, `913-915`). It never exercises budget settlement.
  - No startup `reconcileWithdrawals(..., undefined)` path exists. Failures inside the route's inline reconcile are dropped: the route still returns 200 (`phase5-governance.ts:218-231`), and pending runs are never driven again after a transient failure or restart.
  - There are no tests for stale reports, partitions during revocation or hosted proxy disconnection at the hosted level.
  - **Fix:** finish the I2 wiring the plan lists, run startup reconciliation, and add the plan's partition, stale-report and restart scenarios through existing hosted and worker routes.

- **H4. The SCIM deprovision-at-use checks carried over from P5-R1r (broker grants, peer device keys, owner MCP holds) exist only on synthetic routes.**
  - `peer-auth` and `mcp-holds/claim` are new HTTP endpoints that call injected registries (`phase5-governance.ts:266-283`). The real enforcement points are untouched: peer device keys in `packages/sync/src/device.ts`, and `packages/cli` peer/replica auth, MCP holds in `packages/factory-mcp/src/{sessions,work}.ts` and `packages/workflow/src/scheduler.ts`. The test registries are `Map`s (`phase5-governance.test.ts:704-722`).
  - `mcp-holds/claim` takes `ownerUserId` from the body and does no role check. Any member, including a viewer, can claim a hold as another user (`phase5-governance.ts:275-281`).
  - `peer-auth` lets any member look up which user owns a given key ID.
  - After the SCIM delete, the test checks only `peer-auth` → 401, and that 401 most likely comes from the revoked session, not the key check. It never asserts that the hold was released or that a new claim is denied. It also checks the broker directly rather than through the route (`phase5-governance.test.ts:840-861`).
  - **Fix:** enforce at the real peer-auth, scheduler and factory-mcp entry points. Derive the owner from the authenticated session. Assert each observation in the plan's I1 table after deprovisioning.

- **H5. Native runner admission uses a `tenancy` supplied by the client. Providers are never registered as workers.**
  - `governance/native-runners/admit` passes `b.claim` straight to `provider.reserve`, including `claim.tenancy` (`phase5-governance.ts:239-243`). Hosted is multi-tenant by definition: ADR-0027 line 61 says dedicated-account execution "is prohibited for hosted multi-tenant work". A caller can still send `tenancy: "trusted-single-tenant"` and pass the `dedicated_account` gate (`packages/runner-native/src/provider.ts:119`). The hosted test does exactly this to admit WSL2 (`phase5-governance.test.ts:785-800`).
  - The admit route only reserves and then releases. `nativeProviders` is never registered with the hosted pool or runner claim path (`apps/hosted/src/runners.ts`, `runner-jobs.ts`), so I2's "register both worker providers" is not done.
  - Each admit call also runs `driver.inspect` and, for WSL2, a host-account lock plus `wsl --shutdown`. Any maintainer can trigger these on a shared host.
  - **Fix:** in hosted, always use `tenancy: "hosted-multi-tenant"` and take the tenant from the session. Register the providers behind the real claim path, and remove or restrict the admit probe to operators.

- **H6. The hosted Teams and Jira adapters exist only in test fixtures.** `HostedGovernanceOptions.teams` and `.jira` are opaque handlers. `apps/hosted` contains no `TeamsApprovalOptions` (`installation`, `identity`, `directory`, `approval`, `apply`) and no Jira `submit` that creates a run.
  - The hosted test's Teams `apply` pushes to an array and runs against a separate `memoryStore()`, not the hosted catalog (`phase5-governance.test.ts:305, 370-377`).
  - So hosted never demonstrates the atomic nonce-plus-decision transaction against the canonical workflow approval policy, or Jira intake creating a real hosted run, as plan §4 Wave 2 requires ("register the four external entry points").
  - The leaf packages do implement these correctly against their injected ports (see the verified items below).
  - **Fix:** implement the hosted adapters on the hosted store and workflow engine, and re-run the hosted test through them.

## Medium

- **M1. Withdrawal has its own generation store, and the field names suggest it is P4-01's.**
  - `createModelWithdrawal` reuses P4-01's `advanceGeneration`/`GenerationSwitch`/`AutonomyOperator` types. It stores its own per-(scope, model) switch under `authority/model-withdrawal/v1` (`packages/workflow/src/withdrawal/index.ts:22, 58-65, 105`).
  - `ModelBinding` returns those per-model counters as `teamSwitchGen`/`globalSwitchGen` via `Pick<AuthorityFence, …>` (`packages/model-proxy/src/withdrawal/index.ts:6`; `withdrawal/index.ts:178-183`). Those are not P4 `AuthorityFence` autonomy generations, so a consumer that compares them with the P4 fence compares counters that don't measure the same thing.
  - The audit record is a KV row, not a catalog event (`withdrawal/index.ts:95-104`). ADR-0027 says lifting is "an ordinary audited policy edit", but the lift goes through the same private KV.
  - Plan §6 asks reviewers to "reject duplicate interfaces". Either rename the fields and record in an ADR why a per-model generation is a new dimension, or carry the model dimension inside the P4-01 switch and event catalog.

- **M2. Hosted scopes withdrawal by `teamId: w.id`. Every other hosted scope uses `w.teamId`, the slug** (`phase5-governance.ts:198` vs `apps/hosted/src/coordinator.ts:79,598`, `runtime.ts:23`, `credentials.ts:53`). Once H3 is wired, workflow-scoped withdrawals will either be refused as `forbidden` or miss real runs. The hosted test uses `teamId: workspace.id` and so repeats the bug (`phase5-governance.test.ts:923-928`).

- **M3. One uncertain Jira return blocks the issue's return bridge until an operator steps in, and no tool exists for that.** An `uncertain` receipt whose marker never shows up makes every later `transition` for that issue return `unknown` (`packages/intake/src/jira/index.ts:170-179`); the lookup scans all receipts. ADR-0027 allows "explicit unknown", but no path proves the write didn't land (for example, status and `updatedAt` unchanged from `beforeUpdatedAt` with a different marker). There is also no operator API to resolve it (ADR-0027 line 116). One 5xx or timeout therefore stops all later status return for that issue.

- **M4. Native runners ship no backend driver.** The P5-09 lane includes `go/runner-native/**`, but no Go helpers or Virtualization.framework, Hyper-V or WSL2 `NativeDriver` exist in the tree. `qualify.ts` correctly fails closed: on this macOS arm64 host, `bun run packages/runner-native/scripts/qualify.ts` returns `absolute-driver-path-required` and `--dry-run` returns `dry-run-isolation-unverified`, both exit 1. No real host can qualify yet, so the capability must stay disabled. Record which driver lands where, and who owns it, before the Execution gate.

## Low

- **L1.** The Bot Framework verifier does not check the JWK `endorsements` claim for `msteams`, which the Bot Connector authentication spec requires (`packages/teams/src/bot-framework.ts:61-68`).
- **L2.** A card forwarded to another conversation returns `refused`, not the web handoff ADR-0027 line 77 asks for (`packages/teams/src/approvals.ts:165-171`). This fails closed, but it differs from the ADR. Because nonces are single-use per card, the second approver of a multi-approver quorum on the same card also gets `refused` instead of a handoff (`approvals.ts:186-190`).
- **L3.** The Connect JWT check has no upper bound on lifetime (`iat`/max `exp`) (`packages/intake/src/jira/auth.ts:143-148`). The JSON body is unsigned by design; the issue ID bound in the URL and the canonical re-read mitigate this. Behind a proxy that terminates TLS, `new URL(req.url)` will not match `appBaseUrl.origin`, so Connect mode fails closed (`phase5-governance.ts:107`).
- **L4.** ID-JAG requires `iat <= now` with no clock-skew allowance, and access tokens of at most 300 s (`packages/broker/src/id-jag/profile.ts:59-67`). This fails closed, but many production IdPs and authorization servers will be refused. Record the interop limits before enabling.
- **L5.** The hosted Teams route returns plain 400/401/403 JSON instead of a Bot Framework `adaptiveCard/action` invoke response (`phase5-governance.ts:138-141`). Teams clients will show a generic error.
- **L6.** `createWithdrawalProxy.open().use` runs a coordinator writer transaction for every streamed chunk (`packages/model-proxy/src/withdrawal/index.ts:143-144`). Measure the effect on the single writer during qualification.
- **L7.** `scripts/ci/phase5-import-graph.test.ts` does not yet forbid the new Wave 2 enterprise leaves (`@agentrail/teams`, `@agentrail/runner-native`, `jose` via those packages) in the solo graph. This hardening is optional; they are not imported today.

## Verified as correct (leaf packages, against their injected ports)

- **Jira (P5-06):**
  - HMAC is computed over the raw bytes with `sha256=`, compared in constant time, and the request is refused if both an HMAC and a JWT are present.
  - Connect `qsh` follows the canonicalization rules: context path, `&`→`%26`, sorted and encoded parameters, repeated values joined with commas. The webhook path is pinned, and `issueId`/`projectId` must agree between the signed URL and the body.
  - The canonical re-read goes through `allowedOutboundUrl` and `createOutboundTransport` (DNS-pinned, redirects refused). The BYO relay is pinned to its binding.
  - The per-issue journal is durable (fsync, then rename, then directory fsync). The `updatedAt` cursor is monotonic.
  - Admission intent survives a lost acknowledgement. Loop suppression uses both the marker in the trace and the canonical issue property.
  - An ambiguous POST is never resent based on target status alone.
  - Admission carries `approvalAuthority: "none"`, and nothing in `intake/jira` produces a decision or approver.
- **Teams (P5-07):**
  - `notify/src/teams` renders only an `OpenUrl` and a single `Action.Execute` that carries an opaque 32-byte nonce, and only for low/medium risk, not stale and not web-required. The service URL is allowlisted and dialed through the guarded transport.
  - `packages/teams` verifies RS256, issuer, audience equal to the app ID, `exp`/`nbf`, the signed `serviceUrl` equal to the activity's, and the Microsoft host allowlist.
  - The actor is resolved strictly by `(tenantId, aadObjectId)` and refused if the link does not match. Same-email actors in different tenants are tested.
  - `channel: "teams"` is set on the server. The nonce is stored as a SHA-256 hash and bound to tenant, conversation, installation, approval, artifact hash and expiry.
  - The same callback rechecks the live directory, `approvals.decide` permission, separation of requester and contributors, risk/channel/`webRequired`, the head (artifact hash) and placement. The nonce is consumed and the decision written in one transaction, with rollback on refusal.
- **ID-JAG (P5-08):**
  - The revision is pinned to `draft-ietf-oauth-identity-assertion-authz-grant-06` and checked on every use.
  - Both exchanges authenticate with `private_key_jwt`. The ID token is bound to the IdP client. The ID-JAG has `typ: oauth-id-jag+jwt`, `aud` equal to the resource AS issuer, `client_id`, a single `resource`, a validity of 300 s or less, and a required `jti`.
  - Replay is checked independently at the broker (and by the AS in the fixture).
  - Scope is intersected at each use with the directory, the lease and the tool policy. SCIM revocation and revocation generation, run-token status, the lease deadline and the cell placement fence (`guardSinkCall`) are rechecked before each outbound call and before dispatch.
  - Cache keys cover the full context. Tokens stay inside `Secret`, and errors are a single opaque `delegated_access_denied`.
- **Native runners (P5-09):**
  - `canonicalPath` refuses empty, `.` and `..` segments, `\` (UNC), `:` (drive-relative paths and alternate data streams), `<>"|?*`, control characters and surrogates, trailing dots and spaces, and reserved device names including superscript `COM`/`LPT` and names with extensions.
  - Names are normalized to NFC, and keys compare case- and Unicode-insensitively.
  - Every path component is checked again at open time against `list()` kinds, so a symlink or reparse point is refused as an ancestor or a leaf.
  - The tar reader accepts only USTAR/GNU regular files and directories. It requires a checksum, rejects any `linkname` or link type, enforces size and member limits, and detects NFC/NFD and case collisions, including implicit parent directories.
  - The environment is allowlisted, with host keys and paths refused. The canary requires a definite `denied` on all four channels.
  - The macOS VM is `virtio-vsock` with NAT disabled. `dedicated_account` needs opt-in, a UID above 0, pf or a Network Extension, `perUidEgressDenied === true`, and `trusted-single-tenant`.
  - Hyper-V allows only an internal switch or HvSocket. WSL2 has capacity 1, a host-account lock, mirrored networking, localhost forwarding, interop and automount all disabled, and a verified `wsl --shutdown` before each claim and at teardown. When cleanup fails, capacity is quarantined.
  - `qualify.ts` fails closed on a dry run, a missing or relative driver, a mismatched OS or architecture, an inconclusive canary or egress result, or unverified cleanup.
- **Model withdrawal (P5-10):**
  - Aliases resolve to a canonical model through an unambiguous catalog. Withdrawal, admission and acknowledgement each run in one writer transaction, and the active and pending indexes are durable.
  - Budget settles exactly once, because `acknowledge` checks `pending` and settles in the same transaction.
  - Lifting re-enables only new admissions. Cancelled and pending runs never return to `active`.
  - The proxy rechecks the binding on every mint, fetch and chunk. With `highWaterMark: 0`, no authorized bytes are buffered.
  - Missed heartbeats or a disconnect abort all streams and refuse new mints. Revocation aborts local streams before awaiting remote cleanup.
- **Other P5-R1r follow-ups:**
  - Only an owner can grant the owner role (`apps/hosted/src/accounts.ts:152`).
  - Late apply on a cancelled run records `change.resolved` once, without moving the run out of `canceled` (`apps/hosted/src/coordinator.ts:321-334`).
  - SCIM `active` accepts string booleans in any case, and enterprise-extension PATCH paths are ignored safely (`packages/directory/src/scim/attributes.ts:72-76, 112-118`).
  - The web narrative handles `approver_ineligible` (`apps/web/src/data/contract-map.ts:886-891, 1707-1712`).
- **Disabled by default:**
  - Without `governance`, the Jira webhook, Teams callback and workspace governance routes return 404 (`phase5-governance.test.ts:112-130`; `phase5-governance.ts:96, 159`).
  - No production composition root enables governance.
  - The solo import graph and isolated packaging tests pass.

## Verification results

Environment: macOS 27.2 arm64, Node v24.22.3 (`nvm use`), Bun 1.4.5, `bun install --frozen-lockfile` (734 packages, lockfile unchanged).

| Command | Result |
| --- | --- |
| `npx vitest run packages/intake/test/jira packages/teams/test packages/notify/test/teams packages/broker/test/id-jag packages/runner-native/test packages/workflow/test/withdrawal packages/model-proxy/test/withdrawal apps/hosted/test/phase5-governance.test.ts` (Node 24) | 11 files, **134/134 passed** |
| `bun test` (same 8 paths) | **134 pass / 0 fail**, 906 `expect()` calls |
| `bun test scripts/ci/phase5-import-graph.test.ts scripts/release/packaging.test.ts` | **8 pass / 0 fail** |
| `bun run lint` | exit 0 (0 errors; 258 warnings and 419 infos across the repository) |
| `bun run workspace-imports:check` | exit 0: "all imports respect package boundaries" |
| `bun run typecheck` | exit 0 (all six `tsc` projects) |
| `bun run packages/runner-native/scripts/qualify.ts` / `--dry-run` | exit 1 / exit 1 (`absolute-driver-path-required` / `dry-run-isolation-unverified`), failing closed as intended |
| `DOCKER_HOST=unix:///tmp/sf-no-docker.sock bun run check` | exit 0. Vitest on Node: 640 files passed and 14 skipped, **6244 tests passed** and 177 skipped. Bun: **6250 pass / 182 skip / 0 fail** across 654 files. Docker-backed suites were skipped by design |

Passing tests do not answer B1 or H1–H6. Each of those is a missing wiring or authorization check that the current tests either don't exercise or exercise with values the client supplies.

## Not verified

- Live Jira Cloud (HMAC webhooks, Connect installation, transition `properties`, reflection of the `x-atlassian-webhook-trace` header).
- Live Microsoft Teams and Bot Connector (OpenID metadata/JWKS, endorsements, real `serviceUrl` values, invoke response rendering, GCC/DoD clouds).
- Live IdP and resource-AS interoperability for ID-JAG draft-06, including clock skew and access-token lifetimes.
- Native host isolation on real macOS (Virtualization.framework) and Windows (Hyper-V, WSL2). No driver exists (M4), and Windows qualification belongs to the Lead.
- NTFS/APFS case-folding tables beyond JavaScript `toUpperCase().toLowerCase()`, and HFS+ ignorable code points.
- Withdrawal latency (time to deny new calls and to close active streams), whether upstream providers actually cancel, and partition and restart behaviour through real hosted and worker routes (blocked by H3).
- Real budget settlement (the hosted test's `settle` only counts calls).
- Docker-backed suites. Per AGENTS.md rule 4, the Lead runs them serially.

## Required for a GO recheck (P5-R2r)

1. B1 fixed, with a negative hosted test.
2. H1, H2 and H5: every route derives tenant, connection, run context and tenancy on the server, and connections are bound to `(tenantId, teamId)`.
3. H3 and H6: the plan's I2 wiring is in place (coordinator, scheduler, worker, data plane and relay for withdrawal; hosted Teams and Jira adapters on the hosted store and engine), with startup reconciliation and the partition, stale-report and restart scenarios.
4. H4: deprovision-at-use is enforced at the real peer-key, scheduler and factory-mcp entry points, with each observation from the I1 table asserted.
5. M1 and M2 resolved or covered by a recorded ADR decision. M3 and M4 tracked, with their capabilities kept disabled.

## P5-R2r Recheck (candidate 895a011b)

- **Date:** 2026-12-05
- **Reviewer:** `claude-opus-5-5` (independent cross-vendor recheck; the fixes were built by Sol and Astra)
- **Candidate:** `895a011bd352ca8a61db3a142795d9ae1bda9dfe` (`phases-4-5/wave-next`). Fix range `3946551f..895a011b`, which merges Fix A (`ab14ed4d`, engine/net) and Fix B (`895a011b`, hosted).
- **Verdict:** **GO (conditional).** Phase 5 Wave 2 (`P5-06`–`P5-10`, `P5-I2`) may merge into `main`, and Wave 3 (`P5-P2`, `P5-11`, `P5-12`) is unlocked.
  - **Condition:** hosted `governance` and workflow `modelWithdrawal` stay disabled by default. No production composition root sets either one today: `apps/hosted/src/bin.ts` sets no `governance`, and nothing outside tests passes `modelWithdrawal` to `workflowEngine`.
  - **Before enabling** model withdrawal in any deployment, fix N1 and N2 below, and record owners for M3 and M4 (see Carry-overs).

Every original blocking finding (B1, H1–H6) and both scoped mediums (M1, M2) are closed in code, each with a hosted or package test that exercises the real path rather than client-supplied values. The new findings are residual gaps at the edges of H3. None of them gives a caller authority they should not have, and the paths are not reachable while governance is off.

### Disposition

| Finding | Status | Evidence |
| --- | --- | --- |
| **B1** owner = factory operator | **Closed** | `factoryOperator` comes only from the operator-configured predicate and defaults to `false` (`apps/hosted/src/phase5-governance.ts:336-345`). Global changes commit to an ordered catalog log (`phase5-governance.ts:354-362`). `globalPolicyStore` replays that log in order inside every workspace writer transaction, under the same lock as admissions and claims (`phase5-governance.ts:102-124`, wired at `apps/hosted/src/runtime.ts:29`). Global changes are reconciled across every workspace runtime (`phase5-governance.ts:368-371`). Tests: an owner who is not an operator gets 403 on global withdraw and on global lift (`apps/hosted/test/phase5-governance.test.ts:1088-1089`). An explicit operator's global withdrawal cancels a run in a second workspace and blocks new submissions there (`phase5-governance.test.ts:1133-1140`). |
| **M1** counter names | **Closed** | `ModelBinding` now has `modelScopeSwitchGen` and `modelGlobalSwitchGen` and no longer derives from `AuthorityFence` (`packages/model-proxy/src/withdrawal/index.ts:4-10, 31-32, 95-98`). The producer was renamed to match (`packages/workflow/src/withdrawal/index.ts:187-188`). ADR-0027 records why per-model counters are a separate dimension from P4 autonomy generations (`docs/decisions/0027-phase-5-scale-and-enterprise.md:89`). The audit record is still a KV row; the ADR decision covers that. |
| **M2** `w.id` vs `w.teamId` | **Closed** | Every hosted scope uses the slug `w.teamId`: the operator (`phase5-governance.ts:343`), admission (`apps/hosted/src/coordinator.ts:689-697`), indexing of existing runs (`coordinator.ts:965-968`), Jira/ID-JAG/Teams matching (`phase5-governance.ts:89, 280, 307, 447`). The test now expects `teamId: workspace.id` to be refused with 403 (`phase5-governance.test.ts:1090`). |
| **H1** Jira binding and return | **Closed** | Connections carry `(tenantId, teamId)` (`phase5-governance.ts:67-90`). The return route refuses a connection from another workspace (`:243-244`), accepts exactly `{ runId }` (`:245`), and reads issue ID, status and event ID from the bound workspace's `jira/<runId>` link and its last `run.status_changed` (`:247-258`). `createHostedJiraAdapter` → `submitJira` checks the configured principal's role and live SCIM status (`coordinator.ts:975-989`). It creates a real hosted run, persisting the Jira link in the same admission transaction (`coordinator.ts:702`) and using a per-issue dedupe key. Tests: a forged body gets 400, an unknown run 404, a cross-workspace call 404, and duplicate and echo webhooks admit nothing (`phase5-governance.test.ts:286-338`). |
| **H2** client-supplied `DelegatedUse` | **Closed** | The route needs a maintainer role or higher and a signed run token, checked by `verifyRunToken` (`phase5-governance.ts:264-274`). It then checks the connection allow-list, `obo === userId`, `team === w.teamId`, `lease_id`, `resource`, `subject` and `tool` (`:275-287`). Inside the writer transaction it checks that the run is running and owned by the caller, that the live SCIM owner stamp is eligible, and `modelWithdrawal.allows` (`:288-302`). `DelegatedUse` is assembled entirely on the server (`:304-320`). Tests: a viewer gets 403, an expired token is refused, and a forged `context` body is ignored (`phase5-governance.test.ts:838-881`). |
| **H3** withdrawal wiring | **Closed (residuals N1–N4)** | **Engine:** `allowDecision`/`prepareFact` hooks (`packages/core/src/engine.ts:82-83, 561`). Atomic admission in the `run.created` transaction, acknowledgement and finish (`packages/workflow/src/withdrawal/engine.ts:49-83`). Fenced lease/report/outcome commands (`withdrawal/engine.ts:19-46`). Dispatch skip (`packages/workflow/src/engine.ts:352-366`). Claim, renew, confirm and sweep checks (`packages/core/src/leases.ts:177-180`; `packages/workflow/src/dispatch/lease.ts:49-59, 73-93`; `claim-access.ts:421-426`; `sweep.ts:39-44`). Grant revocation with the hard cap, through close records, retried until no revocations remain (`dispatch/dispatcher.ts:257-269`; `revocations.ts:77`; `packages/net/src/data-plane.ts:55-62`). Effect handoff under the writer lock (`scheduler.ts:345-369`, also used for restricted publication `restricted-publication.ts:105`). Durable cancel with a single budget release and the `outcome_unknown` block kept for an effect that had started (`decide/run.ts:208-228`). Reconcile on every round (`scheduler.ts:928`). Test: `packages/workflow/test/withdrawal/engine.test.ts:49,182` (leases, reports, queued effects, SQLite reopen, lift). **Hosted:** admission (`coordinator.ts:689-700`). Fences on advance, prepare-handoff, decide/act, apply, recover, claim and report via `allowed` (`coordinator.ts:96, 226, 249-257, 333, 411, 462, 503, 552, 775, 1035, 1090`). `terminateWithdrawal` aborts preparation and stays pending until the worker and any in-flight apply have stopped (`:994-999`). `settleWithdrawal` releases budget once (`:1000-1027`). Indexing of pre-governance runs plus reconciliation at startup and restart (`runtime.ts:84-85`). A failed revocation returns 202 with `pending` (`phase5-governance.ts:330-334, 369-381`). Test (`phase5-governance.test.ts:1023-1149`): partition → 202, late report → 409, claim → null, new submission refused, restart settles exactly once, lift admits fresh runs while the cancelled run stays cancelled, a repeated reconcile does not settle again. |
| **H4** synthetic SCIM routes | **Closed** | The `peer-auth` and `mcp-holds` routes are gone (no match in `apps/hosted/src`). The test drives the real enforcement points after a SCIM DELETE:<br>• ID-JAG broker with a cached grant → `delegated_access_denied`<br>• signed device proof through `httpsAuthenticator`/`ownerDeviceMembership` → refused<br>• `ownerMcpSessions` → hold released, token refused<br>• `factoryMcpHandler` `tools/call work.claim` → 401<br>(`phase5-governance.test.ts:890-982`) |
| **H5** native tenancy | **Closed** | The admit probe is limited to admins or operators. It overrides the client claim with `tenantId: w.tenantId` and `tenancy: "hosted-multi-tenant"` (`phase5-governance.ts:384-400`). Providers are registered as the real hosted executor: `nativeProviderFor` → `nativeExecutor` reserves with the server-derived tenancy, creates a deny-all sandbox and destroys it on exit (`apps/hosted/src/runners.ts:96-123`; `runtime.ts:33-38`). The run pins `nativeProviderId` (`coordinator.ts:104-109`). Tests: macOS VM and WSL2 pass, dedicated-account macOS is refused (`phase5-governance.test.ts:763-800`), and preparation runs end to end through the darwin and win32 reservations (`:988-1021`). |
| **H6** Teams/Jira adapters in fixtures | **Closed** | `createHostedTeamsCallbacks` binds the installation to the workspace scope. It builds the directory from live members and SCIM status, and approval facts from the hosted run: hash, risk, channel rules, contributors and the runner owner (`phase5-governance.ts:430-498`). It commits the nonce and decision in one transaction through the canonical `act` (`decideTeams` → `coordinator.ts:991`, `phase5-governance.ts:499-520`), then advances the run (`:524-533`). Tests: other conversation 403, bad `serviceUrl` 401, recorded decision, duplicate delivery returns the same receipt, high risk → `web_handoff`, deprovisioned approver refused (`phase5-governance.test.ts:388-487`). The Jira adapter is covered under H1. |

### New findings

- **N1 (Medium): the P4-10b auto-submission final writer check does not recheck model withdrawal.**
  - `createModelWithdrawal().assertEffect` is documented as "call inside P4-10b `createAutonomySubmissionAuthority.resolve`", but nothing calls it (`packages/workflow/src/withdrawal/index.ts:163-169`).
  - The scheduler starts `fence.submit` under the workflow writer lock (`packages/workflow/src/scheduler.ts:345-369`). The broker accepts the effect later, in its own `controls.withScope` transaction (`packages/server/src/autonomy/submission.ts:65-160`). A withdrawal that commits between those two transactions is not refused where the effect is actually accepted.
  - `createBrokerSubmissionFence.submit(request)` also ignores the abort signal that reconcile fires (`submission.ts:181`).
  - Mitigations: reconcile waits for `submitting` to drain before cancelling. The cancel keeps the effect key as `outcome_unknown` (`decide/run.ts:211-221`). No production root composes `createAutonomySubmissionAuthority` today.
  - **Fix:** call `assertEffect(tx, effect)` from the composed `resolve`, and add a test where the withdrawal commits after the handoff but before `withScope`.
- **N2 (Medium): hosted withdrawal settlement after a restart can cancel a run whose change already landed, without recording `change.resolved`.**
  - `recover` returns early when `allowed` is false, even if a durable `applied/<runId>` receipt exists (`apps/hosted/src/coordinator.ts:545-561`). Startup runs `reconcileHosted` before `worker.resume()` (`runtime.ts:85-87`).
  - `settleWithdrawal` cancels `applying`/`stalled` runs without reading that receipt or reconciling with the forge (`coordinator.ts:1000-1027`).
  - The web `act` cancel path refuses this case ("The change landed…", `coordinator.ts:841-844`). The no-restart path is correct (`settleApplied` handles `pending`, `:390-407`).
  - **Fix:** in `settleWithdrawal`, record `change.resolved` from `applied/` when present. Otherwise block with `outcome_unknown` as the workflow engine does.
- **N3 (Low): the hosted withdrawal proxy is only a revocation fan-out.**
  - `runtime.ts:59-72` builds `createWithdrawalProxy`, but no hosted model traffic calls `mint`/`open`/`heartbeat`, and its `revokeGrants` is a no-op.
  - For hosted pooled or native executors, prompt denial therefore depends on two things: the operator-injected `reconcile.revokeGrants`, and a `PoolDriver` that honours the `AbortSignal`. The proxy's per-chunk recheck and its fail-closed behaviour on a missed heartbeat do not apply to that traffic.
  - Record this in the enablement evidence, or route hosted model calls through `proxy.open().use`.
- **N4 (Low): no migration path when withdrawal is enabled over existing state.**
  - Workflow side: `withdrawalGuard` consumes every non-submit command for a run that has no withdrawal record, including a human cancel (`packages/workflow/src/withdrawal/engine.ts:39-44`). The workflow package has no equivalent of hosted's `indexExisting`.
  - Hosted side: `indexExisting` throws on a missing model binding or a refused admission (`coordinator.ts:949-972`).
  - Global replay throws on any failed entry (`phase5-governance.ts:115-118`). A global policy whose model later leaves the catalog therefore stops that workspace's runtime from starting.
  - All of these fail closed. Add the migration path and an operator recovery path before enablement.
- **N5 (Nit):** `createDataPlaneClient().revokeRunGrants` has no production caller (`packages/net/src/data-plane.ts:157-165`). The dispatcher revokes per record through `close` and `revocations.ts`. Either wire it in or drop it.

### Carry-overs (not in this recheck's scope, still open)

- **M3** (Jira uncertain-return lock) and **M4** (no native backend driver): no tracking entry exists in `docs/phase-5/plan.md` or an ADR. Both capabilities must stay disabled. Record owners before the Execution gate. L1–L7 are unchanged.

### Verification

Environment: macOS 27.2 arm64, Node v24.22.3 (`nvm use`), Bun 1.4.5, `bun install --frozen-lockfile` (734 packages, lockfile unchanged).

| Command | Result |
| --- | --- |
| `TMPDIR=/tmp npx vitest run apps/hosted/test/phase5-governance.test.ts apps/hosted/test/phase5-foundations.test.ts packages/workflow/test/withdrawal packages/model-proxy/test/withdrawal packages/net/test packages/workflow/test/phase4-autonomy-dispatch.test.ts scripts/ci/phase5-import-graph.test.ts scripts/release/packaging.test.ts` | exit 0. 14 files passed, 1 skipped. **101 passed**, 6 skipped |
| `TMPDIR=/tmp bun test` (same paths) | exit 0. **108 pass / 6 skip / 0 fail**, 1013 `expect()` calls, 16 files |
| `bun run lint` | exit 0 (0 errors; 278 warnings and 469 infos across the repository) |
| `bun run workspace-imports:check` | exit 0: "all imports respect package boundaries" |
| `bun run typecheck` | exit 0 (all six `tsc` projects) |

The 6 skips are `packages/net/test/binary.test.ts`, which skips because `go/factory-net/bin/factory-net` is not built.

### Not verified

- The Go relay actually cancelling live relay streams on grant DELETE. The binary suite was skipped; `go/` is unchanged in the fix range, and `data_grants.go` already has a per-grant cancel context.
- Full `bun run check` and the Docker-backed suites (the Lead runs these serially).
- Live Jira, Teams/Bot Connector, IdP/AS (ID-JAG), and native macOS/Windows hosts (still no driver, M4).
- Withdrawal latency, and whether upstream providers actually cancel.
- `PoolDriver` honouring `AbortSignal` in real E2B/Vercel sandboxes (N3).
- A production composition that enables `governance` or `modelWithdrawal` (none exists).
