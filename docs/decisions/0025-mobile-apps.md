# ADR-0025: Native mobile review and approval

- **Status:** accepted (go with conditions)
- **Date:** 2026-12-04
- **Task:** PR-M0 · **Author:** Codex (gpt-6.2-astra)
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

Hosted currently identifies a signed session and workspace cookie before forwarding. Its runtime caches an internal API instance per user. The server supplies web attribution only on the authenticated-caller branch. The hosted coordinator separately hardcodes web in the decision event, even after verifying the binding. Mobile enforcement therefore needs all three layers. [Hosted security](../../apps/hosted/src/security.ts), [runtime](../../apps/hosted/src/runtime.ts), [action handler](../../packages/server/src/app.ts), [coordinator](../../apps/hosted/src/coordinator.ts).

The existing approval channel type includes `mobile_push`. Hosted currently emits a web-only workflow. The SDK already accepts injected fetch and streams events, and notify already accepts an injected URL/request transport. The public mobile wire contract and its executable fixtures live together. [Hosted workflows](../../apps/hosted/src/events.ts), [SDK](../../packages/sdk/src/index.ts), [notification contract](../../packages/notify/src/contract.ts), [mobile contract](../../packages/contracts/src/mobile.ts), [contract tests](../../packages/contracts/test/mobile.test.ts).

The focused contract suite passed four tests on each runtime with `bun run test packages/contracts/test/mobile.test.ts` under Node 24 and `bun test packages/contracts/test/mobile.test.ts` under Bun 1.4.5. It checks the public route/header literals and accepts or rejects decoded application payloads.

## Decision

**GO WITH CONDITIONS.** Build one Expo CNG app under `apps/mobile`. Use `dev.agentrail.factory` as the default iOS bundle ID and Android application ID, configurable by environment for staging, preview and production. Internal builds use email/password immediately. Wave 1 consumes the exported DTOs and route constants from `@agentrail/contracts`.

### Mobile auth and threat model

Login and refresh accept JSON over TLS at the mobile auth routes. Both return a flat `MobileAuthResponse` with a 15-minute Bearer access token, rotating opaque refresh token, ISO 8601 UTC access expiry, stable device session ID, public user, member workspaces and nullable active workspace. Keep the tokens in iOS Keychain or Android Keystore-backed storage via `expo-secure-store`. Device IDs identify installations and device names label them in settings. Neither proves ownership.

Each login starts a family with an absolute 30-day refresh lifetime. Store refresh-token digests and retain spent digests through family expiry. Atomically consume the current token and issue its successor. Reuse of any rotated token immediately revokes the entire device session family, including outstanding access tokens and push registrations. Check live family state on authenticated requests and terminate revoked streams. The SDK serializes refresh per family and replaces the token pair together. After a lost rotation response or revocation, require interactive login. Keep credentials out of URLs, telemetry and logs.

Require `Authorization: Bearer <accessToken>` on authenticated mobile calls and `X-Factory-Workspace: <workspaceId>` on workspace-scoped hosted and v0 requests. Resolve the ID against current membership and role before forwarding. An unknown, missing or unauthorized selection fails closed. Login, refresh and account-level session management need no workspace selection. Reject mixed Bearer and hosted session cookie requests with HTTP 400, even for invalid or expired cookies. Validate Host for every path. Browser cookie writes retain strict same-origin Origin CSRF checks. Only authenticated cookie-free Bearer traffic bypasses that browser check on protected routes. Mobile login and refresh are dedicated cookie-free credential exchanges that accept native requests without Origin and never issue session cookies.

| Route key in HOSTED_MOBILE_ROUTES | Method and input | Successful response |
| --- | --- | --- |
| login | POST MobileLoginRequest | 200 MobileAuthResponse |
| refresh | POST MobileRefreshRequest | 200 MobileAuthResponse |
| logout | POST with Bearer, empty body | 204, current family revoked |
| sessions | GET with Bearer | 200 MobileSessionsResponse, caller's active families only |
| session | DELETE with Bearer, id = deviceSessionId | 204, caller's selected family revoked |
| pushDevices | POST MobilePushDeviceRegistrationRequest with Bearer and workspace | 200 MobilePushDeviceRegistrationResponse |
| pushDevice | DELETE with Bearer and workspace, deviceId = installation ID | 204, caller's registration removed |

SSO-only workspaces keep their identity-provider requirement. The v1 handoff hook opens the hosted OIDC/SAML flow in the system browser. Hosted completes the provider callback and hands a short-lived, single-use code to a registered HTTPS app callback, bound to the initiating client's state and PKCE S256 challenge. The app verifies state and exchanges the code and verifier for the same device session. The browser retains its own cookie. SSO-only access waits for hosted SSO support.

### Approval authority

Hosted authentication sets trusted `actionChannel: "mobile_push"` for every mobile Bearer decision, including decisions reached from the inbox. Ignore client-supplied channel claims. Pass the channel from `apps/hosted/src/runtime.ts` through `packages/server/src/app.ts` to `apps/hosted/src/coordinator.ts`, including the hosted `options.me` path. Scope any cached API instance by both user and channel, or pass channel per request. Keep channel in the idempotency scope so a mobile request cannot reuse a web receipt.

| Authoritative risk tier | Mobile behavior and coordinator rule |
| --- | --- |
| Low | Allow one-tap approval for eligible reviewers when policy permits mobile_push. |
| Medium | Require explicit mobile_push in the workflow policy. Unlock Approve only after the app opens the diff for the current artifactHash. Clear that state on revision, workspace/session change or stale-binding refusal. |
| High or unclassified | Enforce web-only for every decision even if a policy lists mobile_push. Display read-only diff and evidence with “Open in Web App”. |

Use the same read-only handoff whenever policy disallows mobile. Hosted defaults may explicitly include web and mobile_push for low and medium risk. At decision time the coordinator checks current tier, permitted channels, actor eligibility, exclusions, decision constraints and the exact approval ID and bindings under its write lock. Reject disallowed mobile decisions before appending any event. Persist the trusted channel in `approval.decided`. Opening a diff is client-side friction. The server's binding check guards against applying a different revision. The handoff uses the web user's own authenticated session.

### Native push and privacy

Register raw native tokens for the authenticated user, workspace, device session and installation. Verify platform and installation against the session. Use APNs sandbox or production according to the registration and validate the environment against deployment configuration. Dispatch only to current eligible recipients. Logout, remote revocation and replay revocation unregister every workspace registration for the family.

Implement APNs HTTP/2 with an ES256 provider JWT signed by the Apple .p8 key, and FCM HTTP v1 with an RS256 service-account assertion exchanged for an OAuth2 access token. Send deliveries and the OAuth exchange through the SSRF-safe `NotificationTransport` in `@agentrail/notify`. Fix destinations to configured provider endpoints, refuse redirects and private/reserved DNS answers, and dial the validated address. Keep provider keys server-side. Prune the affected token for APNs BadDeviceToken or Unregistered and FCM UNREGISTERED. Retry 429 and transient 5xx responses with backoff.

Use exactly the decoded application object `{ v: 1, workspaceId, runId, approvalId?, kind }` plus a provider alert with generic title and body “Approval requested”. Its IDs contain 1–128 ASCII letters, digits, hyphens or underscores. The kind comes from InboxItemKind. Reject extra fields. Diffs, filenames, code snippets, secrets and workspace names have no place on the lock screen. On APNs carry the object under the custom key `payload` alongside `aps`. On FCM use the same `payload` key in `message.data`, with its JSON-serialized value to preserve numeric v across the string map. Decode only that field (at most 1024 UTF-8 bytes before JSON parsing), then use `parseOpaqueMobilePushPayload`. Treat a tap as a navigation hint. Recheck membership and fetch the live run and approval.

### Deep linking

Accept only `factory://runs/<runId>` and `https://<configured-host>/runs/<runId>` for run navigation. Parse against the exact configured HTTPS origin and path grammar, with one server-valid run ID. Reject credentials, unexpected ports, extra components, encoded separators, dot segments, queries and fragments before normalization. Keep a validated destination across login. Construct the web handoff from the trusted origin and run ID. A link never authorizes an action or changes the configured server.

Serve `/.well-known/apple-app-site-association` with the matching Apple Team ID, bundle ID and run paths. Serve `/.well-known/assetlinks.json` for the matching Android application ID and SHA-256 signing certificate fingerprint, with run paths restricted in the app manifest. Configure each environment independently.

### Monorepo and CI isolation

Give Expo its own `apps/mobile/tsconfig.json`, exclude the app from root `tsconfig.json`, and run its typecheck separately. Keep policy, link parsing and session state in `apps/mobile/src/model/` as pure TypeScript. Test those models with Node 24 Vitest and Bun without loading React Native modules. Inject native storage and notification adapters at the UI boundary.

## Consequences

PR-M1 owns authentication and channel enforcement, PR-M2 owns provider drivers, PR-M3 owns SDK transport and token coordination, and PR-M4 owns the Expo scaffold. The hosted coordinator's channel check must ship with M1 before enabling mobile writes. M5 wires registration and dispatch. Cross-vendor design review (PR-M0-R) gates Wave 1 integration.

## Not verified

This decision defines interfaces. Device builds, Keychain/Keystore persistence, provider authentication and delivery, verified links, atomic rotation under concurrent requests and end-to-end policy enforcement require the implementation waves and device or staging checks. Public release depends on signed builds, live hosted execution and a reviewer demo workspace.

## Open questions

The owner must supply the deployment origins, signing identities and staging/production provider configuration. Hosted SSO work will allocate the callback and exchange endpoints. **GO WITH CONDITIONS** for the internal email/password build and the contracts above.
