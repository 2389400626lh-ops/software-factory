# Mobile Apps Plan (iOS & Android)

**Status:** All 10 PRs (`PR-M0`–`PR-M10`) and all 4 cross-vendor reviews (`PR-M0-R`, `PR-W1-R`, `PR-W2-R`, `PR-W3-R`) implemented and integrated on `mobile/integration` (2026-12-04); ready for owner store enrollment, live APNs/FCM credentials, and physical-device QA (`docs/mobile/qa-checklist.md`).  
**Target release:** Single Expo (React Native) app in `apps/mobile` shipping to Apple App Store (iOS) and Google Play Store (Android).  
**Primary workflow (v1):** Tap native push notification -> inspect diff and verification evidence -> approve, request changes, or reject (with high-risk handoff to web).

---

## 1. Scope & architectural guardrails

Grounded in [docs/architecture-plan.md](../architecture-plan.md), [apps/hosted/src/index.ts](../../apps/hosted/src/index.ts), [packages/notify/src/contract.ts](../../packages/notify/src/contract.ts), and [packages/sdk/src/index.ts](../../packages/sdk/src/index.ts):

1. **One Expo app for both stores (`apps/mobile`).** Managed/CNG Expo with Prebuild (`app.config.ts`, `eas.json`), sharing TypeScript contracts (`@agentrail/contracts`) and API client (`@agentrail/sdk`) with the rest of the monorepo.
2. **Device-scoped mobile auth, never browser cookies.** `apps/hosted` currently authenticates via signed `HttpOnly` cookies + strict `Origin` header CSRF checks ([apps/hosted/src/security.ts](../../apps/hosted/src/security.ts)). Mobile uses short-lived Bearer access tokens + rotating refresh tokens stored in iOS Keychain / Android Keystore (`expo-secure-store`) with `X-Factory-Workspace` selection, refresh-replay revocation, and per-device session revocation. Cookie-authenticated browser requests keep strict `Origin` CSRF checks.
3. **Server-enforced approval channel & risk friction.** `packages/server/src/app.ts` currently hardcodes `channel: "web"` on `POST /api/v0/runs/:id/actions`, and `apps/hosted/src/events.ts` allows only `["web"]`. Mobile Bearer requests MUST be attributed server-side as `channel: "mobile_push"` so a mobile client can never spoof `"web"`:
   - **Low risk:** one-tap approval on mobile.
   - **Medium risk:** diff must be opened for the current `artifactHash` before approval (when workflow policy includes `mobile_push`).
   - **High risk / unclassified:** strictly `web`-only; mobile displays read-only evidence + diff with an **"Open in Web App"** handoff, and the server rejects `mobile_push` decisions.
4. **Direct APNs & FCM with opaque push payloads.** Extend `@agentrail/notify` with direct APNs (HTTP/2 ES256 `.p8` JWT) and FCM (HTTP v1 OAuth2) drivers over the SSRF-safe `NotificationTransport`. Push payloads carry **only opaque IDs** (`{ v: 1, workspaceId, runId, approvalId, kind }`) and generic alert text ("Approval requested") — never diffs, filenames, code snippets, or secrets.
5. **Monorepo & `AGENTS.md` compliance.**
   - Pure TypeScript models in `apps/mobile/src/model/` (approval friction/eligibility, deep-link allowlist parser, session/offline state) have zero React Native runtime imports so `apps/mobile/test/*.test.ts` runs under **both** Node 24 Vitest (`bun run test`) and Bun (`bun run test:bun`).
   - `apps/mobile` gets its own `apps/mobile/tsconfig.json` and is excluded from root `tsconfig.json` (same pattern as `apps/web`).
   - Cross-package imports use `@agentrail/*` only (`bun run workspace-imports:check` stays green).
   - Every commit carries DCO sign-off (`git commit -s`), zero real secrets, and tests use recorded fixtures/fakes only.
6. **Public launch dependency.** Internal TestFlight / Play Internal builds (Weeks 1–2) can run against a Render staging workspace using the simulated executor or BYO worker. Public App Store / Play Store submission (Weeks 4–6) requires live hosted execution (E2B/Vercel Sandbox or live BYO worker + forge adapter) and a pre-seeded **App Review Demo Workspace** for store reviewers.

---

## 2. Subagent assignment & vendor split

Follows the owner-confirmed Phase 3 vendor split ([docs/phase-3/plan.md](../phase-3/plan.md)): **Codex (OpenAI)** implements architecture ADRs, code, and tests; **Claude** performs cross-vendor security/design/code reviews; **Lead (`gemini-4-neon`)** coordinates waves, owns shared root config / `bun.lock` integration, runs full `bun run check`, and merges PRs.

Every implementation PR runs via `delegate_task` with `isolation: "worktree"` so parallel subagents never collide in the working tree.

| Role | Provider | Model | Settings | Owns |
| --- | --- | --- | --- | --- |
| **Lead / Coordinator** | `antigravity` | `gemini-4-neon` | `thought_level: "high"` | Task board, wave orchestration, root config & `bun.lock` regeneration, full `bun run check`, PR merges |
| **Staff Architect / Security & Systems Builder** | `codex` | `gpt-6.2-astra` | `reasoningEffort: "high"` | `PR-M0`, `PR-M1`, `PR-M2`, `PR-M5`, `PR-M8`, `PR-M10` |
| **Product / Mobile UI & SDK Builder** | `codex` | `gpt-6.2-sol` | `reasoningEffort: "medium"`–`"high"` | `PR-M3`, `PR-M4`, `PR-M6`, `PR-M7`, `PR-M9` |
| **Cross-Vendor Security, Design & Release Reviewer** | `claudeAgent` | `claude-opus-5-5` | `effort: "high"` | `PR-M0-R` (ADR review), `PR-W1-R` (Wave 1 review), `PR-W2-R` (push/backend security), `PR-W3-R` (final pre-submission release audit) |
| **Cross-Vendor Mobile UI Reviewer** | `claudeAgent` | `claude-sonnet-5-5` | `effort: "high"` | `PR-W2-R` (mobile UX, state safety, stale-hash handling) |

---

## 3. PR dependency graph & wave schedule

```mermaid
flowchart TD
    M0["PR-M0: ADR-0025 & Contracts<br/>(gpt-6.2-astra)"]
    M0R["PR-M0-R: Design Review<br/>(claude-opus-5-5)"]

    M1["PR-M1: Hosted Mobile Auth<br/>& Channel Enforcement<br/>(gpt-6.2-astra)"]
    M2["PR-M2: APNs & FCM Drivers<br/>in @agentrail/notify<br/>(gpt-6.2-astra)"]
    M3["PR-M3: @agentrail/sdk<br/>Mobile Extensions<br/>(gpt-6.2-sol)"]
    M4["PR-M4: apps/mobile Expo<br/>Scaffold & Pure Models<br/>(gpt-6.2-sol)"]
    W1R["PR-W1-R: Wave 1 Review<br/>(claude-opus-5-5)"]

    M5["PR-M5: Hosted Push Wiring<br/>& Well-Known Deep Links<br/>(gpt-6.2-astra)"]
    M6["PR-M6: Mobile Auth,<br/>Workspaces & Live Inbox<br/>(gpt-6.2-sol)"]
    M7["PR-M7: Mobile Run Detail,<br/>Diff Viewer & Approvals<br/>(gpt-6.2-sol)"]
    W2R["PR-W2-R: Wave 2 Review<br/>(claude-opus-5-5 + sonnet-5-5)"]

    M8["PR-M8: Native Push Client<br/>& Deep-Link Routing<br/>(gpt-6.2-astra)"]
    M9["PR-M9: EAS CI/CD &<br/>Store Release Runbook<br/>(gpt-6.2-sol)"]
    M10["PR-M10: E2E Integration,<br/>Maestro & QA Audit<br/>(gpt-6.2-astra)"]
    W3R["PR-W3-R: Release Audit<br/>(claude-opus-5-5)"]

    M0 --> M0R
    M0R --> M1 & M2 & M3 & M4
    M1 & M2 & M3 & M4 --> W1R
    W1R --> M5 & M6 & M7
    M5 & M6 & M7 --> W2R
    W2R --> M8 & M9
    M8 & M9 --> M10
    M10 --> W3R
```

**Lane isolation rule:** Within every wave, parallel PRs own strictly disjoint files/directories. Root `package.json`, `tsconfig.json`, and `bun.lock` changes are landed only in `PR-M4` (or by Lead during wave integration) so zero merge conflicts occur across parallel worktrees.

---

## 4. Detailed PR breakdown

### Wave 0 — Architecture Decision & Contracts (Days 1–2)

| PR | Branch | Subagent (Provider / Model / Role) | Lane (owned paths) | Depends on |
| --- | --- | --- | --- | --- |
| **PR-M0** | `mobile/pr-00-adr-and-contracts` | `codex` / `gpt-6.2-astra` (`high`, `design`, `worktree`) | `docs/decisions/0025-mobile-apps.md`, `docs/decisions/README.md`, `packages/contracts/src/mobile.ts`, `packages/contracts/src/index.ts` | None |
| **PR-M0-R** | *(review only)* | `claudeAgent` / `claude-opus-5-5` (`high`, `review`) | Read-only review -> `docs/reviews/mobile-r0-design.md` | PR-M0 |

**PR-M0 deliverables:**
- Draft **ADR-0025** (`docs/decisions/0025-mobile-apps.md`, template `0000-template.md`) covering: Expo architecture, Bearer + rotating refresh token schema & threat model, server-enforced `mobile_push` channel attribution, direct APNs + FCM opaque push design, Universal Links / App Links security, and monorepo CI boundaries.
- Add additive, runtime-neutral TypeScript DTOs in `packages/contracts/src/mobile.ts` (mobile auth login/refresh/session responses, device push registration payload, opaque push notification payload schema) without modifying existing frozen `v1beta1` event schemas.
- **Verification:** `bun run check` passes; ADR-0025 reviewed and accepted by `PR-M0-R`.

**Parallel Owner Track (starts Day 1 alongside PR-M0):**
- Enroll **Apple Developer Organization** ($99/yr, D-U-N-S) and **Google Play Console Organization** ($25 one-time, D-U-N-S).
- Reserve iOS Bundle ID and Android Application ID (e.g., `dev.agentrail.factory`).
- Provision Apple APNs `.p8` auth key (Key ID + Team ID) and Firebase project for FCM v1 service account.
- Create Expo / EAS project and staging Render deployment URL.

---

### Wave 1 — Backend Foundations, SDK & Expo Scaffold (Days 3–6, 4 PRs in parallel)

| PR | Branch | Subagent (Provider / Model / Role) | Lane (owned paths) | Depends on |
| --- | --- | --- | --- | --- |
| **PR-M1** | `mobile/pr-01-hosted-mobile-auth` | `codex` / `gpt-6.2-astra` (`high`, `implementation`, `worktree`) | `apps/hosted/src/{mobile-auth,security,accounts,index,runtime,events,model}.ts`, `packages/server/src/app.ts` (minimal trusted channel option), `apps/hosted/test/mobile-auth.test.ts` | PR-M0 |
| **PR-M2** | `mobile/pr-02-native-push-notify` | `codex` / `gpt-6.2-astra` (`medium`, `implementation`, `worktree`) | `packages/notify/src/{contract,apns,fcm,mobile-push,device-tokens,index}.ts`, `packages/notify/test/{apns,fcm,mobile-push}.test.ts` | PR-M0 |
| **PR-M3** | `mobile/pr-03-sdk-mobile-support` | `codex` / `gpt-6.2-sol` (`medium`, `implementation`, `worktree`) | `packages/sdk/src/{index,sse,hosted}.ts`, `packages/sdk/test/{hosted,sse-reconnect}.test.ts` | PR-M0 |
| **PR-M4** | `mobile/pr-04-expo-app-scaffold` | `codex` / `gpt-6.2-sol` (`high`, `implementation`, `worktree`) | `apps/mobile/**`, `tsconfig.json`, `biome.json`, `package.json` (`typecheck` script) | PR-M0 |
| **PR-W1-R** | *(review only)* | `claudeAgent` / `claude-opus-5-5` (`high`, `review`) | Read-only review -> `docs/reviews/mobile-r1-wave-1.md` | PR-M1..M4 |

**PR-M1 deliverables (Hosted Mobile Auth & Channel Attribution):**
- Endpoints:
  - `POST /api/hosted/mobile/auth/login` (email/password + `deviceId`, `deviceName`, `platform`) -> `{ accessToken, refreshToken, expiresAt, deviceSessionId, user, workspaces, activeWorkspace }`.
  - `POST /api/hosted/mobile/auth/refresh` (strict refresh rotation; reuse of an already-rotated token immediately revokes the entire device session family).
  - `POST /api/hosted/mobile/auth/logout`, `GET /api/hosted/mobile/sessions`, `DELETE /api/hosted/mobile/sessions/:id`.
- Support `Authorization: Bearer <accessToken>` + `X-Factory-Workspace: <workspaceId>` across `/api/hosted/*` and `/api/v0/*`:
  - Cookie auth retains strict same-origin `Origin` CSRF enforcement; Bearer auth skips browser `Origin` CSRF only when no session cookie is sent (reject mixed cookie+bearer).
  - Forward trusted channel attribution (`channel: "mobile_push"`) from `apps/hosted/src/runtime.ts` into `packages/server` `createApp(...)` so mobile clients **cannot** spoof `channel: "web"`.
  - Update hosted default low/medium review policy in `apps/hosted/src/events.ts` to allow `["web", "mobile_push"]` while keeping high-risk policies `["web"]`-only.
- **Verification:** `bun test apps/hosted/test/mobile-auth.test.ts apps/hosted/test/auth-and-workspaces.test.ts` + `bun run check`.

**PR-M2 deliverables (Native Push Drivers in `@agentrail/notify`):**
- Add `"mobile_push"` to `notificationChannels` in `packages/notify/src/contract.ts`.
- Implement runtime-neutral **APNs** (`apns.ts`: ES256 `.p8` provider JWT cache + HTTP/2 delivery over `NotificationTransport`, sandbox vs production host) and **FCM** (`fcm.ts`: RS256 service-account JWT OAuth2 exchange + FCM HTTP v1 delivery over `NotificationTransport`).
- Implement `DeviceTokenStore` (`device-tokens.ts`) with per-user device cap (oldest eviction) and token ownership checks.
- Implement `createMobilePushNotifier` (`mobile-push.ts`) implementing `Notifier`:
  - Emits strictly opaque payloads (`{ v: 1, workspaceId, runId, approvalId, kind }`, generic alert title/body).
  - Prunes permanently bounced tokens (`BadDeviceToken`, `Unregistered`, `UNREGISTERED`) and marks 429/5xx retryable.
- **Verification:** `bun test packages/notify/test` + `bun run check`.

**PR-M3 deliverables (`@agentrail/sdk` Mobile Extensions):**
- Extend `FactoryClient` options with `workspaceId` (`X-Factory-Workspace`), dynamic token provider / single-flight 401 refresh hook, and `Idempotency-Key` support on `actOnRun`.
- Add `HostedMobileClient` (`packages/sdk/src/hosted.ts`) wrapping mobile login, refresh, logout, session listing/revocation, workspace listing, and push device registration/unregistration.
- Add mobile-friendly SSE lifecycle helper (clean abort on background, reconnect with exponential backoff + `Last-Event-ID` on foreground).
- **Verification:** `bun test packages/sdk/test` + `bun run check`.

**PR-M4 deliverables (`apps/mobile` Expo Scaffold & Pure Domain Models):**
- Initialize `@agentrail/mobile` in `apps/mobile/` with Expo + Expo Router + TypeScript 7, `app.config.ts` (env-driven `staging`/`preview`/`production` bundle IDs, Universal Links/App Links config, iOS `NSPrivacyAccessedAPITypes`), and `apps/mobile/tsconfig.json`.
- Update root `tsconfig.json` (exclude `apps/mobile`, add `tsc -p apps/mobile/tsconfig.json` to `typecheck`) and verify `bun run workspace-imports:check` and `bun run lint` pass cleanly.
- Build pure, runtime-neutral domain modules in `apps/mobile/src/model/`:
  - `approval.ts` (mobile risk-tier friction, separation-of-duties explanations, stale `artifactHash` invalidation, high-risk web-handoff URL builder).
  - `deep-link.ts` (strict allowlisted parser for `factory://` and configured hosted `https://` run URLs; rejects untrusted hosts/paths).
  - `session-store.ts` (storage interface + in-memory test implementation).
- **Verification:** `bun test apps/mobile/test` + `bun run check` (both Node Vitest and Bun pass on pure models).

---

### Wave 2 — Push Wiring & Core Mobile Screens (Days 7–11, 3 PRs in parallel)

| PR | Branch | Subagent (Provider / Model / Role) | Lane (owned paths) | Depends on |
| --- | --- | --- | --- | --- |
| **PR-M5** | `mobile/pr-05-hosted-push-and-links` | `codex` / `gpt-6.2-astra` (`high`, `implementation`, `worktree`) | `apps/hosted/src/{push,well-known,coordinator,index}.ts`, `apps/hosted/test/mobile-push.test.ts` | PR-M1, PR-M2 |
| **PR-M6** | `mobile/pr-06-mobile-auth-and-inbox` | `codex` / `gpt-6.2-sol` (`high`, `implementation`, `worktree`) | `apps/mobile/app/(auth)/**`, `apps/mobile/app/(tabs)/**`, `apps/mobile/src/{auth,inbox,platform}/**`, `apps/mobile/test/{auth-flow,inbox-state}.test.ts` | PR-M1, PR-M3, PR-M4 |
| **PR-M7** | `mobile/pr-07-mobile-run-review-and-diff` | `codex` / `gpt-6.2-sol` (`high`, `implementation`, `worktree`) | `apps/mobile/app/runs/**`, `apps/mobile/src/review/**`, `apps/mobile/test/review-flow.test.ts` | PR-M3, PR-M4 |
| **PR-W2-R** | *(review only)* | `claudeAgent` / `claude-opus-5-5` (PR-M5) + `claude-sonnet-5-5` (PR-M6, PR-M7) | Read-only review -> `docs/reviews/mobile-r2-wave-2.md` | PR-M5..M7 |

**PR-M5 deliverables (Hosted Push Wiring & Deep-Link Well-Known Endpoints):**
- Add `POST /api/hosted/mobile/push/devices` and `DELETE /api/hosted/mobile/push/devices/:deviceId` (scoped to caller + workspace, revoked automatically on mobile logout / session delete).
- Wire `createMobilePushNotifier` into `apps/hosted/src/coordinator.ts` so transitioning a run to `awaiting_approval` (or `blocked`/`failed`) dispatches opaque pushes **only to eligible reviewers** (excluding requester/excluded principals, deduped per `(approvalId, artifactHash)`).
- Serve `/.well-known/apple-app-site-association` and `/.well-known/assetlinks.json` from env-configured Apple Team ID / Bundle ID / Android SHA-256 cert fingerprints.
- **Verification:** `bun test apps/hosted/test/mobile-push.test.ts` + `bun run check`.

**PR-M6 deliverables (Mobile Auth, Workspaces & Live Inbox):**
- Sign-in screen (email/password + staging/production server URL selector + SSO web-auth entry point), Keychain/Keystore persistence (`expo-secure-store`), automatic single-flight token refresh, and clean logout.
- Workspace switcher showing role badge per workspace and refetching inbox/SSE on switch.
- Live Decision Inbox screen: sections for **Needs your review**, **Blocked**, and **Running**; pull-to-refresh + SSE live updates (pausing cleanly on app background, resuming with `Last-Event-ID`).
- Settings screen: active mobile device sessions list with remote revoke, notification permission state, app build info.
- **Verification:** `bun test apps/mobile/test` + `bun run check` + `cd apps/mobile && bunx expo export --platform all --output-dir /tmp/sf-mobile-export` (dry-run bundle check).

**PR-M7 deliverables (Mobile Run Detail, Diff Viewer & Approval Actions):**
- Run Detail screen: work item summary, risk tier pill, quorum/approval status, stage timeline, and expandable verification gate evidence cards (fetching blob logs safely with truncation).
- Unified Diff Viewer: file list with `+/-` counts, collapsible hunks, line coloring, wrap toggle, and `diffOpenedForHash` tracking.
- Decision bar implementing risk-tier friction:
  - Low risk: one-tap `Approve` / `Request changes` / `Reject`.
  - Medium risk: requires diff viewed for current `artifactHash` before unlocking `Approve`.
  - High risk / unclassified: native approve disabled; displays **"Review & Approve in Web App"** deep handoff button.
  - Stale revision guard: SSE update or HTTP 409 immediately locks the bar with an **"Artifact updated — reload diff"** banner.
  - Blocked-run guidance composer (when role allows) and `Idempotency-Key` on all writes.
- **Verification:** `bun test apps/mobile/test` + `bun run check`.

---

### Wave 3 — Native Push Client, CI/Release Pipelines & Pre-Submission Audit (Days 12–18)

| PR | Branch | Subagent (Provider / Model / Role) | Lane (owned paths) | Depends on |
| --- | --- | --- | --- | --- |
| **PR-M8** | `mobile/pr-08-mobile-push-and-deeplinks` | `codex` / `gpt-6.2-astra` (`high`, `implementation`, `worktree`) | `apps/mobile/src/notifications/**`, `apps/mobile/app/_layout.tsx`, `apps/mobile/test/notification-routing.test.ts` | PR-M5, PR-M6, PR-M7 |
| **PR-M9** | `mobile/pr-09-eas-ci-and-release-pipeline` | `codex` / `gpt-6.2-sol` (`medium`, `implementation`, `worktree`) | `apps/mobile/eas.json`, `.github/workflows/mobile-{ci,release}.yml`, `docs/mobile/{release-runbook,store-metadata}.md` | PR-M4, PR-M8 |
| **PR-M10** | `mobile/pr-10-e2e-integration-and-hardening` | `codex` / `gpt-6.2-astra` (`high`, `test`, `worktree`) | `apps/hosted/test/mobile-e2e.test.ts`, `apps/mobile/e2e/**`, `docs/mobile/qa-checklist.md` | PR-M5, PR-M8, PR-M9 |
| **PR-W3-R** | *(review only)* | `claudeAgent` / `claude-opus-5-5` (`high`, `review`) | Read-only full release audit -> `docs/reviews/mobile-r3-release-audit.md` | PR-M10 |

**PR-M8 deliverables (Native Push Client & Cold-Start Deep Links):**
- Contextual post-login push permission flow using `expo-notifications` `getDevicePushTokenAsync()` (raw APNs / FCM device token, no Expo push relay required), synced to `POST /api/hosted/mobile/push/devices` and re-synced on token refresh.
- Notification tap router (foreground, background, and cold-start from killed state): validates payload, switches workspace if user is a member, navigates directly to `/runs/:runId`.
- Universal Link / App Link handler with auth-gate deferral (preserves intended run URL across login).
- **Verification:** `bun test apps/mobile/test/notification-routing.test.ts` + `bun run check`.

**PR-M9 deliverables (EAS CI/CD & Store Metadata):**
- `apps/mobile/eas.json` (`development`, `preview`, `production` build + submit profiles).
- `.github/workflows/mobile-ci.yml` (PR checks: Biome, `tsc`, Node Vitest + Bun tests, `expo-doctor`, `expo export`) and `.github/workflows/mobile-release.yml` (manual dispatch / tag `eas build` + `eas submit` using GitHub Secrets).
- `docs/mobile/store-metadata.md` (App Store & Play Store copy, privacy nutrition labels, Data Safety declarations, screenshot specs, seeded App Review Demo Account instructions) and `docs/mobile/release-runbook.md`.
- **Verification:** `bash scripts/ci/workflows-lint.sh` + `bun run check`.

**PR-M10 deliverables (E2E Integration, Simulator Smoke Flows & QA Checklist):**
- Full hosted + SDK E2E integration test (`apps/hosted/test/mobile-e2e.test.ts`): login -> workspace select -> device register -> submit work item -> `awaiting_approval` triggers opaque push to eligible reviewer only -> stale `artifactHash` rejected -> high-risk `mobile_push` rejected -> valid `mobile_push` approve -> apply completes -> token refresh rotation -> replay revokes session -> logout unregisters push device.
- Maestro E2E flows (`apps/mobile/e2e/`) for iOS Simulator and Android Emulator (`login-inbox-approve.yaml`, `high-risk-web-handoff.yaml`).
- Physical device & store-submission checklist (`docs/mobile/qa-checklist.md`).
- **Verification:** `bun test apps/hosted/test/mobile-e2e.test.ts` + `bun run check` + simulator run (Lead).

---

## 5. Publishing milestones & timeline

| Milestone | Target | PRs landed | Exit gate |
| --- | --- | --- | --- |
| **M0: Design locked** | Week 1 (Day 2) | PR-M0 + PR-M0-R | ADR-0025 accepted; Apple & Google organization enrollment submitted |
| **M1: Internal builds (TestFlight + Play Internal)** | End of Week 2 | PR-M1 .. PR-M7 | Signed staging builds installed on a real iPhone & Android phone; sign-in, inbox, diff, and approve verified against staging workspace |
| **M2: External Beta (TestFlight External + Play Closed Testing)** | Week 3 | PR-M8, PR-M9 | Locked-phone APNs & FCM push taps open exact run; stale artifact rejection & workspace switch verified; Apple TestFlight external review passed (and Play 12-tester / 14-day clock started if needed) |
| **M3: Store Submission (App Store + Google Play Production)** | Weeks 4–6 | PR-M10 + PR-W3-R + live hosted executor | Final Claude Opus 5.5 security audit clean; live hosted execution verified end-to-end; seeded App Review demo workspace live; screenshots + privacy disclosures submitted |

---

## 6. Open owner decisions (confirm before PR-M0 merges)

1. **Bundle / Application ID & legal entity:** Confirm `dev.agentrail.factory` (or preferred reverse-DNS ID) and organization entity name for D-U-N-S / Apple / Google Play enrollment.
2. **Medium-risk mobile approvals:** Confirm whether medium-risk approvals are enabled on mobile once the diff is opened (`channels: ["web", "github_review", "mobile_push"]`), or whether v1 restricts native approvals strictly to low-risk only (matching the strictest reading of `architecture-plan.md` §2.3) while still rendering medium/high diffs read-only with web handoff.
3. **Auth methods in v1:** Email/password + hosted OIDC/SAML browser SSO at launch, or email/password first for internal TestFlight and SSO added before public store submission.
