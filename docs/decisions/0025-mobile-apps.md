# ADR-0025: Native mobile review and approval

- **Status:** accepted (go with conditions, reviewed in PR-M0-R by Claude Opus 5.5)
- **Date:** 2026-12-04
- **Task:** PR-M0 / PR-M0-R · **Author:** Codex (gpt-6.2-astra), revised per Claude Opus 5.5 review
- **Plan sections:** [Mobile apps plan §§1, 3–4](../mobile/plan.md)

## Question

How can an iOS or Android reviewer reach a specific approval from a notification, review the current evidence and decide within the same policy that governs the hosted factory?

## Options considered

| Choice | For | Against |
| --- | --- | --- |
| Expo with Continuous Native Generation (CNG) | One React Native client can use the SDK, native device tokens and OS credential storage. | Prebuild, entitlements and signing require two platform builds. |
| Native Swift and Kotlin | Direct control of platform APIs and lifecycle. | Two clients must independently implement approval friction, token rotation and stream recovery. |
| PWA or WebView wrapper | Reuses the web review screens. | Browser session semantics and device-specific push integration complicate the device-session model. |
| Direct APNs and FCM | Hosted controls provider credentials, delivery routing and permanent-token failures. | We own two authentication and delivery adapters. |
| Expo Push relay | One delivery interface. | Adds a third party to the device-token and notification data path. |
| Bearer access and rotating refresh tokens | Per-device revocation and bounded access-token lifetime. | Requires atomic rotation, replay detection and client coordination. |
| Hosted browser cookies | Existing login and workspace selection. | Ambient credentials require browser Origin checks and conflate browser and app sessions. |

## Evidence

Hosted currently identifies a signed session and workspace cookie before forwarding. Its runtime caches an internal API instance per user. The server supplies web attribution only on the authenticated-caller branch (`packages/server/src/app.ts:748-753`). The hosted coordinator separately hardcodes `channel: "web"` in `approval.decided` (`apps/hosted/src/coordinator.ts:273`) and does not yet emit `run.risk_classified`. Mobile enforcement therefore spans hosted auth, runtime forwarding, server action options, and coordinator risk + channel checks. [Hosted security](../../apps/hosted/src/security.ts), [runtime](../../apps/hosted/src/runtime.ts), [action handler](../../packages/server/src/app.ts), [coordinator](../../apps/hosted/src/coordinator.ts).

The existing `ApprovalChannel` type includes `mobile_push`. Hosted currently emits a web-only workflow (`apps/hosted/src/events.ts:18`). The SDK accepts injected fetch and streams events, and notify accepts an injected URL/request transport. The public mobile wire contract, edge validators, strict link parser, and tests live in [mobile contract](../../packages/contracts/src/mobile.ts) and [contract tests](../../packages/contracts/test/mobile.test.ts).

## Decision

**GO WITH CONDITIONS.** Build one Expo CNG app under `apps/mobile`. Use `dev.agentrail.factory` as the default iOS bundle ID, Android application ID, and custom URL scheme (`dev.agentrail.factory://`), configurable by environment for staging, preview, and production. Internal builds use email/password immediately. Wave 1 consumes the exported DTOs, validators, route constants, and link parser from `@agentrail/contracts`.

### Mobile auth, route allowlist, and threat model

Login and refresh accept JSON over TLS at the mobile auth routes (validated at the edge with `parseMobileLoginRequest` and `parseMobileRefreshRequest`). Both return a flat `MobileAuthResponse` with a 15-minute Bearer access token, rotating opaque refresh token, ISO 8601 UTC access expiry, stable device session ID, public user, member workspaces, and nullable active workspace. Keep the tokens in iOS Keychain or Android Keystore-backed storage via `expo-secure-store`. Device IDs identify installations and device names label them in settings; neither proves ownership.

Each login starts a family with an absolute 30-day refresh lifetime. Store refresh-token digests and retain spent digests through family expiry. Atomically consume the current token and issue its successor. To prevent false logouts on flaky mobile networks without weakening replay detection, allow a **30-second idempotent retry grace window** strictly for the immediate predecessor refresh token **only while its successor has not yet been used**, returning the same successor token pair; any reuse after successor use or any older ancestor reuse immediately revokes the entire device session family (outstanding access tokens and push registrations). Check live family state on authenticated requests and terminate revoked SSE streams when the family is revoked or workspace membership is removed. Keep credentials out of URLs, query strings, telemetry, and logs.

Throttle `POST /api/hosted/mobile/auth/login` by account email and client IP (fixed-window/sliding-window rate limiter in PR-M1), return uniform status/error/timing for unknown users vs wrong passwords, and enforce strict field length caps.

Require a single `Authorization: Bearer <accessToken>` header on authenticated mobile calls (reject duplicate or non-Bearer `Authorization` headers) and `X-Factory-Workspace: <workspaceId>` on workspace-scoped requests. Resolve workspace membership and role on every request; missing or unauthorized selection fails closed. Reject mixed Bearer and **any** `sf_hosted_*` cookie (including `sf_hosted_workspace` or expired session cookies) with HTTP 400. Validate `Host` for every path. Never emit CORS headers allowing `Authorization`. Browser cookie writes retain strict same-origin `Origin` CSRF checks.

**Strict Bearer route allowlist** (every other `/api/hosted/*` or `/api/v0/*` route — including `/api/hosted/auth/*`, credential/key/repo management, member administration, `workspaces/:id/select`, work-item creation, estimates, and non-decision run actions like `guide`/`rerun_gate` — MUST refuse Bearer tokens with HTTP 403):

| Allowed route for Bearer | Method | Scope / restriction |
| --- | --- | --- |
| `HOSTED_MOBILE_ROUTES.login` / `refresh` | `POST` | Dedicated cookie-free credential exchange; never sets cookies |
| `HOSTED_MOBILE_ROUTES.logout` | `POST` | Bearer only; revokes current device session family & its push devices |
| `HOSTED_MOBILE_ROUTES.sessions` / `session` | `GET` / `DELETE` | Bearer only; caller's own active families only |
| `HOSTED_MOBILE_ROUTES.pushDevices` / `pushDevice` | `POST` / `DELETE` | Bearer + `X-Factory-Workspace`; installation/platform must match session |
| `/api/hosted/session`, `/api/hosted/workspaces` | `GET` | Bearer only; read-only account/workspace listing |
| `/api/v0/*` (runs, inbox, blobs, events SSE, etc.) | `GET`, `HEAD` | Bearer + `X-Factory-Workspace`; read-only |
| `/api/v0/runs/:id/actions` | `POST` | Bearer + `X-Factory-Workspace`; `kind: "decide"` ONLY (reject `guide`, `rerun_gate`, `cancel` with 403) |

SSO-only workspaces keep their identity-provider requirement. The v1 handoff hook opens the hosted OIDC/SAML flow in the system browser; hosted completes the provider callback and hands a short-lived, single-use code to a registered HTTPS app callback bound to state + PKCE S256 challenge. SSO-only login activates once hosted SSO is wired.

### Approval authority and hosted risk classification

Hosted authentication sets trusted `actionChannel: "mobile_push"` for every mobile Bearer decision. Ignore client-supplied channel claims. Pass `actionChannel` from `apps/hosted/src/runtime.ts` (caching internal app instances by `${userId}:${channel}`) through `packages/server/src/app.ts` (both `caller` and `options.me` branches) to `apps/hosted/src/coordinator.ts`. Include `channel` in the coordinator's idempotency receipt digest (`[runId, caller.id, channel, key]`).

**Hosted risk classification (owned by PR-M1):** `apps/hosted/src/events.ts` emits deterministic `run.risk_classified` events when preparing a review (defaulting standard hosted runs to `"low"`, or honoring an explicit risk tier on the executor change / workflow policy so tests and future runners can exercise `"low"`, `"medium"`, and `"high"` tiers). Under its write lock, `apps/hosted/src/coordinator.ts` reads the authoritative `r.run.riskTier` and policy `channels`:

| Authoritative risk tier | Mobile behavior and coordinator rule |
| --- | --- |
| Low | Allow one-tap approval for eligible reviewers when policy permits `mobile_push`. |
| Medium | Require explicit `mobile_push` in the workflow policy (owner-approved default for v1). Unlock Approve only after the app opens the diff for the current `(approvalId, artifactHash)` (tracked in memory; cleared on revision, workspace/session change, or stale-binding refusal). |
| High or unclassified | Enforce `web`-only for every decision even if a policy lists `mobile_push` (refuse `mobile_push` with `channel_not_allowed`). Display read-only diff and evidence with "Open in Web App". |

The mobile app drives friction directly from the server read model (`ApprovalAsk.friction.{viewArtifact, channels}` and `riskTier`) rather than duplicating a policy table.

### Native push and privacy

Register raw native tokens for the authenticated user, workspace, device session, and installation (`parseMobilePushDeviceRegistrationRequest`). Verify `deviceId` and `platform` against the active device session. Enforce uniqueness on `(platform, environment, token)`: a new registration on a reinstalled/shared device takes ownership and deletes prior owners' rows so previous users never receive pushes on that device. Dispatch only to current eligible recipients. Logout, remote revocation, and replay revocation unregister every workspace registration for the family.

**PR-M2 notify contract extensions:**
- Extend `notificationChannels` in `packages/notify/src/contract.ts` with `"mobile_push"` and add optional `workspaceId?: string` and `approvalId?: string` fields to `Notification`.
- Add a 4 KiB-capped response-body `post` helper in `packages/notify/src/http.ts` so APNs/FCM error reasons can be inspected safely.
- Implement APNs HTTP/2 (`apns.ts`, ES256 `.p8` provider JWT, `apns-push-type: alert`, no dynamic `thread-id`/`category`) over an SSRF-safe `node:http2` transport adapter (checking resolved DNS addresses in `lookup`) behind `NotificationTransport`.
- Implement FCM HTTP v1 (`fcm.ts`, RS256 service-account JWT -> OAuth2 access token, generic `notification` block + `data.payload` JSON string) over `NotificationTransport`.
- Prune tokens ONLY on exact permanent-bounce reasons (APNs `BadDeviceToken` / `Unregistered`; FCM `UNREGISTERED`); retry 429 and transient 5xx with backoff.

Use strictly the decoded opaque object `{ v: 1, workspaceId, runId, approvalId?, kind }` plus static generic alert text from `MOBILE_PUSH_ALERT_TEXT[kind]` (zero diffs, filenames, code snippets, secrets, or workspace names on the lock screen). On APNs carry the object under custom key `payload` alongside `aps`; on FCM carry its JSON serialization under `message.data.payload` (at most 1024 UTF-8 bytes before parsing), validated with `parseOpaqueMobilePushPayload`.

### Deep linking and non-looping web handoff

Share one strict grammar via `parseMobileRunLink` and `buildMobileWebHandoffUrl` in `@agentrail/contracts`:
- **Claimed app deep links:**
  - `dev.agentrail.factory://workspaces/<wsId>/runs/<runId>` (preferred, multi-workspace safe)
  - `https://<configured-host>/workspaces/<wsId>/runs/<runId>`
  - `dev.agentrail.factory://runs/<runId>` and `https://<configured-host>/runs/<runId>` (active-workspace fallback)
- **Unclaimed web handoff URL (avoids iOS/Android Universal/App Link loop):**
  - `https://<configured-host>/web/workspaces/<wsId>/runs/<runId>` (and `/web/runs/<runId>`).
  - Explicitly excluded in `/.well-known/apple-app-site-association` (`exclude: true` for `/web/*`) and omitted from Android intent filters so opening it in the system browser launches Safari/Chrome with the user's own web session instead of bouncing back into the mobile app.
  - `apps/hosted` serves the web SPA for `/web/*` and `apps/web` routes `/web/workspaces/:workspaceId/runs/:runId` (selecting the workspace via the user's session if permitted) and `/web/runs/:runId`.

### Monorepo and CI isolation

Give Expo its own `apps/mobile/tsconfig.json`, exclude `apps/mobile` from root `tsconfig.json`, and run `tsc -p apps/mobile/tsconfig.json` in `typecheck`. Keep policy/friction helpers, link routing, and session state in `apps/mobile/src/model/` as pure TypeScript tested under both Node 24 Vitest and Bun without loading React Native modules. Use `expo/fetch` (or an XHR-based stream reader) for mobile SSE since React Native's default `fetch` does not stream response bodies.

## Consequences

PR-M1 owns mobile auth, login throttling, Bearer allowlist, hosted risk classification (`run.risk_classified`), and server-enforced `mobile_push` channel attribution. PR-M2 owns notify contract extensions, HTTP/2 APNs, and FCM drivers. PR-M3 owns SDK Bearer/workspace/idempotency/SSE lifecycle. PR-M4 owns the Expo scaffold and pure models. PR-M5 wires hosted push registration/dispatch, well-known files, and `/web/*` handoff support.

## Not verified

Device builds, Keychain/Keystore persistence, live APNs/FCM delivery, Universal/App Link verification on physical iOS/Android devices, atomic refresh rotation under concurrent cellular requests, and end-to-end live hosted execution remain for implementation waves and physical QA.

## Open questions

Owner supplies production/staging origins, Apple Team ID / `.p8` key, Firebase FCM service account, and Android signing SHA-256 fingerprints before M2/M3 store builds. **GO WITH CONDITIONS** (accepted after PR-M0-R cross-vendor review).
