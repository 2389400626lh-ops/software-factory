# P2-R3 Full Phase 2 Review (`agentrail-co/software-factory`)

> **Wave 4's P2-R3** (Gemini 4 Neon), the whole of Phase 2, at `f67d77f`. The review is below as written.
> **What happened next:**
> - P2-49 fixed H1, H2, H3, M2 and M5;
> - P2-F79 fixed M1, M3, M4, M6 (except the README) and L1–L4;
> - lead `d2f53bc` fixed the README part of M6, and P2-F78 fixed L6;
> - L5 is accepted and carried to the v1beta1 freeze;
> - P2-R1b and P2-R2b re-checked these fixes.


- **Reviewer:** P2-R3
- **Reviewed commit:** `f67d77f` (`Merge P2-40b: spawn, path reservations, the coordinator's half of sessions and previews`)
- **Scope:** Full Phase 2 review across three lines:
  1. Every credential's path across machines
  2. Contracts against implementations (`workflow`, `contracts/api`, `sync`, `gates`, `verify`, `schemas/v1beta1`)
  3. "What Phase 2 doesn't promise" (`docs/phase-2/plan.md:79–90`) against the UI, CLI, and `README.md` (and the reverse: what the UI/fixtures/CLI present as working vs. what the code actually does)

---

## Verdict

**Not ready for Wave 5 exit as of `f67d77f` — three Wave 4 integration gaps block exit (`H1`–`H3`), plus six medium issues (`M1`–`M6`) should land before cutting Phase 2.**

The core security model and architecture across Phase 2 are strong: long-lived credentials stay at the coordinator, `SecretGuard` redacts forge tokens and git session URLs before live session events and transcripts, `worker-preview.ts` strips `factory_owner` cookies on both HTTP and WebSocket upgrades, `AccessRecord` and `model-leases.json` keep secrets off disk/replicas, broker refresh tokens and pending access-token revocations are AES-256-GCM encrypted in `vault.enc` with keys outside `stateDir`, and every one of the 81 catalog event types has a Timeline sentence in `contract-map.ts`.

What **blocks Wave 5 exit** right now are three broken seams where Wave 4 modules were built and unit-tested in isolation, but not wired across the package boundary:

1. **`H1` — Remote tailnet worker previews always fail on MagicDNS tailnets:** `wirePreviews` publishes on `self.dnsName`, but `tailnetAuthenticator` + `grantOf` drop `WhoIs.node.dnsName` (`tailnetNames` is never set anywhere in production), so `dispatch.ts` refuses every MagicDNS preview URL.
2. **`H2` — Spend-window budget blocks are dropped by the server projection:** `packages/server/src/projection.ts` omits `blocked.budget`, so `BudgetsScreen` ("Refused at admission") and `AgentDecisionTab` ("Start over budget") never render on a real coordinator (they work only in demo fixtures).
3. **`H3` — Path reservations are never wired into `factory up`:** `contextReservations` (`packages/workflow/src/reservations-context.ts`) and `dispatcher.reserveThrough` have zero call sites in `packages/cli/`, so partitioned fanout branches never reserve paths, never block on overlapping conflicts, and never populate cross-run intent briefings.

Once `H1`–`H3` (and ideally `M1`–`M6`) are fixed and covered by integration tests, Phase 2 is ready for Wave 5 exit.

---

## Line 1: Every Credential's Path Across Machines

### Credential Path Table

| # | Credential | Created / Provisioned | Stored at Rest | Transports & Machine Boundaries Crossed | Where Used | Never Appears In (Verified) | Lapse / Revocation | Gaps / Risks |
|---|---|---|---|---|---|---|---|---|
| 1 | **GitHub App private key (PEM)** | `factory github-app create` / import (`packages/github-app/src/credentials.ts`) | Coordinator only: OS Keychain / secret store or `0o600` file via `platformCredentialStore()` (`packages/github-app/src/store.ts`); outside `stateDir` | Never leaves coordinator machine | Coordinator signs short-lived RS256 App JWTs (`appTokenProvider`, `up-verify.ts:70`, `gate.ts:125`) | Workers, replicas, sandboxes, browser, events, blobs, logs | App deletion / key rotation on GitHub; JWTs live ≤10 min | Clean |
| 2 | **GitHub installation token / `GITHUB_TOKEN`** | Minted on coordinator via App JWT (~1 h TTL) or env `GITHUB_TOKEN` | In-memory only on coordinator (`packages/cli/src/up-agents.ts:1001-1018`) | Coordinator → `factory-net` git-proxy over `0o700` Unix socket (`git.sock`, `up-git-proxy.ts`); coordinator → `api.github.com` over HTTPS (`gitAuthFor` origin-checked at `gate.ts:137-146`) | Coordinator GitHub API, host-side git fetches, coordinator `factory-net` git-proxy upstream git | Workers (`worker.ts:428` refuses), replicas, sandboxes (`SecretGuard.addCredential` in `executor.ts:998` + `CREDENTIAL_SHAPES`), browser, events, blobs, transcripts | ~1 h GitHub TTL; `gitProxy.close` drops upstream cred; static `GITHUB_TOKEN` re-read every 30 min | Clean |
| 3 | **Git proxy session URL & secret** | Coordinator `factory-net` git-proxy (`POST /git/sessions`, `go/factory-net/internal/gitproxy/session.go`) | Memory in `factory-net` git-proxy + coordinator `replies` cache (until 1st renewal); `up-git-proxy.ts:349` persists only `{pid, sessionsUntil, generation}`; `AccessRecord` (`dispatch-records.ts`) stores only `sessionId` | Coordinator → local worker (`unix:`) or remote worker (**tailnet WireGuard** sync, `AttemptAccess.git.remoteUrl`) + coordinator → `factory-net` data-plane (`gitSessionId`); worker rewrites host to `--relay` (`relayGitRemote`, `packages/net/src/data-plane.ts:84-108`) | Sandbox runs `git fetch/push` through worker relay/loopback → data plane → coordinator git-proxy | Replicas, events, blobs, `AccessRecord`, transcripts (`SecretGuard.addRedaction(sessionUrlSecrets(...))` runs before `onEvent`, `executor.ts:1394-1410`), `fileOutbox` | Lapses at lease expiry + 1 TTL (capped at hard cap + 1 TTL); frozen on report, revoked on close/sweep; data-plane grant lapses on `factory-net`'s clock | **`M1`:** `worker-args.ts:136-142` allows non-loopback `http://` `--relay`, so `relayGitRemote` transmits the git session secret over cleartext HTTP |
| 4 | **Model provider API keys** (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, …) | Operator env or secret store on coordinator (`packages/cli/src/up-model-proxy.ts`) | Env / OS secret store on coordinator only; never in `stateDir` | Coordinator model-proxy → upstream LLM API over HTTPS only | Coordinator model-proxy only | Workers, replicas, sandboxes (`findRawCredentials` + `CREDENTIAL_SHAPES` in `secrets.ts`), browser, events, blobs, logs | Operator rotation | Clean |
| 5 | **Model-proxy lane/run token (`sfrun_<64 hex>`)** | Minted on coordinator in `modelProxy.registry.issueLease` (`packages/model-proxy/src/registry.ts:286-333`) | Coordinator `model-leases.json` stores **SHA-256 hash only**, never plaintext (`registry.ts:281,375`); `AccessRecord` stores only `model.id` (`mt:<leaseId>`); worker holds in memory (`worker.ts:327`) until lease ends | Coordinator → worker (`unix:` or **tailnet** sync, `AttemptAccess.model.token`); coordinator → `factory-net` data-plane grant (`modelToken`, `up-serve-workers.ts:373`); worker Docker egress gateway or `keySwapForwarder` swaps `MODEL_PROXY_PLACEHOLDER_KEY` → `sfrun_` and forwards to `--relay/model` or `--model-proxy` | Worker egress gateway / `keySwapForwarder` authenticates to coordinator model-proxy | Sandbox (only sees `MODEL_PROXY_PLACEHOLDER_KEY`), replicas, events, blobs, transcripts (`CREDENTIAL_SHAPES` matches `sfrun_[a-f0-9]{64}`), `fileOutbox` | Lapses at lease expiry (capped at hard cap); renewed/revoked via `model.renew`/`model.revoke` with tombstones; worker forgets on report/release/refused renewal/deadline | **`M1`:** `worker-args.ts:136-149` allows non-loopback `http://` for `--relay` and `--model-proxy`. While Docker silently rewrites host to `127.0.0.1` (`up-docker-gateway.ts:167`), `keySwapForwarder` (SSH & local providers, `up-sandboxes.ts:149`) sends `sfrun_` over cleartext HTTP |
| 6 | **MCP broker vault master key (256-bit AES-GCM)** | Generated on first use via `up-secrets.ts` (Keychain or `0o600` file outside `stateDir`) (`packages/broker/src/encrypted-vault.ts:36-62`) | Keychain or `0o600` file (`O_NOFOLLOW`, uid & mode verified) outside `stateDir` | Never leaves coordinator | Encrypts/decrypts `vault.enc` (AES-256-GCM, 12B random nonce, AAD `ARV1`) holding MCP refresh tokens & pending issuance journal | State dir backups/replicas, workers, sandboxes, browser, logs, events | Operator rotation / deletion | Clean |
| 7 | **MCP upstream OAuth refresh tokens & short-lived access tokens** | OAuth 2.1 PKCE (`S256`) loopback browser flow or device flow (`packages/broker/src/oauth-onboarding.ts:43-291`) | Coordinator only: encrypted in `vault.enc` (`encrypted-vault.ts:64-137`) including `issuances` journal for crash-safe revocation | Coordinator broker ↔ upstream OAuth AS over HTTPS (`outboundTransport` + `allowedOutboundUrl`); broker → local `agentgateway` container over loopback/bridge HTTP (`POST /token`, RFC 8693, `up-mcp.ts:298-304`) authenticated by gateway `private_key_jwt`; `agentgateway` → upstream MCP server over HTTPS (DNS-pinned) | Broker refreshes short-lived access tokens (≤300 s default cap) and exchanges them only to coordinator's local `agentgateway` | Workers, replicas, sandboxes, browser, events, blobs, logs (`AuditEvent` never carries token material; provider error text never logged) | Lease/run end calls `broker.revokeLease` → RFC 7009 revocation (skipped when `revocationCascadesToRefreshToken` defaults `true`, `up-mcp.ts:136`; then bounded by `maxAccessTokenTtlSeconds`, default 300 s; sweep keeps expiry until `pendingUntil`) | Clean (default `revocationCascadesToRefreshToken: true` is documented in ADR-0006 / P2-R2c N1) |
| 8 | **MCP run token (signed JWT)** | Minted on coordinator in `wireMcp.openAttempt` (`packages/cli/src/up-mcp.ts:515-526`) with ephemeral per-process `runKey` | Memory only on coordinator (`wireMcp.bindings` / `serveWorkersMcp.leases`) and worker (`worker-mcp.ts`); never persisted to disk | Local attempt: coordinator Docker egress gateway injects `Authorization: Bearer` over TLS to coordinator `openMcpTlsFront` (`gateway.factory.internal`). Remote worker: coordinator → worker (`unix:` or **tailnet** sync, `LeaseMcpAccess.token`) + data-plane grant (`mcpToken`, `up-serve-workers.ts:496`); worker Docker egress gateway → worker `openWorkerMcp` TLS front → `--relay/mcp` → data-plane → coordinator TLS front → `agentgateway` | Authenticates lease to `agentgateway` (verifies against `RUN_JWKS`, exchanges at broker) | Sandbox (sees only `http://gateway.factory.internal:<port>/mcp`), replicas, events, blobs, logs, `fileOutbox`, `AccessRecord` | Ephemeral `runKey` invalidates all JWTs on coordinator restart; broker checks `runs.leaseDeadline` per exchange; `serveWorkersMcp` deletes on `model.revoke`; worker `openWorkerMcp` enforces dual-clock `LeaseDeadline` per request & cuts open streams on abort/expiry/report/release | **`M1`:** `worker-mcp.ts:235-236,294` checks only `relay.protocol === "http:"`, sending the MCP JWT in `Authorization: Bearer` over cleartext HTTP if `--relay` is non-loopback |
| 9 | **MCP internal keys (`clientKey`, `gatewayKey`, `runKey`, `adminKey`, `SESSION_KEY`, TLS front key)** | `clientKey` durable (`up-secrets.ts`); `runKey`/`adminKey`/`gatewayKey` ephemeral per `factory up` (`up-mcp.ts:260-264`); `SESSION_KEY` ephemeral per container (`up-mcp-docker.ts:169`); TLS front P-256 key generated via `openssl` in `0o700` dir and immediately unlinked (`up-mcp-http.ts:46-50`, `worker-mcp.ts:177-182`) | `clientKey` in coordinator secret store; `gateway-key.pem` (`0o600`) in `stateDir/mcp/launch-*` (bind-mounted read-only, cleaned on startup & shutdown); others memory-only | `clientKey` signs `private_key_jwt` to upstream AS over HTTPS; `gatewayKey` signs assertions inside gateway container; public `caPem` sent in `LeaseMcpAccess` for cert pinning | Coordinator MCP stack + worker local TLS front | Never leaves host (except public JWKS / `caPem`); `launch-*` outside replicated log | Ephemeral keys rotated every restart; `launch-*` swept on startup & close | Clean |
| 10 | **Factory MCP session bearer token** (43-char base64url) | Coordinator `POST /api/v0/factory-mcp/sessions` (`packages/factory-mcp/src/sessions.ts`) via owner socket (team) or loopback (solo) | Coordinator SQLite local `authority` bucket (`factory-mcp:sessions`) stores **SHA-256 digest only** (never replicated); CLI `--write` creates `0o600` (`O_EXCL`) file (`packages/cli/src/mcp-session.ts:182,204`) | Coordinator → CLI over `0o600` owner Unix socket or solo loopback; external MCP client → coordinator `factory-mcp` HTTP endpoint (`Authorization: Bearer`) | Authorizes external MCP client to claim/report/read one held run | Replicas, workers, sandboxes, browser, events, blobs, logs | Explicit bounded TTL + `POST /api/v0/factory-mcp/sessions/revoke`; CLI auto-revokes on write failure (`mcp-session.ts:210`) | Clean (see `L1` for 405 table) |
| 11 | **Owner login code & `factory_owner` session cookie** | `factory login` calls `POST /api/v0/login/code` over owner socket (`packages/cli/src/login.ts`); browser redeems `GET /login?code=…` on loopback → sets `factory_owner` (`HttpOnly; SameSite=Strict`, `+ Secure` if TLS) (`packages/server/src/app.ts:356-372`, `team.ts:90-128`) | Memory-only on coordinator (`sessions` in `team.ts`); never persisted, never printed to stderr (`login.ts` uses `FIXED` fixed-phrase diagnostics) | Owner socket → stdout link once → local browser loopback (`GET /login` returns 404 on tailnet listener, `app.ts:366`); cookie sent only on coordinator loopback browser requests | Authenticates local coordinator browser as owner in team mode | Tailnet listener (ignores cookie & refuses login exchange), preview apps (`worker-preview.ts:58-96,222` strips `factory_owner` from `Cookie` and `Set-Cookie` on HTTP and WebSocket upgrades), replicas, workers, sandboxes, events, blobs | Login code single-use, 120 s TTL; cookie 12 h TTL & cleared on restart | Clean |
| 12 | **Tailnet / `factory-net` credentials** (`TS_AUTHKEY`, `TS_CLIENT_SECRET`, tsnet node key, tailnet HTTPS cert/key) | Operator env/stdin (`factory-net enroll`, `go/factory-net/internal/node/node.go:60-75`) | tsnet state dir (`0o700`, `node.go:79`); optional operator PEM files (`expose_tls.go:69-75`); `TS_AUTHKEY`/`TS_CLIENT_SECRET` env only (OAuth errors sanitized at `node.go:101-103`) | `factory-net` ↔ Tailscale/Headscale control plane; WireGuard tunnels between peers | Peer identity (`WhoIs`) and WireGuard transport for sync, data plane, web UI, previews | Sandboxes, events, blobs, logs (`UploadLogs` off by default, `node.go:76-78`) | Tailscale node revocation / key expiry (`WhoIs` re-checked per request & on claim handover via `reauthenticate`) | Clean |
| 13 | **Device-key HTTPS sync credentials** (device Ed25519 private key, join token, coordinator TLS cert/key) | `factory node token` / `factory node join` (`packages/cli/src/node.ts`, `node-admin.ts`, `packages/sync/src/device.ts`) | Device private key in `0o600` file on replica; join token stored as **SHA-256 hash** in coordinator local bucket; coordinator TLS key in operator PEM files | Join token sent once over HTTPS (`POST /sync/v0/device/join`); subsequent sync calls carry Ed25519 request signatures over HTTPS (`packages/sync/src/https.ts`) | Authenticates HTTPS replicas (workers refused via `noWorkersOverHttps`, `up-serve-workers.ts:763`) | Events, blobs, sandboxes, browser, logs | Join token single-use, 15 min TTL; device revocable via `factory node forget` / `retire` | See `M6` (`factory node token worker` still mints tokens for refused HTTPS workers) |
| 14 | **Slack app token (`xapp-…`), bot token (`xoxb-…`), & Slack link codes** | Operator secret store (`up-secrets.ts`, `up-integrations.ts`); link codes generated in `up-people-links.ts` | Coordinator secret store (`0o600`/Keychain); `slack-links.json` (`0o600` private state) | Coordinator → `slack.com` API & Socket Mode WSS over HTTPS/WSS (`packages/slack/src/web-api.ts`); link URL sent via ephemeral Slack message → browser opens coordinator tailnet `/api/v0/link/slack` | Slack Socket Mode intake, approval buttons, DM notifications, account linking | Workers, replicas, sandboxes, events, blobs, logs | Operator rotation; link codes single-use & short-lived | See `L4` (`CREDENTIAL_SHAPES` omits `xoxb-`/`xapp-`) |
| 15 | **Linear API key & inbound push webhook signing secrets** (GitHub, Linear, Sentry, PagerDuty, Slack) | Operator secret store (`up-secrets.ts`, `up-integrations.ts`) | Coordinator secret store (`0o600`/Keychain); never in `stateDir` or events | Linear key: coordinator → `api.linear.app` over HTTPS; webhook HMAC signing secrets: never sent out, verified locally on deliveries pulled from relay (`packages/intake/src/push/signature.ts:143-150`) | Linear GraphQL client & inbound webhook HMAC-SHA256 authenticity checks | Workers, replicas, sandboxes, browser, events, blobs, logs, **relay** | Operator rotation (multi-secret sets supported for zero-downtime rotation, `matcher.ts:170-189`) | See `L4` (`CREDENTIAL_SHAPES` omits `lin_api_`) |
| 16 | **Relay account token & endpoint Ed25519 private key** | Operator account token for `registerEndpoint`; Ed25519 keypair generated on coordinator (`packages/relay/src/client.ts:47-66`) | Coordinator secret store (`up-secrets.ts`) | Account token sent once (`Authorization: Bearer`) to `POST /v1/endpoints` over HTTPS (loopback HTTP allowed, `client.ts:23-32`); private key never sent — signs pull/ack requests (`signedHeaders`) over HTTPS | Authenticates coordinator polling & acking on untrusted webhook relay | Workers, replicas, sandboxes, browser, events, blobs, logs, relay (public key only) | Endpoint revocation / re-registration | Clean |
| 17 | **Web Push VAPID private key & browser subscription keys (`p256dh`, `auth`)** | VAPID P-256 JWK auto-generated on first use (`up-integrations.ts:368`); `p256dh`/`auth` from browser `PushManager.subscribe` | VAPID private key in coordinator secret store; browser subscription endpoints & `p256dh`/`auth` in coordinator `stateDir/push-subscriptions.json` (`0o600`, local, not replicated) | Browser → coordinator `POST /api/v0/push/subscriptions` (authenticated user only, `push-routes.ts:79-100`); coordinator → browser push service over HTTPS (`allowedOutboundUrl` + DNS check) with VAPID ES256 JWT + AES-128-GCM minimal payload (`{runId, itemId, kind}`, `web-push.ts:25`) | Wakes subscribed browsers on inbox items | Workers, replicas, sandboxes, events, blobs, logs; payload omits titles/diffs/user names | Auto-removed on push 404/410 (`web-push.ts:76-82`) or user `DELETE /api/v0/push/subscriptions/:id` (own user only); cap 16/user | Clean |
| 18 | **Outbound webhook HMAC signing secrets** | Operator secret store (`integrations.webhooks`) | Coordinator secret store (`0o600`/Keychain) | Never sent on wire; signs `webhook-signature` (Standard Webhooks HMAC-SHA256) on coordinator → HTTPS destination (`packages/notify/src/webhook.ts:106-131`) | Receiver verification of outbound run-lifecycle webhooks | Workers, replicas, sandboxes, browser, events, blobs, logs, `deadLetters` | Operator rotation | Clean |
| 19 | **LLM Judge proxy token (`FACTORY_JUDGE_PROXY_TOKEN`)** | Operator env (`packages/cli/src/gate.ts:151`) | Process env on coordinator / `factory gate run` host | Coordinator → `FACTORY_JUDGE_PROXY_URL` (`createProxyJudgeModel`, `gate.ts:175`) | Authenticates LLM judge gate calls | Workers, replicas, sandboxes, browser, events, blobs | Env rotation | Pre-existing Phase 1 note: `gate.ts:149-176` does not enforce HTTPS/loopback on `FACTORY_JUDGE_PROXY_URL` |
| 20 | **SSH pool credentials** | Operator-managed SSH key / agent (`packages/cli/src/up-ssh.ts`) | Operator host outside factory | Worker/coordinator → attested SSH VM (`ssh`); model & git traffic travel via SSH reverse loopback tunnels to `keySwapForwarder` / git proxy | Runs agent sandbox inside restricted SSH VM (ADR-0012) | Replicas, events, blobs, browser, sandbox | Operator SSH key management | **`M1`:** `keySwapForwarder` sends `sfrun_` over cleartext HTTP if `--relay`/`--model-proxy` is non-loopback |

---

## Line 2: Contracts Against Implementations

### Summary of Contract Audit Results

1. **Routes (`API_ROUTES`, `TEAM_API_ROUTES`, `SYNC_ROUTES`, `WORKER_ROUTES`, `DATA_PLANE`):**
   - All 13 `API_ROUTES` and all 18 `TEAM_API_ROUTES` match character-for-character between `packages/contracts/src/api.ts`, `packages/server/src/*.ts`, and `apps/web/src/data/http-client.ts`.
   - All `SYNC_ROUTES` (`hello`, `log`, `commit`, `blob`, `worker`) and all 14 `WORKER_ROUTES` (including `blackboardRead`/`Append`, `previewOpened`/`Closed`/`Viewer`, `sessionEvents`, `guidanceDelivered`) are both called in `worker-client.ts` / `replicator.ts` and served in `routes.ts` / `worker-routes.ts`.
   - **Gaps found:**
     - **`M3`:** `connectionRoutes` solo check (`app.ts:727`) uses `!team` instead of `!teamMode`, breaking `GET /api/v0/connections` and `POST /api/v0/connections/:server/:scope/:flow` (404) when `--serve-workers` runs before `factory team init`.
     - **`L1`:** `packages/server/src/app.ts:742-775` omits `TEAM_API_ROUTES.factoryMcpSessions` and `TEAM_API_ROUTES.factoryMcpSessionRevoke` from the 405 `allowed` table, and puts `connections`/`connect` inside `if (team)` so wrong HTTP methods return 404 instead of 405.
2. **Wave 4 coordinator wiring (`packages/workflow/src/contract.ts`, `packages/sync/src/contract.ts`, `packages/cli/src/up-agents.ts`):**
   - **`H1`:** `WorkerGrant.tailnetNames` (`packages/workflow/src/dispatch.ts:297`) is never populated by `tailnetAuthenticator` (`packages/sync/src/tailnet.ts:242-255`) or `grantOf` (`packages/sync/src/worker-routes.ts:86-95`), even though `WhoIs.node.dnsName` is returned by `factory-net` and used by `wirePreviews` (`packages/cli/src/up-previews.ts:99`).
   - **`H3`:** `PathReservations` / `contextReservations` (`packages/workflow/src/reservations-context.ts:60`) and `dispatcher.reserveThrough` (`dispatch.ts:4045`) are never wired into `createScheduler` or `factory up` (`packages/cli/src/up-agents.ts:1079-1138`).
   - **`M2`:** `DispatcherOptions.previewPorts` / `dispatcher.previewsOn` (`dispatch.ts:4052`) is never wired in `packages/cli/src/up-agents.ts` (even though `up-agents.ts:935` passes `args.previewPorts` to `wirePreviews`).
3. **Read-model projections & API fields (`packages/contracts/src/api.ts`, `packages/server/src/projection.ts`, `schemas/v1beta1/`):**
   - **`H2`:** `packages/server/src/projection.ts:340-356` drops `run.status_changed.payload.blocked.budget`, leaving `RunSummary.blocked.budget` and `BlockedInboxItem.blocked.budget` always `undefined`.
   - **`M4`:** `NodeSummary.running` (`packages/contracts/src/api.ts:819`) is never populated by `nodeList` (`packages/cli/src/up-serve-workers.ts:635-705`).
   - **`M5`:** `RunSummary.childRunIds` (`schemas/v1beta1/run-summary.schema.json`) is never populated by `packages/server/src/projection.ts` (neither on `spawn.planned` nor on child `run.created`).
   - **`L2`:** `ConnectionView.connectedAt` (`packages/contracts/src/api.ts:571`) is never populated by `packages/server/src/connection-routes.ts:105`.
4. **Events catalog (`schemas/v1beta1/events.schema.json` — 81 event types):**
   - **81 / 81** have Timeline sentences in `NARRATED_EVENT_TYPES` / `narrate` (`apps/web/src/data/contract-map.ts:590-672`, compile-time exhaustive).
   - **5** catalog events have no production emitter (`coordinator.epoch_bumped`, `lease.renewed`, `loop.iteration_started`, `loop.completed`, `artifact.tombstoned`) — reserved for Phase 3 or tombstone workflows (`L5`).
   - Event disclosure table (`packages/server/src/team.ts:33-39`) covers `directory.initialized`, `user.added`, `user.identity_bound`, `user.identity_unbound`, and `team_policy.set` per ADR-0015.
5. **Unused contract types & reserved schema fields (`L5`):**
   - `packages/sync/src/contract.ts:189-207`: `BlackboardReadRequest`, `BlackboardView`, `BlackboardAppend`, `BlackboardAppendRequest`, `BlackboardAppended` (0 prod refs; `worker-routes.ts` and `worker-client.ts` use `WorkerBlackboard` only).
   - `packages/contracts/src/api.ts`: `AuthChannel` `"github_session"` (unimplemented in Phase 2), `EstimateRequest`, `MeView`, `EventDisclosure` (0 prod refs).
   - `packages/workflow/src/contract.ts`: `ProfileResolutionError`, `ResolvedProfileRef`, `PathReservationRefusal` (0 prod refs); `SpawnOrigin.parentWorkItemId` (written in `spawn.ts`, never read).
   - `packages/verify/src/contract.ts`: `VerifyTarget`, `VerifyOptions`, `IDENTITY_RULES` (0 prod refs).
   - `schemas/v1beta1/`: `gate.schema.json` (`fresh_measurements`, `reps`), `runner.schema.json` (`cpu_governor`, `cpu_pinning`, `idle_timeout`), `stage.schema.json` (`max_iterations`, `on_timeout`), `workflow-template.schema.json` (`promote_when`, `demote_on`, `audit_sample`, `min_runs`, `human_agreement`, `reverts_14d`) have 0 production references (reserved / Phase 3).

### Audit Script Used for Line 2

Saved at `<review scratch>/audit-contracts.ts` and executed with `bun` against `f67d77f`:

```ts
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = process.cwd();
function walk(dir: string, exts: string[]): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === ".git" || entry === "dist") continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walk(full, exts));
    else if (exts.some((e) => full.endsWith(e))) out.push(full);
  }
  return out;
}

const allTs = [...walk(join(ROOT, "packages"), [".ts", ".tsx"]), ...walk(join(ROOT, "apps"), [".ts", ".tsx"])];
const prodFiles = allTs.filter(
  (f) => !f.includes("/test/") && !f.endsWith(".test.ts") && !f.endsWith(".test.tsx")
      && !f.includes("/generated/") && !f.endsWith("/fixtures.ts") && !f.includes("/fixtures/"),
);
const goFiles = walk(join(ROOT, "go"), [".go"]).filter((f) => !f.endsWith("_test.go"));
const fileText = new Map<string, string>();
for (const f of [...allTs, ...goFiles]) fileText.set(f, readFileSync(f, "utf8"));

const CONTRACT_FILES = [
  "packages/workflow/src/contract.ts",
  "packages/contracts/src/api.ts",
  "packages/sync/src/contract.ts",
  "packages/gates/src/contract.ts",
  "packages/verify/src/contract.ts",
].map((p) => join(ROOT, p));
const contractSet = new Set(CONTRACT_FILES);
const prodNonContract = [...prodFiles.filter((f) => !contractSet.has(f)), ...goFiles];

// Walks: (1) SYNC_ROUTES / WORKER_ROUTES / API_ROUTES / TEAM_API_ROUTES vs server/sync/web,
// (2) all 81 events in schemas/v1beta1/events.schema.json vs narrate/projections/emitters,
// (3) all exported interface/type fields across the 5 contract files vs prodNonContract,
// (4) all properties in schemas/v1beta1/*.schema.json vs prodNonContract.
```

---

## Line 3: "What Phase 2 Doesn't Promise" Against the UI, CLI, and README

### Audit of the 7 Non-Promises (`docs/phase-2/plan.md:83–89`) + ADR-0020

| # | Phase 2 Non-Promise (`docs/phase-2/plan.md`) | UI (`apps/web`) | CLI Help & Messages (`packages/cli`) | `README.md` / User Docs | Verdict |
|---|---|---|---|---|---|
| 1 | **One coordinator, no standby.** No promotion, handoff, or failover in Phase 2. | Replica banner & `AccessRefused` clearly say read-only copy, actions go to coordinator, no "Promote" button exists. | `up-args.ts:372` ("store is bound to this machine"), `replica-args.ts:116` ("read-only copy"), `up-serve-workers.ts:261` ("a team has one coordinator"). | `README.md` still says **Phase 1** (`README.md:5,14`); does not mention Phase 2 or single-coordinator limit. | Mostly clean in UI/CLI; **`README.md` outdated (`M6`)** |
| 2 | **Restoring a coordinator from a backup isn't supported.** Replicas detect fork and stop until `--rebuild`; effects may repeat. | `ReplicaBanner.tsx` shows stale/copying states; no UI mentions backup-restore caveats. | `coordinator-identity.ts:192` warns against copying identity with store; `replica-args.ts:126` explains `--rebuild` after "a coordinator restored from a copy". | Not documented in `README.md` or user-facing quickstart. | CLI good; **`README.md` silent (`M6`)** |
| 3 | **Lookup effects are not exactly once.** Comment/PR can duplicate if GitHub commits >2 min after timeout. | **Very good:** `apps/web/src/model/phase.ts:194-195` + `RetryEffect.tsx` explicitly warn: *"The lookup can miss a first request the provider records late, after the factory stopped waiting for its answer: then the effect happens twice. If a duplicate would matter, check the provider first."* | Handled in `up-agents.ts` / `scheduler.ts`. | Not in `README.md`. | **UI is exemplary** |
| 4 | **Offline browsing is for maintainers and admins** on their own machine. | **Contradicted in `?data=fixtures&team=1`:** `apps/web/src/data/demo/team.ts:39,156-164` shows `priya-laptop` (`u_priya`, roles `["requester", "approver"]`, **not** maintainer/admin) as a connected personal replica! (`NodesTable.tsx:60` says *"a maintainer's replica"* — right text, wrong fixture.) | `replica-args.ts:117` says *"Only a maintainer's or an admin's machine, or a tagged replica node, is granted one"*. | Not in `README.md`. | **Fixture contradicts non-promise (`M6`)** |
| 5 | **The relay reads what it relays.** Timestamps untrusted; evicted deliveries are lost & recorded as lost. | `contract-map.ts` narrates `intake.event_received` (including relay loss outcomes). No UI claims E2E encryption. | `up-args.ts:358-361` mentions the relay in passing but neither `up-args.ts` nor `README.md` states that the relay reads payloads in plaintext or drops evicted deliveries. | Not in `README.md`. | No false claim, but limit not stated plainly in CLI/README (`M6`) |
| 6 | **Slack and Linear requesters must be directory users.** Unbound GitHub requester's requester-excluding approvals must be decided on GitHub. | `ConnectionsScreen.tsx:64` mentions unbound requesters fall back to team MCP grant; no UI text explains the unbound GitHub requester approval-on-GitHub rule. | Slack linking flow prompts unbound users (`up-people-links.ts`). | Not in `README.md`. | Partial (`M6`) |
| 7 | **Privileged users need stable ids** (GitHub numeric id, tailnet user id). | `TeamView.tsx:183-187` displays `· id <n>` vs `· login only`, though it doesn't note that privileged roles require a stable id. | **Very good:** `team-args.ts:217,223,385-386` & `team-client.ts:242` clearly state that admins, maintainers, and approvers require numeric GitHub/tailnet ids. | Not in `README.md`. | CLI exemplary; UI/README could note it |
| 8 | **ADR-0020 §6: Take control / release is Phase 3** (and **HTTPS workers refused in Phase 2**). | `SandboxTab.tsx:184` hides Take control/Release for real runs (`run.stageRuns` present), keeping them only on legacy fixture runs. **However:** `?data=fixtures&team=1` (`demo/team.ts:166-175`) shows `build-old` as a `worker` over `transport: "https"`. | **`node-args.ts:8,31-42` + `node-admin.ts:43-56`** let admins run `factory node token worker` and join a worker over HTTPS, even though `factory worker` (`worker-args.ts:174-179`) and `noWorkersOverHttps` (`up-serve-workers.ts:763`) refuse HTTPS workers! | — | **CLI & fixtures contradict Phase 2 scope (`M6`)** |

### Reverse Audit: What the UI/Fixtures Show as Working That Real Code Doesn't Do

1. **`BudgetsScreen` "Refused at admission" & `AgentDecisionTab` `<OverBudget>` ("Start over budget")** — Work in `?data=fixtures&team=1` (`demo/wave4.ts`), **completely dead on real servers** because `packages/server/src/projection.ts:340-356` drops `blocked.budget` (**`H2`**).
2. **`NodesScreen` / `NodesTable` "Running" column** — Shown with live run links and lease expiries in `?data=fixtures&team=1` (`demo/team.ts:131-137`) and promised by `NodesScreen.tsx:33` (*"says which machines hold leases on whose runs"*), **always `—` on real coordinators** because `nodeList` (`up-serve-workers.ts:635-705`) never populates `NodeSummary.running` (**`M4`**).
3. **`NodesTable.tsx:60` empty state** — Says *"The coordinator runs work itself"* in team mode, whereas `up-agents.ts:1098` sets `localWorker: false`, so a team coordinator with no workers runs **no** agent attempts (**`M6`**).
4. **`ConnectionsScreen.tsx:78,92,97` "since \<date\>"** — Works in fixtures (`demo/connections.ts:61,76,112`), never shown on real servers because `connection-routes.ts:105` never populates `ConnectionView.connectedAt` (**`L2`**).
5. **`InsightsScreen.tsx:369-381` "Recent merges" Undo button** — Clicking Undo on any merged PR shows a stale Phase 1a placeholder toast: *"Reverting a PR isn't available yet — It arrives with Milestone 1b."* (**`L3`**).
6. **`Shell.tsx:150`** — Sidebar hardcodes the team name `"acme"` even on real servers (**`L3`**).

---

## Findings

### High

#### `H1` — Tailnet worker previews are always rejected by the coordinator when MagicDNS is enabled

- **Location:**
  - `packages/sync/src/tailnet.ts:242-255`
  - `packages/sync/src/worker-routes.ts:86-95`
  - `packages/workflow/src/dispatch.ts:3359-3370`
  - `packages/cli/src/up-previews.ts:99,105`
- **Problem:** When a remote tailnet worker opens a preview, `wirePreviews` (`up-previews.ts:99`) picks `self.dnsName.replace(/\.$/, "")` (e.g. `worker-1.tail1234.ts.net`) whenever MagicDNS is active, and reports `previewOpened({ port: 7400, url: "http://worker-1.tail1234.ts.net:7400" })`. On the coordinator, `dispatch.ts:3359-3370` (`previewUrl`) accepts a MagicDNS URL only if `grant.tailnetNames` lists it; otherwise it falls back strictly to `[hostName(worker)]` (the bare short hostname `worker-1`) and refuses with `invalid_report`. However, `tailnetAuthenticator` (`tailnet.ts:242-255`) ignores `who.node.dnsName` (which `factory-net` already returns in `WhoIs.node.dnsName`), `PeerIdentity` carries no `tailnetNames`/`dnsName`, and `grantOf` (`worker-routes.ts:86-95`) never sets `WorkerGrant.tailnetNames`. Consequently, **every remote preview on a standard Tailscale tailnet with MagicDNS fails to register.**
- **How we know:** Code inspection + offline probe (`reproduce.ts` Probe H1): authenticating a tailnet worker whose `WhoIs.node` has `hostName: "worker-1"` and `dnsName: "worker-1.tail1234.ts.net."` produces `WorkerGrant.tailnetNames === undefined`, which `dispatch.ts:3365-3370` rejects. Grep confirms `tailnetNames` has zero production writers anywhere in `packages/`.
- **Fix:** Add optional `tailnetNames?: readonly string[]` (or `dnsName?: string`) to `PeerIdentity` in `packages/sync/src/contract.ts`, populate it in `tailnetAuthenticator` (`packages/sync/src/tailnet.ts:242-255`) from `[who.node.hostName, who.node.dnsName.replace(/\.$/, "")].filter(Boolean)`, and pass `...(peer.tailnetNames ? { tailnetNames: peer.tailnetNames } : {})` in `grantOf` (`packages/sync/src/worker-routes.ts:86-95`).
- **Test that would fail without it:** An integration test in `packages/sync/test/worker-session-routes.test.ts` (or `packages/cli/test/up-wave4-previews.test.ts`) that authenticates a tailnet worker with `WhoIs.node = { hostName: "worker-1", dnsName: "worker-1.tail1234.ts.net." }` through `tailnetAuthenticator` + `workerRoutes` + `createDispatcher` and calls `previewOpened` with `http://worker-1.tail1234.ts.net:7400`, asserting `{ ok: true }`.

---

#### `H2` — `packages/server/src/projection.ts` drops `blocked.budget`, breaking `BudgetsScreen` and the "Start over budget" UI on real servers

- **Location:** `packages/server/src/projection.ts:340-356` (consumers: `apps/web/src/screens/BudgetsScreen.tsx:19`, `apps/web/src/screens/run/AgentDecisionTab.tsx:294`, `apps/web/src/data/contract-map.ts:156,1569`, `apps/web/src/model/phase.ts:290,300`)
- **Problem:** When the decider blocks a run at admission because a spend window is full (`packages/workflow/src/decide.ts:1212-1225`), it emits `run.status_changed` with `to: "blocked"`, `reason: "budget_exceeded"`, and `blocked: { budget: BudgetBlock }`. In `packages/server/src/projection.ts:340-356`, `applyToRun` copies `gate`, `retriesUsed`, `connection`, `connectionScope`, `pool`, `dependsOn`, and `conflictsWith`, but **omits `b.budget`**. Both `RunSummary.blocked` and `BlockedInboxItem.blocked` therefore never contain `budget`. On any real coordinator:
  - `BudgetsScreen` ("Refused at admission") is always empty (`r.blocked.budget` is falsy).
  - `AgentDecisionTab` never renders `<OverBudget>` / "Start over budget" (`run.blocked.budget` is falsy).
  - Demo fixtures hid this because `apps/web/src/data/demo/wave4.ts` constructs `blocked.budget` directly.
- **How we know:** Offline probe (`reproduce.ts` Probe H2): applying `run.created` + `run.status_changed` (`blocked.budget` populated) to `createProjection()` yields `parent.blocked === { reason: "budget_exceeded" }` and `inbox[0].blocked === { reason: "budget_exceeded" }` with `budget: undefined`.
- **Fix:** In `packages/server/src/projection.ts:355`, add `if (b.budget !== undefined) info.budget = clone(b.budget);` (matching the `BlockedInfo` schema in `schemas/v1beta1/run-summary.schema.json`).
- **Test that would fail without it:** A test in `packages/server/test/projection.test.ts` applying `run.status_changed` with `to: "blocked"`, `reason: "budget_exceeded"`, and a `blocked.budget` object, asserting both `listRuns()[0].blocked.budget` and `inbox(owner)[0].blocked.budget` equal the emitted `BudgetBlock`.

---

#### `H3` — Path reservations (`contextReservations` / `reserveThrough`) are never wired into `factory up`

- **Location:**
  - `packages/cli/src/up-agents.ts:1079-1138`
  - `packages/workflow/src/scheduler.ts:95-115, 222-241`
  - `packages/workflow/src/reservations-context.ts:60`
  - `packages/workflow/src/dispatch.ts:464, 4045`
- **Problem:** P2-40b implemented path reservations for partitioned fanout branches (`contextReservations` in `reservations-context.ts` and `DispatcherOptions.reservations` / `reserveThrough` in `dispatch.ts`), and `up-context-prompt.ts:258,325` reads live reservations from `contextService` to build cross-run intent briefings. However, `SchedulerOptions` does not accept `reservations`, `createScheduler` does not pass it to `createDispatcher`, and `packages/cli/src/up-agents.ts` never imports `contextReservations` or calls `scheduler.workers.reserveThrough(...)`. In production `factory up`, `reservations` in `dispatch.ts:683` is always `undefined`, so no attempt ever takes, renews, conflicts on, or releases path reservations.
- **How we know:** Repository-wide grep for `contextReservations` and `reserveThrough` shows zero production callers outside `packages/workflow/test/reservations.test.ts`. Direct inspection of `packages/cli/src/up-agents.ts:1079-1138` and `packages/workflow/src/scheduler.ts:222-241` confirms `reservations` is never passed.
- **Fix:** Wire `contextReservations(contextService, { clock: now })` into `scheduler.workers.reserveThrough(...)` in `packages/cli/src/up-agents.ts` (or forward `reservations?: DispatcherOptions["reservations"]` through `SchedulerOptions` into `createDispatcher` and pass it in `up-agents.ts` once `contextService` is attached to the engine).
- **Test that would fail without it:** An integration test in `packages/cli/test/` starting `prepareAgents` with two concurrent partitioned fanout runs touching overlapping paths, asserting that `context.paths_reserved` is recorded for the first branch and the second blocks with `reason: "conflict"` (`reservation_conflict`).

---

### Medium

#### `M1` — `factory worker` accepts non-loopback `http://` for `--relay` and `--model-proxy` and sends lease credentials in cleartext

- **Location:**
  - `packages/cli/src/worker-args.ts:136-149`
  - `packages/cli/src/worker-mcp.ts:235-236, 294`
  - `packages/net/src/data-plane.ts:84-108`
  - `packages/cli/src/up-sandboxes.ts:99-158`
  - `packages/cli/src/up-docker-gateway.ts:161-169`
- **Problem:** `parseWorkerArgs` validates `--relay` and `--model-proxy` with `/^http:\/\/[^/?#]+\/?$/`, accepting any non-loopback hostname/IP over unencrypted HTTP (even though error/help text at `worker-args.ts:192,226` says `http://127.0.0.1:<port>` and `go/factory-net/internal/api/data_plane.go:70` strictly enforces loopback or Unix socket for `modelTarget`). Downstream, `worker-mcp.ts:236` only checks `relay.protocol === "http:"`, `relayGitRemote` rewrites the git session URL onto whatever host `--relay` specifies, and `keySwapForwarder` (`up-sandboxes.ts:149`, used by SSH and local providers) forwards `sfrun_` tokens in `x-api-key` and `Authorization` to that host in cleartext. (Meanwhile, `up-docker-gateway.ts:167` silently rewrites any host to `127.0.0.1:<port>`, creating silent provider-dependent divergence.)
- **How we know:** Offline probe (`reproduce.ts` Probe M1): `parseWorkerArgs` accepts `--relay http://10.0.0.5:7400` and `--model-proxy http://10.0.0.5:7310`, and `relayGitRemote` produces `http://10.0.0.5:7400/git/s1/secret123`.
- **Fix:** Restrict `--relay` and `--model-proxy` in `parseWorkerArgs` (and defend in depth inside `openWorkerMcp`, `relayGitRemote`, and `keySwapForwarder`) to literal loopback hosts (`127.0.0.1`, `[::1]`, or `localhost`) with an explicit port and no userinfo/path/query/fragment.
- **Test that would fail without it:** Unit tests in `packages/cli/test/worker-args.test.ts` (plus `worker-mcp.test.ts` / `data-plane.test.ts`) passing `--relay http://10.0.0.5:7400` and `--model-proxy http://coord.lan:7310` and asserting `{ ok: false }` / refusal.

---

#### `M2` — `--preview-ports` on `factory up` is never passed to the dispatcher, so custom port ranges fail at `previewOpened`

- **Location:**
  - `packages/cli/src/up-agents.ts:935, 1079-1138`
  - `packages/workflow/src/scheduler.ts:222-241`
  - `packages/workflow/src/dispatch.ts:685, 3345-3350, 4052`
- **Problem:** `up-agents.ts:935` passes `args.previewPorts` to `wirePreviews` (so the solo preview gate binds ports in the custom range, e.g., `8000–8010`), but `up-agents.ts` never passes the parsed range to `createScheduler` or calls `scheduler.workers.previewsOn(...)`. The dispatcher therefore always enforces the default `7400–7449` (`PREVIEW_PORTS`) and rejects every preview opened on a custom `--preview-ports` range with `invalid_report`. (In team mode, there is also no way for the coordinator to know a worker's custom `--preview-ports` unless the coordinator accepts `--preview-ports` and forwards it to `previewsOn`.)
- **How we know:** Grep for `previewsOn` and `previewPorts` across `packages/cli/src/` and `packages/workflow/src/` confirms `previewsOn` has zero production callers and `up-agents.ts:935` is the only consumer of `args.previewPorts`.
- **Fix:** Parse `args.previewPorts` into `{ first, last }` and pass it to `createScheduler` → `createDispatcher` (or call `scheduler.workers.previewsOn(parsedRange)` right after `createScheduler`).
- **Test that would fail without it:** A test in `packages/cli/test/up-wave4-previews.test.ts` starting `prepareAgents` with `previewPorts: "8100-8105"` and opening a preview on port `8100`, asserting `previewOpened` succeeds and `preview.opened` is recorded.

---

#### `M3` — Solo-mode MCP Connect returns 404 when `factory up --agents --serve-workers` runs before `factory team init`

- **Location:**
  - `packages/server/src/app.ts:340, 373-376, 724-729`
  - `packages/server/src/connection-routes.ts:81-118`
  - `packages/cli/src/up-agents.ts:1464-1477`
- **Problem:** When `factory up --agents --serve-workers` runs before `factory team init`, `up-agents.ts:1464` passes a truthy `team` object while `team.directory()` returns `null`. `app.ts:340` computes `teamMode = false` and calls `return next()` without setting `caller` (`app.ts:375`). Then `connectionRoutes` runs with `caller = undefined` and `solo = !team && listener === "loopback"` (`app.ts:727`) which evaluates to **`false`** because `team` is truthy. Both `GET /api/v0/connections` and `POST /api/v0/connections/:server/:scope/:flow` therefore return `404 {"ok":false,"error":"no connections in this mode"}` on loopback (and on the owner socket), even though the factory is operating in solo mode.
- **How we know:** Offline probe (`reproduce.ts` Probe M3): `createApp` with `team: { node: "coord-1", directory: () => null }` and `connections` configured returns `404 {"ok":false,"error":"no connections in this mode"}` for `GET /api/v0/connections` on loopback.
- **Fix:** Track `teamMode` per request (e.g. via a context variable or helper checking `!team || (!team.replica && !c.get("caller"))` after the middleware) so `solo(c)` returns `true` whenever the server is in pre-init solo mode on `loopback` (or `owner_socket`), not only when `team === undefined`.
- **Test that would fail without it:** A test in `packages/server/test/connection-routes.test.ts` calling `GET /api/v0/connections` on loopback against `createApp` with `team: { node: "c1", directory: () => null }` and `connections` configured, asserting HTTP 200 with configured servers and `flows: ["browser", "device"]`.

---

#### `M4` — `NodeSummary.running` is never populated by the coordinator, leaving `/nodes` "Running" column permanently `—`

- **Location:**
  - `packages/cli/src/up-serve-workers.ts:635-705`
  - `packages/contracts/src/api.ts:819`
  - `apps/web/src/components/team/NodesTable.tsx:72, 112-128`
  - `apps/web/src/screens/NodesScreen.tsx:33`
- **Problem:** The `NodeSummary` contract defines `running?: { runId, stage, leaseExpiresAt }[]`, `NodesScreen.tsx:33` tells users *"The node list says which machines hold leases on whose runs"*, `NodesTable.tsx:112-128` renders a "Running" column linking each run and lease expiry, and `?data=fixtures&team=1` populates it (`demo/team.ts:131-137`). On a real coordinator, however, `nodeList` (`up-serve-workers.ts:635-705`) never reads live leases or populates `running`, so `/nodes` always displays `—` in the "Running" column.
- **How we know:** Code inspection of `packages/cli/src/up-serve-workers.ts:635-705` and repo-wide grep for `.running` confirm zero production writes to `NodeSummary.running`.
- **Fix:** Populate `running` in `startServeWorkers`'s `nodes()` callback from the dispatcher's active (non-closed, unexpired) `AccessRecord`s / core lease expiries grouped by `record.worker`.
- **Test that would fail without it:** A test in `packages/cli/test/serve-workers.test.ts` where a worker claims a lease and `GET /api/v0/nodes` (or `serving.nodes()`) is read while the lease is live, asserting `node.running` contains `{ runId, stage, leaseExpiresAt }`.

---

#### `M5` — `RunSummary.childRunIds` is never populated by `packages/server/src/projection.ts`

- **Location:**
  - `packages/server/src/projection.ts:825-855`
  - `schemas/v1beta1/run-summary.schema.json` (`childRunIds`)
  - `apps/web/src/data/contract-map.ts:248, 1476`
- **Problem:** `projection.ts:831` populates `summary.parentRunId` on a child run's `run.created`, but never updates the parent run's `summary.childRunIds` (neither on `spawn.planned` nor on child `run.created`). While `RunDetailScreen` can still reconstruct children from `spawn.planned` events in `res.events`, `GET /api/v0/runs` (`RunsResponse`) and any summary-only API consumer never see `childRunIds` on parent runs (unlike `?data=fixtures&team=1`, `demo/wave4.ts:345`).
- **How we know:** Offline probe (`reproduce.ts` Probe M5): after applying parent `run.created`, `spawn.planned`, and child `run.created` (`parentRunId: "r_parent"`), `proj.listRuns().find(r => r.id === "r_parent").childRunIds` is `undefined`.
- **Fix:** In `packages/server/src/projection.ts`, update the parent run's `summary.childRunIds` (deduplicated, preserving order) on `spawn.planned` and/or child `run.created` when `parentRunId` is present.
- **Test that would fail without it:** A test in `packages/server/test/projection.test.ts` applying parent `run.created` + `spawn.planned` + child `run.created`, asserting `listRuns()` includes `childRunIds: ["r_child1"]` on the parent.

---

#### `M6` — UI, fixtures, CLI, and `README.md` contradict Phase 2's stated scope and non-promises

- **Location:**
  - `apps/web/src/components/team/NodesTable.tsx:60`
  - `apps/web/src/data/demo/team.ts:39, 156-175`
  - `packages/cli/src/node-args.ts:8, 31-42` & `packages/cli/src/node-admin.ts:43-56`
  - `README.md:5, 14`
- **Problem:** Four concrete places mislead operators or contradict `docs/phase-2/plan.md:79–90`:
  1. `NodesTable.tsx:60` (shown on `/nodes` in team mode when no workers have connected yet) tells the user *"The coordinator runs work itself"*, which is false in team mode (`up-agents.ts:1098` sets `localWorker: false`, so no agent runs until a worker connects).
  2. `?data=fixtures&team=1` (`apps/web/src/data/demo/team.ts:156-175`) shows `priya-laptop` (`u_priya`, roles `["requester", "approver"]`, **not** maintainer or admin) as a connected personal `replica` — contradicting Non-Promise #4 (*"Offline browsing is for maintainers and admins"*) — and shows `build-old` as a `worker` over `transport: "https"` — contradicting Phase 2's refusal of HTTPS workers.
  3. `factory node token` (`node-args.ts:8,31-42`, `node-admin.ts:43-56`) still accepts `worker [pool ...]` and mints HTTPS device join tokens for workers, even though `factory worker --coordinator https://…` (`worker-args.ts:174-179`) and `noWorkersOverHttps` (`up-serve-workers.ts:763`) refuse HTTPS workers.
  4. `README.md:5,14` still describes the repo as Phase 1 and omits Phase 2's 7 non-promises (single coordinator/no standby, unsupported backup restore, relay plaintext/eviction, unbound GitHub requester approvals, etc.).
- **How we know:** Direct inspection of all four locations against `docs/phase-2/plan.md:79–90`, `packages/cli/src/up-agents.ts:1098`, `packages/cli/src/up-serve-workers.ts:763`, and `packages/sync/src/tailnet.ts:222`.
- **Fix:**
  1. Change `NodesTable.tsx:60` to say *"In team mode, agent runs wait for a worker. Join one with `factory worker --coordinator <address>`, or a maintainer's replica with `factory replica`."*
  2. In `apps/web/src/data/demo/team.ts`, reassign `priya-laptop` to `u_jun` (maintainer) or `u_avery` (admin), and change `build-old` to `transport: "tailnet"` (or `roles: ["replica"]` over `https`).
  3. In `node-args.ts` / `node-admin.ts`, either reject `factory node token worker` in Phase 2 with the same explanation as `worker-args.ts:178` (workers need the tailnet data plane; HTTPS serves replicas only) or label it clearly as unsupported in Phase 2.
  4. Update `README.md` (and Phase 2 operator docs) to state Phase 2 status and list the 7 non-promises plainly.
- **Test that would fail without it:**
  - A test in `apps/web/test/` asserting every personal replica in `demoNodes()` belongs to a directory user with `maintainer` or `admin` role and no demo `worker` uses `transport: "https"`.
  - A CLI test in `packages/cli/test/node.test.ts` asserting `factory node token worker` is refused (or explains why HTTPS workers aren't supported).

---

### Low

#### `L1` — `packages/server/src/app.ts` 405 table omits `factoryMcpSessions` / `factoryMcpSessionRevoke` and solo `connections` / `connect`

- **Location:** `packages/server/src/app.ts:742-775`
- **Problem:** `TEAM_API_ROUTES.factoryMcpSessions` and `TEAM_API_ROUTES.factoryMcpSessionRevoke` are not in the `allowed` 405 array, and `TEAM_API_ROUTES.connections` / `connect` are only pushed inside `if (team)` even though `connectionRoutes` is mounted in solo mode. Sending `GET /api/v0/factory-mcp/sessions` (verified by Probe L1: returns `404`) or `DELETE /api/v0/connections` in solo mode returns `404` instead of `405 Method Not Allowed`.
- **How we know:** Code inspection + offline probe (`reproduce.ts`): `GET /api/v0/factory-mcp/sessions` returned `404 {"ok":false,"error":"no such route: GET /api/v0/factory-mcp/sessions"}`.
- **Fix:** Move `connections` (`GET, HEAD`) and `connect` (`POST`) to the unconditional `allowed` list, and add `[TEAM_API_ROUTES.factoryMcpSessions, "POST"]` and `[TEAM_API_ROUTES.factoryMcpSessionRevoke, "POST"]`.
- **Test that would fail without it:** Send `GET /api/v0/factory-mcp/sessions` and solo `DELETE /api/v0/connections` against `createApp` and assert HTTP `405` with the expected `Allow` header.

---

#### `L2` — `ConnectionView.connectedAt` is rendered by the UI and populated in fixtures, but never populated by the server

- **Location:** `packages/contracts/src/api.ts:571`, `packages/server/src/connection-routes.ts:105`, `apps/web/src/screens/ConnectionsScreen.tsx:78,92,97`, `apps/web/src/data/demo/connections.ts:61,76,112`
- **Problem:** `ConnectionsScreen` formats `· since <date>` when `connectedAt` is present, and demo fixtures set it, but `connection-routes.ts:105` never emits `connectedAt` (the broker vault does not store a grant timestamp).
- **How we know:** Grep for `connectedAt` across `packages/` and `apps/web/src/` shows zero server writers.
- **Fix:** Either persist `connectedAt` in `encrypted-vault.ts` and expose it from `broker.preflight` / `connection-routes.ts`, or remove `connectedAt` from `demo/connections.ts` and document it as omitted in Phase 2.
- **Test that would fail without it:** A `connection-routes.test.ts` test asserting `GET /api/v0/connections` returns a valid ISO `connectedAt` timestamp after `broker.connect(...)`.

---

#### `L3` — Stale Phase 1a Undo toast in `InsightsScreen` and hardcoded `"acme"` team name in `Shell`

- **Location:** `apps/web/src/screens/InsightsScreen.tsx:369-381`, `apps/web/src/shell/Shell.tsx:150`
- **Problem:** Clicking Undo on a row in `InsightsScreen`'s "Recent merges" `AgentLedger` displays `"Reverting a PR isn't available yet — A revert would go through review again. It arrives with Milestone 1b."` (revert shipped in Milestone 1b on the Run Decision tab). Separately, `Shell.tsx:150` hardcodes the text `"acme"` as the sidebar header on live servers.
- **How we know:** Direct inspection of `InsightsScreen.tsx:375-379` and `Shell.tsx:146-152`.
- **Fix:** Either navigate to `/runs/$runId` (Decision tab) or remove `onUndo` from `InsightsScreen`'s `AgentLedger` (setting `reversible: false` or linking to the run); replace `"acme"` in `Shell.tsx` with the configured team/factory label (or `"factory"`).
- **Test that would fail without it:** Render `InsightsScreen` with a merged ledger entry and assert no `"arrives with Milestone 1b"` text is shown; render `Shell` on a live API client and assert `"acme"` is not hardcoded.

---

#### `L4` — `CREDENTIAL_SHAPES` in `packages/agent-stage/src/secrets.ts` omits Phase 2 secret prefixes

- **Location:** `packages/agent-stage/src/secrets.ts:12-20`
- **Problem:** `CREDENTIAL_SHAPES` catches `sk-ant-`, `sk-`, `ghp_`/`gho_`/`ghu_`/`ghs_`/`ghr_`, `github_pat_`, `sfrun_`, `AKIA`, and PEM private keys, but not Phase 2 token shapes (`xoxb-`, `xapp-`, `lin_api_`, `tskey-`). None of these are passed into sandboxes, so there is no active leak, but adding them strengthens defense-in-depth redaction for transcripts and env checks.
- **How we know:** Direct inspection of `packages/agent-stage/src/secrets.ts:12-20`.
- **Fix:** Add regex patterns for `\bxox[baprs]-[A-Za-z0-9-]{10,}`, `\bxapp-\d-[A-Za-z0-9-]{16,}`, `\blin_api_[A-Za-z0-9]{20,}`, and `\btskey-(?:auth|client|api)-[A-Za-z0-9_-]{16,}` to `CREDENTIAL_SHAPES`.
- **Test that would fail without it:** Unit test in `packages/agent-stage/test/secrets.test.ts` calling `guard.redact(...)` on strings containing fake `xoxb-…`, `xapp-…`, `lin_api_…`, and `tskey-auth-…` tokens and asserting `[redacted]`.

---

#### `L5` — Unused contract exports and reserved Phase 3 schema fields

- **Location:**
  - `packages/sync/src/contract.ts:189-207` (`BlackboardReadRequest`, `BlackboardView`, `BlackboardAppend`, `BlackboardAppendRequest`, `BlackboardAppended`)
  - `packages/contracts/src/api.ts:343, 767, 773, 965` (`EstimateRequest`, `AuthChannel` `"github_session"`, `MeView`, `EventDisclosure`)
  - `packages/workflow/src/contract.ts:1711, 1731, 1763, 1828` (`ResolvedProfileRef`, `ProfileResolutionError`, `PathReservationRefusal`, `SpawnOrigin.parentWorkItemId`)
  - `packages/verify/src/contract.ts:15, 23, 89` (`VerifyTarget`, `VerifyOptions`, `IDENTITY_RULES`)
  - `schemas/v1beta1/` (`gate.schema.json`: `fresh_measurements`, `reps`; `runner.schema.json`: `cpu_governor`, `cpu_pinning`, `idle_timeout`; `stage.schema.json`: `max_iterations`, `on_timeout`; `workflow-template.schema.json`: `promote_when`, `demote_on`, `audit_sample`, `min_runs`, `human_agreement`, `reverts_14d`; `events.schema.json`: 5 unemitted event types)
- **Problem:** These exported types/schema fields have zero production references (or write-only in the case of `SpawnOrigin.parentWorkItemId`). Most are harmless reserved/Phase 3 types, but `AuthChannel` `"github_session"` and `Blackboard*` wire types should either be documented as reserved/unused or used by `worker-routes.ts`/`worker-client.ts`.
- **How we know:** Automated contract audit script (`audit-contracts.ts`) output across all `packages/`, `apps/web/`, and `go/` production files.
- **Fix:** Document Phase 3/reserved fields in their JSDoc/schema descriptions (or type `worker-routes.ts` and `worker-client.ts` with the `Blackboard*` request/response types so the contract and wire code stay locked together).
- **Test that would fail without it:** N/A for doc-only cleanup; for `Blackboard*`, importing and `satisfies`-checking the wire request/response types in `worker-routes.ts` and `worker-client.ts` enforces alignment at typecheck time.

---

#### `L6` — `liveSessions` (`up-wave4-sessions.ts`) tracks only one active `leaseId` per `runId`

- **Location:** `packages/cli/src/up-wave4-sessions.ts:33-47`
- **Problem:** `byRun` is a `Map<string, string>` (one `leaseId` per `runId`). In a multi-branch fanout where branches `b0` and `b1` run concurrently on the same `runId`, `open`/`append` overwrites `byRun.set(runId, leaseId)` with the newest branch, and when that branch ends, `end(leaseId)` deletes `runId` from `byRun` even if the sibling branch is still streaming — causing new `GET /api/v0/runs/:id/session` viewers to receive `204 No Content`.
- **How we know:** Direct inspection of `packages/cli/src/up-wave4-sessions.ts:33-47`.
- **Fix:** Track a `Set<string>` (or ordered array) of open lease IDs per `runId` and return the newest still-open lease in `activeLease(runId)`.
- **Test that would fail without it:** Unit test calling `sessions.ring.open({ runId: "r1", leaseId: "l1" })`, `open({ runId: "r1", leaseId: "l2" })`, `end("l2")`, and asserting `sessions.activeLease("r1") === "l1"`.

---

## Reproduce

All checks were run offline with no network, no live services, and Docker hidden (`DOCKER_HOST=unix://<tmp>`) on detached commit `f67d77f`:

```sh
# Confirm checkout and clean working tree
git rev-parse --short HEAD          # f67d77f
git status --short                  # (empty)

# Run the Line 2 contract & schema audit script
bun <review scratch>/audit-contracts.ts

# Run the offline probes reproducing H1, H2, M1, M3, M5, L1
DOCKER_HOST=unix://<tmp> bun <review scratch>/reproduce.ts
```

Observed output of `reproduce.ts`:

```text
=== PROBE H1: tailnetAuthenticator + grantOf drops MagicDNS dnsName ===
auth ok: true
PeerIdentity: { transport: "tailnet", node: "worker-1", key: "nodekey:1", roles: [ "worker" ], pools: [ "default" ], tags: [] }
WorkerGrant: { key: "nodekey:1", pools: [ "default" ], tags: [], relay: true, trusted: false, person: false }
grant.tailnetNames: undefined

=== PROBE H2 & M5: server projection drops blocked.budget and never populates childRunIds ===
parent.blocked: { reason: "budget_exceeded" }
inbox blocked item: { reason: "budget_exceeded" }
parent.childRunIds: undefined
child.parentRunId: r_parent

=== PROBE M1: non-loopback http:// accepted for --relay and --model-proxy ===
non-loopback --relay accepted: true http://10.0.0.5:7400
non-loopback --model-proxy accepted: true http://10.0.0.5:7310
relayGitRemote output: http://10.0.0.5:7400/git/s1/secret123

=== PROBE M3: pre-init --serve-workers breaks solo loopback /api/v0/connections ===
GET /api/v0/connections pre-init status: 404 {"ok":false,"error":"no connections in this mode"}
GET /api/v0/factory-mcp/sessions status (expect 405): 404 {"ok":false,"error":"no such route: GET /api/v0/factory-mcp/sessions"}
```
