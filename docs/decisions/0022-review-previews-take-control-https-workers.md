# ADR-0022: Review previews, human control of attempts, and HTTPS workers

- **Status:** accepted (revised after [P3-R2a cross-vendor review](../reviews/p3-r2a-design.md))
- **Date:** 2026-11-29
- **Task:** Phase 3 Wave 2, P3-21 and P3-22 · **Author:** Codex, GPT-6.2 Astra (revisions integrated by lead after Claude Fable 5.2 review)
- **Plan sections:** architecture §5.3, §5.9, §5.10 and §8. [Wave 2 task board](../phase-3/plan.md) · [Wave 1 review, M3](../reviews/p3-r1-wave-1.md)

## Question

How can a reviewer run the exact change under consideration, a human edit an active attempt, and a worker behind NAT serve a team, while the coordinator can still prove which artifact passed its gates and who was independent enough to approve it?

## Options considered

| Choice | Benefit | Cost or reason to decline |
| --- | --- | --- |
| Keep the submitted agent sandbox alive for review | Fast first view | Its workspace can differ from the pushed head. Its fence ends at submission. |
| Lease a new sandbox for an immutable review target | Reproducible checkout and bounded cost | Cold start and a separate cleanup obligation |
| Give steerers SSH or attach them to harness stdin | Familiar terminal | Exec drivers close stdin. Host access escapes the attempt's authorization and recording boundary. |
| Pause at a confirmed turn boundary and mediate commands on the same lease | One writer, one attributed controller and one scoped push path | Handoff depends on the worker proving quiescence. |
| Carry git and model traffic as signed sync JSON | Reuses the existing signature verbatim | Its whole-body digest and buffered exchange cannot carry an incremental upload or SSE response. |
| Sign stream admission on an end-to-end TLS connection | Works behind NAT, with backpressure and immediate revocation | Requires a distinct streaming listener and cross-language verification fixtures. |

## Evidence

At base commit `1c8fc6c`, the repo inspection below identified the implementation seams. These are source observations. The acceptance tests at the end apply to the implementation branches.

- `rg -n 'noWorkersOverHttps|HTTPS_WORKER_TOKEN_REFUSAL' packages/cli/src` identifies both the coordinator route refusal and the enrollment guards. The existing HTTPS authenticator already derives role, pools and tags from the device directory. Sync authenticates a digest of the complete request body. [HTTPS listener](../../packages/sync/src/https.ts) · [Device signature](../../packages/sync/src/device.ts)
- The Go relay already matches raw paths, streams responses and cancels its upstream context on grant loss. The TS client already carries the immutable grant cap on revocation. [Go relay](../../go/factory-net/internal/relay/relay.go) · [Grant contract](../../packages/net/src/data-plane.ts)
- `rg -n 'lastPusher|sameParty' packages/{approvals,workflow}/src` finds a single last pusher and multiple decision paths. An attribution event alone would leave an editor eligible through some paths. [Approval parties](../../packages/workflow/src/decide/access.ts) · [Identity and historical aliases](0015-users-roles-identity.md)
- The Factory MCP handler already checks exact origins and authenticates each POST. The composed CLI issues a loopback URL, and its client validates only loopback. The worker gateway accepts a different bearer with a different audience. [Factory MCP handler](../../packages/factory-mcp/src/server.ts) · [Session handoff](../../packages/factory-mcp/src/session-request.ts) · [Worker routes and gateway](../../packages/sync/src/contract.ts)

## Decision

A review owns a **new read-only lease**. A human controller owns **temporary command authority inside one existing attempt lease**. An HTTPS device proves **which worker** made a call. Only the coordinator can assign that worker a lease or admit a human action. Keep the existing single writer, fence, and artifact-binding rules. [Worker leases](0014-coordinator-workers.md) · [Preview and session boundaries](0020-previews-and-joining.md)

### 1. Review the recorded head (P3-21)

Use the run's recorded `git/change` artifact. The review target is the pair of its content hash and its `git.headSha`. Eligible means the change is current, open for review, pending approval or approved and still awaiting application. Recheck eligibility in the transaction that queues it, at handover, before publishing and on viewer admission. A head replacement, closed review, cancel or start of apply ends the preview. Approval of the same head can leave it open.

Proposed additive wire types below use existing schema scalar names. JSON objects reject unknown fields. The paths in this section and §2 are relative to `TEAM_API_ROUTES.runPreviews`'s run root (`…/runs/:id`). Mutating browser requests use the team's authenticated action and CSRF checks. Identity, repository, runner, lease, command and deadline are coordinator selections.

```ts
type ReviewTarget = { artifactHash: Sha256; headSha: GitSha }
type StartReview = ReviewTarget & { key: Id }
type ReviewView = ReviewTarget & {
  reviewId: Id; stage: StageInstance; requestedBy: Principal
  state: "queued" | "starting" | "open" | "closed" | "failed"
  expiresAt: number; previewId?: Id; url?: string
}
type ReviewAssignment = {
  claimId: string; reviewId: Id; runId: RunId; stage: StageInstance
  lease: LeaseGrant; target: ReviewTarget; repo: string
  runner: RunnerSpec; fetch: GitSession
}
type ReviewLink = ReviewTarget & { reviewId: Id }
```

- `POST /previews` takes `StartReview` and returns 202 with `ReviewView`. Allow a principal with `read` on this run, including a reviewer. Atomically coalesce by run, stage and current target. Return the same review on a retried key even after close. Reusing a key for different bytes or naming a superseded target yields 409. `DELETE /previews/:reviewId` stops a review idempotently (204) for its requester or a run steerer. `GET /previews` retains `previews: PreviewView[]` and adds optional `reviews: ReviewView[]`. Only an open view contains a URL.
- Add optional `WorkerHello.reviewPreview?: true`. Capable workers use `POST /sync/v1/worker/reviews/claim` with `WorkClaim` and receive `Result<ReviewAssignment | null, WorkerRefusal>`. Claim, heartbeat, close and recovery use ADR-0014 fence and retry rules, on a separate review lease stream. Reserve one agent slot atomically across both claim paths, including exclusive-pool and resource checks. A review cannot report an agent outcome, publish artifacts or advance the workflow. Its fenced renew/release and preview reports use the existing worker routes with dispatch on lease kind. Queue for at most five minutes. Use normal worker heartbeats and TTL, bounded by runner lifetime and a 30-minute hard cap from claim.
- Take the runner and image from the trusted, pinned run configuration. Require an isolation provider with a read-only mount and a reachable gated preview. Prefer an eligible solo or tailnet worker for this version. An HTTPS-only worker can run attempts and control sessions but advertises no review preview without an authenticated viewer ingress. Expose the reason in the UI if no worker supports the requested runner.
- Worker fetches through a fetch-only git session, verifies the object ID, then mounts a detached checkout read-only. Put build output, dependency caches and temporary files on separate disposable volumes. Run permitted setup and the pinned `RunnerSpec.preview.command` there, wait for `ready_path` or port readiness, then publish. Missing command is an explicit unsupported review (attempt previews still allow it). No harness, write ref, model token, Factory MCP session, host socket or production secret enters this sandbox.
- Extend only `RunnerPreview.properties` with the optional member below. The hook is the name of an operator-installed provider in the runner's allowlist. It cannot be a script or provider credential supplied by the reviewed commit.

```json
{"db_branch":{"type":"object","additionalProperties":false,"required":["hook"],"properties":{"hook":{"type":"string","pattern":"^[a-z][a-z0-9_]{0,62}$"}}}}
```

  Provider contract: `ensure({reviewId, headSha, expiresAt}) → {branchId, binding}` and `drop({reviewId}) → void` are idempotent. Record creation intent by review ID before I/O. Only the preview gets the short-lived branch binding, through a private runtime mount. The provider provisions from an approved sanitized dataset, isolates writes to that branch, and enforces its own TTL. The reviewed app cannot create branches or reach the parent database. On every terminal path, withdraw viewer access first, terminate processes, revoke the binding and fetch grant, destroy mounts and drop the branch. Persist the cleanup intent before calling the provider. Require idempotent create/drop keyed by review ID, a provider-side expiry at the lease cap and branch-scoped access in the sandbox. The restart sweep retries drop even if creation succeeded before its reply was recorded. A failed hook fails the preview.

- Keep `preview.opened` and `preview.closed` v1 payload fields. Add optional `review: ReviewLink` to both and to `PreviewView`. Absence means attempt preview. Opening still records stage, lease, node, port and validated URL once per `pv:<leaseId>:<port>`. Add optional `reviewReason: "stopped" | "superseded" | "applied" | "expired"` to close details, retaining the existing reason enum (normal stops use `canceled`, expiry uses `lease_lost`). Record queue/start failures in the durable review record even if no URL ever opened.
- The worker's private preview gate calls `previewViewer(worker, fence, {previewId, identity})`. Use trusted WhoIs, reject tagged nodes, resolve with `DirectoryView.resolve`, check current `read` and the exact live review. Drop factory cookies/identity headers in both directions, retain anti-framing, and close upgrades/streams on invalidation or expiry. A shared URL conveys no authority. In solo mode the existing owner-loopback boundary applies. The review card displays the short SHA, readiness/failure and expiry, opens the validated URL in a new tab and offers Stop to an authorized actor.

### 2. Take and release control of a running attempt (P3-21)

Use a command console in the Sandbox tab. It supports shell commands and workspace edits inside the sandbox, with bounded UTF-8 output. A command is one non-interactive process group. This gives the worker a definite completion and cleanup boundary. Only advertise `WorkerHello.commandControl?: true` for an isolated provider/driver pair that can interrupt and resume a turn, contain descendants and establish a single writer. An attempt running directly on a user's host is ineligible.

```ts
type Take = { leaseId: LeaseId; key: Id }
type ControlRef = { leaseId: LeaseId; controlId: Id }
type ControlView = ControlRef & {
  holder: Principal; state: "pausing" | "held" | "closing"
  expiresAt: number; maxExpiresAt: number
}
type RunCommand = ControlRef & { key: Id; command: string }
type EndControl = ControlRef & { key: Id; disposition: "resume" | "submit" }
type ControlDirective = ControlRef & (
  | { op: "pause" | "quiesce" | "resume" | "submit" }
  | { op: "exec"; seq: number; command: string }
)
type ControlReply = ControlRef & (
  | { op: "paused" | "quiesced" | "failed" }
  | { op: "output"; seq: number; chunk: number; text: string }
  | { op: "done"; seq: number; exitCode: number }
)
```

1. `POST /session/control` takes `Take` and returns 202 with `ControlView`. Check the server-proved person with `canActAs` and `requireSteerer` in the same transaction as the current run, attempt fence and exclusive holder reservation. Team ownership is exact requester identity plus `runs.act_own`, or `runs.act_any`. Refuse a second controller, a stale lease, or a lease already reporting/handing back (409). Race take against apply in the same run transaction: once apply is admitted, take is ineligible. Pin the specific branch lease in fanout. Show Pausing until the worker confirms the running turn and any writable descendants stopped. Preserve its harness resume handle and workspace. If quiescence cannot be proved, fail the handoff and terminate the attempt safely.
2. The worker initiates long polls, including during a hold. Add `POST /sync/v1/worker/control/poll {fence, after: number, waitMs: number}` returning `{cursor: number, directive: ControlDirective | null}`, and `POST /sync/v1/worker/control/reply {fence, reply: ControlReply}` returning `{accepted: true}`. Fence, worker, current hold, expected transition and cursor/sequence must match. Keep normal lease renewals independent of a blocked poll. Persist admission/sequence receipts, and execute each command at most once. A lost worker execution receipt leaves the command outcome unknown and closes the console. Never replay an ambiguous shell command.
3. On `paused`, recheck the user's proof/authority and lease. Atomically transition to held, append `session.control_taken`, and add the principal to the run's exclusion projection **before admitting the first command**. The hold consumes the existing attempt's slot and path reservations. Its own TTL is 60 seconds, renewed by an authenticated holder heartbeat every 20 seconds, with an immutable 15-minute cap from take. Each command and heartbeat requires the same holder, live fence and current steering rights. The hold's deadline is also bounded by the attempt, reservation and budget deadlines. A worker heartbeat alone cannot renew a human hold.
4. `POST /session/control/heartbeat` takes `ControlRef` and returns `ControlView`. `POST /session/control/commands` takes `RunCommand` and returns `{seq: number}`; admit one outstanding command (4 KiB max). `GET /session/control/:controlId/output?after=<cursor>` is holder-authorized SSE of redacted `output` and `done` replies with monotonically increasing event IDs. The worker can poll only its own live fence. No browser connects to the worker. The console shows holder, countdown, current command and explicit Resume/Submit actions. Stop live guidance, harness writes and normal outcome processing during a handoff. Maintain attempt time and cost limits throughout.
5. Record command admission before dispatch, including principal, run, stage, lease, hold, sequence, time and redacted command. Record ordered stdout/stderr chunks and exit/outcome in a restricted audit transcript, using the worker's secret guard **before** output crosses the worker boundary. Redact input at the coordinator before persistence or dispatch. Refuse commands containing registered secrets. Strip terminal control sequences, suppress binary/uninspectable output and scan across chunk boundaries. Keep raw bytes out of logs, buffers exposed to clients, events and traces. Bound each command to 60 s and 1 MiB of recorded output, with a one-chunk acknowledgement window (16 KiB/chunk). On audit loss, overflow or redaction failure, stop execution and record the reason. A crash leaves an explicit incomplete entry. Display only acknowledged audit output.
6. `POST /session/control/release` takes `EndControl` and returns 202. Serialize release against input, reject new commands, cancel the active process group and prove its descendants have stopped. On worker `quiesced`, close the hold before resuming a fresh turn on the saved harness session or invoking the existing submit/report path. Send the worker a quiesce directive first, then a resume or submit directive with a new cursor after durable close. Expiry, role loss and disconnect beyond TTL select resume if safe. A lost attempt fence, uncertain process cleanup or failed resume tears down the sandbox and follows ordinary loss/retry. A worker enforces both deadlines locally during partitions, and waits for coordinator confirmation before allowing a new writer. Duplicate release returns the original receipt.

**Attribution is mandatory even when the console was never used.** Add these event payloads (v1, run stream) and one optional approval-party field:

```ts
type ControlTaken = ControlRef & {
  runId: RunId; stage: StageInstance; holder: Principal; maxExpiresAt: number
}
type ControlReleased = ControlRef & {
  runId: RunId; stage: StageInstance; holder: Principal
  reason: "resume" | "submit" | "expired" | "revoked" | "lease_lost" | "failed"
}
// ApprovalParties addition
type ContributorParties = { contributors?: Principal[] }
```

The envelope actor of `session.control_taken` is the coordinator-authenticated user. For `session.control_released` use the releasing user for explicit release, the scheduler system actor for automatic release, and always include the original human holder. Fold every taken holder into a monotonic set in run replay. Release, later pushes, replacement leases, retries, new heads and coordinator restart never subtract a contributor. Historical runs start with an empty set. Read this set transactionally at approval open, at each vote, on quorum recomputation and immediately before authorizing apply. Invalidate any now-ineligible earlier vote, including votes on a parallel branch. If quorum no longer holds, reopen approval before application.

Workflow `parties`, the simple policy, `packages/approvals` resolution, GitHub reviews, delegated approvers, fallback owner, gate overrides and final authorization must all apply the unconditional contributor exclusion. Use `sameParty` / `DirectoryView.samePerson` with historical bindings, or solo account comparison. Neither a custom policy omitting `last_pusher` nor a different channel can waive it. If everyone eligible contributed, approval remains blocked. Retain the existing requester/agent/last-pusher rules. Mere guidance keeps its ADR-0020 behavior.

All pushes, including console pushes, use the lease's scoped git session and only its assigned ref. Freeze it at report, reconstruct the artifact from accepted push evidence, reject differing reports, verify in the independent verifier sandbox and bind approval to the exact artifact hash. A head change invalidates earlier gates/approvals per existing rules. Submit grants no approval or apply authority.

### 3. HTTPS workers and the two MCP audiences (P3-22, M3)

**Control plane.** On an operator-configured HTTPS coordinator, mount the existing `WORKER_ROUTES.*` through `workerRoutes` with `httpsAuthenticator` and `httpsReauthenticate`. Preserve v1 signed-body admission, size limits, receipts, worker/replica separation and long-poll reauthentication immediately before handover. Keep the host's 0600 Ed25519 device key outside every sandbox. Require verified server TLS (system or configured CA and hostname). Optional private-CA mTLS adds client certification at the TLS listener, with certificate identity bound to the enrolled device, alongside the device signature. Use the configured origin and refuse redirects.

Enable `factory node token worker` in the CLI and owner-only node-admin issuer only after both worker routes and the streaming plane are ready. Mint the existing `NodeGrant {role:"worker", pools?:string[], tags?:string[]}` through an expiring single-use join token. Consume and bind to node and key fingerprint atomically. Signed join proves possession. Match offered pools by intersection and assign tags solely from the stored grant. Reject a different key under the same node and stale grants after retirement/forget. A worker can neither read replica logs nor mint tokens. Disable new handovers if the data plane fails readiness.

**Streaming plane.** Keep sync JSON separate from stream bytes. Add a dedicated configured HTTPS data origin and opt-in assignment member `WorkerAttemptAccess.httpsRelay?: {origin:string; grantId:string}`, returned only over authenticated control-plane TLS to a capable worker (`WorkerHello.httpsRelay?: 1`). Add `DataPlaneGrant.device?: {node:NodeId; key:Sha256}`: presence requires HTTPS device proof and `peerId === device.key`; absence continues to require tailnet WhoIs on the tailnet listener. The coordinator installs one `dp:<leaseId>` grant after checking the fence, before handover, for the exact peer, git session, model bearer and/or MCP gateway bearer. Return the minimum confirmed remaining time, as on the tailnet.

The worker's per-lease local relay originates end-to-end TLS 1.3 to the data origin. Use a distinct Ed25519 admission message for streaming, so uploads need no precomputed body digest. On this listener only, sign UTF-8 `JSON.stringify` of the following ordered array of strings (no whitespace):

```text
["factory-relay-v1", origin, node, keyFingerprint, grantId, method,
 rawPathAndQuery, contentTypeOrEmpty, sha256HexOfAuthorizationOrEmptyString,
 sha256HexOfXApiKeyOrEmptyString, unixMsDecimal, nonceBase64url, tlsExporterBase64url]
```

Hash the exact Authorization field or the empty byte string. Use device v1 public key, node, time, nonce and signature header encodings, plus `x-factory-grant` for grantId. Both endpoints derive 32 bytes from the **same** established connection with TLS exporter label `EXPORTER-agentrail-relay-v1` and empty context. Disable early data. Never forward proof headers from the sandbox. Verify before reading body bytes or opening an upstream. Reject duplicate security headers, stale time (60 s window), reused per-device nonce, invalid signature, wrong exporter, unknown/revoked binding, non-worker role, stale grant or mismatched lane credential. Use a bounded replay cache that fails closed at capacity. The signed request authorizes one stream on this connection. TLS authenticates ordered body bytes and the streamed response. Terminate TLS at the verifier, including when deployed behind TCP passthrough. No intermediary may supply an exporter or trusted identity header.

Retain the Go relay's independent raw-path checks on both sides and fixed upstreams. Stream with backpressure, bounded buffers, abort propagation and immediate SSE flushing. Set connect/header/idle limits and per-grant concurrency limits. Strip device, forwarding, cookie and hop-by-hop headers, and prevent logging of raw git URLs or bearer/header values. Forward only lane-required credentials.

| Worker request | Additional admission and fixed coordinator target |
| --- | --- |
| GET `/git/<session>/<secret>/info/refs?service=git-upload-pack` or `git-receive-pack`; POST corresponding pack path, no query | Session ID on this grant, valid scoped secret at git proxy. Fetch-only sessions cannot advertise or run receive-pack. Existing ref and frozen-evidence checks apply. |
| `/model/anthropic/*`, `/model/openai/*` | Existing model proxy method/path policy and exact lease model credential. The upstream provider credential remains at the coordinator. |
| `/mcp` on the **data origin**, existing gateway methods, no query | Exact lease run token and configured pinned gateway TLS front. Preserve broker scope and expiry. |

Reject CONNECT, upgrades, encoded traversal/separators, ambiguous paths and unknown routes at either hop. Each stream is bound to a cancellable grant context. The coordinator renews only against the live fence, with `expiresAt <= maxExpiresAt`. Each enforcer lapses independently. Release/cancel/retire or generation loss aborts in-flight streams, revokes upstream sessions and writes a revocation tombstone through the original immutable `maxExpiresAt`. A delayed install/renew cannot resurrect it. Start closed after restart or promotion until live grants are reconciled under current authority. Losing contact can only shorten service to the last confirmed deadline.

**Factory MCP off-host listener.** Mount `POST /mcp` separately on an explicitly configured **Factory MCP origin**, through the CLI's real HTTP adapter to `wireFactoryMcp` and `coordinatorMcpHandler`. Team tailnet ingress uses the private factory-net socket and validated WhoIs peer. Direct HTTPS uses verified server TLS and an authenticated enrolled client (a host-side signing adapter for MCP clients that cannot sign device requests). The adapter keeps its credentials outside the workspace and authenticates its local caller via an owner-only socket or a per-session loopback bearer. It signs bounded Factory MCP POSTs with v1 device proof and the Factory MCP listener's own challenge, honors the SDK's 33 MiB cap, and pins its configured origin. Bind the allowed off-host peer at owner issuance (`sessionRequest.peer?: {transport:"https"|"tailnet"; key:string}`, copied to the session grant). Require its proof **and** the opaque Factory session bearer on every off-host request including list/initialize. Session issue/revoke stays on the owner socket or existing solo owner channel.

Add optional `publicOrigin?: string`, `allowedOrigins?: readonly string[]` and `extraTools?: readonly ExtraTool[]` to CLI wiring. The operator supplies distinct exact origins for the two listeners. Construct the handler Request URL from the validated listener authority plus the exact path. Reject unexpected Host/SNI, forwarded host, userinfo, query, fragments, redirects and wildcards. Preserve and check any browser Origin against the selected request origin. Pass the allowlist and operator-registered tools through **both** handler construction paths. Extensions still require their declared session scope, validated arguments and lease checks for mutations. Clients cannot register tools.

Issue a canonical `${publicOrigin}/mcp` URL for a bound remote session and the current loopback URL for a local one. Add `sessionResponseFor(expectedOrigins)` for the issuer/CLI. Accept the existing loopback URL or the exact canonical HTTPS endpoint independently configured by the owner for that peer, including a tailnet HTTPS name. Never build the allowlist from the returned URL. Retain the bearer shape, expiry, no-store response and 0600 CLI handoff. For a git-producing external claim, the host adapter also presents the claimed session's scoped git remote on local loopback through the authenticated lease relay. Associate its grant with the proven peer and MCP worker's underlying live fence. Refuse the claim before handover if this route is unavailable.

Use the same durable `issueHeld`, `heldFor`, authenticate and revoke registry for local and remote Factory MCP. An owner session with the work.claim scope holds its run. A concurrent claim-capable issue returns 409, while a read-only session consumes no hold. All schedulers honor the hold, and an existing live attempt keeps its fence. Delegated children retain only narrowed scopes/TTL/peer and inherit no exclusive hold. Revoke/expiry releases the hold, cancels session access and fences further tool effects. A work claim or submission still needs its own live attempt lease. A session hold cannot take interactive control. The gateway run token and the external session bearer are never interchangeable.

## Consequences

P3-21 needs coordinated additions to runner/event/read schemas, generated contracts, workflow dispatch and replay, approvals, sandbox drivers, worker transport, team API and Sandbox/review UI. P3-22 owns listener and CLI composition, device enrollment, the streaming adapter and shared Go/TS wire fixtures. Land shared types before producers. Advertise optional features only after both ends implement them. Existing runner manifests, old events with no review or contributor fields, non-advertising workers, solo loopback and tailnet leases retain their existing behavior.

## Verification conditions

| Gate | Required evidence before enabling in a release |
| --- | --- |
| Review target and lifecycle | Start from pending and approved heads on a fake forge. Move the ref between request and checkout. Only the requested object may be served, and supersession closes even a connected viewer. Duplicate starts consume one slot. Assert read-only checkout, writable scratch, no harness or push, no URL before readiness. Stop, failure, expiry, cancel and crash after DB creation all converge on one dropped branch and released capacity. |
| Viewer boundary | Through the assembled gate, resolve an authorized reader and reject a tagged device, forged identity, cross-run preview, stale fence and revoked reader. Test cookie stripping, anti-framing, secret-free URLs and stream cutoff. Verify UI request/open/stop and explicit unsupported state. |
| Control and evidence | Race two steerers, simultaneous report/take and release/command; only one writer wins. Exercise pause failure, dropped acknowledgements, failed audit, split secret across output chunks, killed descendants, disconnected holder, early role loss, hard cap, restart and stale poll. Verify slot accounting, redacted ordered audit and same-session resume or normal frozen-evidence submit. |
| Independence | Two distinct human controllers edit in succession, then the agent pushes. Both, their historical aliases and alternate forge channels are denied at approval, waiver and fallback, including after replay/retry or a permissive custom policy. An unrelated eligible person approves only the independently gated hash. Supersede that head and prove the old vote cannot apply it. |
| HTTPS worker | With no tailnet, enroll once, match only granted pools/tags, claim, renew, push and report using the actual CLI/listeners against fake upstreams. Reject replica, self-asserted tag, replay, body tampering, wrong key/cert, revoked long poll, stale fence and a mismatched TLS exporter. Compare Node/Bun/Go proof vectors. |
| Streaming and revoke | Stream a pack larger than the sync buffer ceiling and a slow SSE completion. Verify first byte before EOF and bounded memory under backpressure. Revoke or expire while streaming each lane. Verify both ends close, a delayed install cannot reopen, and traversal, foreign grant, token swap and cross-session git are refused. |
| M3 through production wiring | Issue on owner channel, validate off-host URL, initialize/list/call a scoped extra tool and complete a fenced git claim/submit through the configured tailnet and HTTPS frontends. Check wrong Host/Origin, unconfigured origin, revoked session, wrong peer, gateway bearer and missing tool scope. Race a local worker, a second owner session and a delegated child against the active hold. Repeat with the existing loopback client. |

## Not verified and open questions

This ADR records a design. TLS exporter parity across the deployed runtimes, cancellation under real git load, provider process quiescence, live harness resume and DB-provider cleanup still require implementation evidence. Which DB provider ships first, and which provider/driver pairs can prove quiescence, remain open. A runner without its required DB hook or an unqualified control provider must report the feature unavailable. Whether passive guidance should also exclude its author remains the separate ADR-0020 owner decision.

**GO WITH CONDITIONS** for P3-21 and P3-22 implementation. Enable each capability only when its gates above pass. **NO-GO** for enabling HTTPS worker tokens without fenced streaming revocation, human input before durable attribution, or an off-host MCP path that bypasses its session hold.

### P3-R2a binding revisions (M2, M4–M6, L5–L6)

- **Role & fence alignment (M2):** Enrolled off-host Factory MCP peers use `NodeRole` `"mcp_client"` (unified in ADR-0021). Coordinator promotion invalidates all remote Factory MCP sessions, review leases, HTTPS data-origin grants, and control holds.
- **Credential suspension during control hold (M4):** While a human holds interactive control, suspend the attempt's model-proxy, MCP gateway, and Factory MCP lanes (leaving only the scoped git session active), and re-enable them only upon clean resume. Verify in the Control acceptance gate.
- **Unconditional contributor exclusion (M5):** Add `"contributor"` to the always-on exclusion set in `effectiveExclusions` (`packages/approvals/src/policies.ts`, alongside `"agent"`). The decider MUST read contributors directly from the run projection (never relying solely on optional caller input), and MUST disable earned-autonomy auto-approval whenever the contributor set is non-empty. Do not advertise `commandControl` in solo mode (where the sole owner would self-exclude from approving).
- **Control audit transcript storage (M6):** Store the control console audit transcript as a restricted artifact (`artifact.recorded@2`, slot `"control_transcript"`, retention class `"restricted_artifacts"`), with only a digest-only admission event in the run stream.
- **Anthropic header binding, TLS termination & preview caps (L5–L6):** Bind both `Authorization` and `x-api-key` digests in the `factory-relay-v1` signed array (above). The coordinator's HTTPS data-plane listener terminates TLS 1.3 and verifies signatures/exporters; the worker's relay originates TLS 1.3 and signs. Cross-runtime TLS exporter parity (Node 24 / Bun 1.4.5 / Go) is the first deliverable of P3-22. Enforce per-principal (default 2) and team (default 5) concurrent review-preview caps with scheduling priority strictly below agent attempts.
