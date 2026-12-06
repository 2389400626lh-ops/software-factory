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
