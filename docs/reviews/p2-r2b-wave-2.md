# P2-R2b: review of the GPT-written Phase 2 Wave 2 tasks

- **Reviewer:** Gemini 4 Neon, 2026-11-27. The review was briefed for Fable 5.2, whose run failed at once on an API overload (529) with no output. It was run again on Gemini 4 Neon, still a different vendor from the authors.
- **Reviewed:** `phase-2/wave-2` at `a5099a6`. The GPT-written tasks: P2-F29, P2-25, P2-27 (GPT-6.2 Sol); P2-21, P2-23, P2-29 (GPT-6.2 Astra).
- **Verdict:** no-go for 2a until H1–H4 and M1–M4 are fixed. H5–H8, M5 and M7–M9 are in packages that Wave 3 wires into `factory up`; fix them before then.
- **Counts:** 8 high, 9 medium, 11 low.
- **AGENTS.md:** all six tasks are runtime-neutral, use erasable TypeScript, keep only fake credentials, and pass their suites on Node and Bun (89 each), with `go test`, `tsc` and Biome.

## High
1. **H1: the login exchange works on the tailnet, and a login cookie overrides WhoIs** (P2-21). Probed.
   - **Where:** `packages/server/src/{app,team}.ts`.
   - **Problem:** `GET /api/v0/login` runs before authentication and answers on the tailnet listener. Its cookie is marked `Secure` there even over plain HTTP. On the tailnet a session cookie then sets `via = "owner_session"`, so a tailnet user becomes the directory's owner. ADR-0015 keeps login sessions to loopback browsers, and the tailnet to WhoIs.
   - **Fix:** login on loopback only; WhoIs alone on the tailnet.
2. **H2: a requester can't withdraw their own run without the approver role** (P2-21). Probed.
   - **Where:** `packages/server/src/team.ts` (`actionRefusal`).
   - **Problem:** every `decide` maps to `approvals.decide`, so a requester's `reject` gets 403 before the decider sees it. ADR-0015 lets a requester withdraw.
   - **Fix:** let `reject` through for the run's requester (`runs.act_own`); the decider applies the withdraw rule.
3. **H3: team mode refuses `health` and the app's static files before sign-in** (P2-21). Probed.
   - **Where:** `packages/server/src/app.ts`.
   - **Problem:** the team middleware authenticates every path. Unauthenticated `health` gets 401, against ADR-0015's table, and the web app can't load to tell the person to run `factory login`.
   - **Fix:** on a coordinator, serve `health` (minimal) and decide the static shell explicitly. A replica still refuses non-owners.
4. **H4: the HTTPS listener buffers up to 256 MiB of an unauthenticated `PUT` before checking the device** (P2-23). Probed with 16 MiB.
   - **Where:** `packages/sync/src/{https,http}.ts`.
   - **Problem:** the network-facing listener reads the whole body before verifying the signature, so a few requests can exhaust memory.
   - **Fix:** check the signed headers and the device's grant before reading the body.
5. **H5: server-side request forgery through web push and outbound webhook endpoints** (P2-25, Wave 3). Probed.
   - **Where:** `packages/notify/src/bytes.ts` (`deliveryEndpoint`).
   - **Problem:** any `https://` target is allowed, including loopback, private, link-local, CGNAT and metadata addresses, and `http://127.0.0.1` always. Push endpoints come from the browser.
   - **Fix:** refuse those addresses by default, and require a transport that checks DNS results.
6. **H6: notifications reach only an Inbox item's owner, not every assignee** (P2-25, Wave 3). Probed.
   - **Where:** `packages/notify/src/routing.ts`.
   - **Fix:** route to every `assignees` entry, falling back to `owner`.
7. **H7: the push intake can't take Linear session deliveries, and a webhook and a poll of one session make two work items** (P2-27, Wave 3). Probed.
   - **Where:** `packages/linear/src/{session,poll,effects}.ts`, `packages/intake/src/push/{matcher,linear}.ts`.
   - **Problem:** `createPushIntake` hard-codes P2-04's `linearAdapter`. It doesn't know `linear.agent_session_prompted`, derives a different delivery id from the poller's, and sets `externalId` to the issue, so the effectors refuse the run's progress.
   - **Fix:** injected per-source adapters, so both paths use `createLinearSessionAdapter`.
8. **H8: OAuth discovery allows request forgery, and pools the resource's and issuer's origins** (P2-29, Wave 3). Probed.
   - **Where:** `packages/broker/src/{oauth-discovery,oauth-onboarding}.ts`.
   - **Problem:** literal private and loopback `https://` endpoints are accepted, and bare `fetch` has no check after DNS. One allowlist covers every endpoint, so a compromised authorization server can send the token request, with the code and verifier, to the resource server.
   - **Fix:** refuse those addresses; `resource_metadata` on the resource's origin only, authorization-server endpoints on the issuer's (or `additionalOrigins`).

## Medium
1. **M1: unknown-id data-plane revocations stay in memory for factory-net's lifetime, with no cap** (P2-F29, `go/factory-net/internal/api/data_grants.go`). Probed. Fix: a TTL and a size bound.
2. **M2: data-plane revocations are lost when factory-net restarts** (P2-F29). Read. A delayed install of a revoked grant is then accepted. Fix: persist them, or say in an ADR what a restart needs.
3. **M3: revoking an unknown git session id doesn't stop a delayed `Open`** (P2-F29, `gitproxy/session.go`). Probed. Fix: tombstones for unknown caller-chosen ids.
4. **M4: reopening a named git session after its cap erases push evidence inside the one-hour retention** (P2-F29). Probed. Fix: refuse `Open` for the whole retention.
5. **M5: `reauthenticateWith` refuses HTTPS peers** (P2-23, `packages/sync/src/worker-routes.ts`). Probed. Fix: an HTTPS branch.
6. **M6: `factory node retire` leaves the device key and origin, so the state directory can't rejoin** (P2-23, `packages/cli/src/node.ts`). Probed. Fix: remove both on a confirmed retire.
7. **M7: a Linear read refused before any write is reported as `outcome_unknown`** (P2-27, `packages/linear/src/effects.ts`). Probed. Fix: report `linear_refused`; keep `outcome_unknown` for ambiguous writes.
8. **M8: the OAuth loopback callback accepts the first request without checking `state`** (P2-29). Probed. A stray request aborts the flow. Fix: 400 for a wrong `state`, and keep waiting.
9. **M9: tokens issued during onboarding aren't revoked when a later check fails** (P2-29). Probed. Fix: revoke best-effort when the authorization server offers it.

## Low
1. **L1** (P2-F29): git session ids `.` and `..` are allowed and need two escaping schemes.
2. **L2** (P2-21): `GET /api/v0/nodes` checks `read_restricted`, not `runs.act_any`.
3. **L3** (P2-21): an unauthenticated `initialize` gets 403 `role_required`, not 401.
4. **L4** (P2-21): an idle SSE keepalive doesn't re-check `mayRead()`.
5. **L5** (P2-23): one 100,000-entry nonce cache for every device, and eviction stalls when the wall clock steps back.
6. **L6** (P2-23): `factory node token` and `forget` work only for the directory's owner on `node-admin.sock`, and tags are fixed to `[]`.
7. **L7** (P2-25): `NotificationChannel` includes `"teams"`, which nothing implements.
8. **L8** (P2-25): no cap on push subscriptions per user, or on signatures in a webhook header.
9. **L9** (P2-27): the Linear client allows `http://127.0.0.1` always and has no response size cap; polling aborts on a session with no `appUser`.
10. **L10** (P2-29): the client assertion's audience differs between onboarding and refresh; an unhandled rejection on stream close.
11. **L11** (P2-29): `factory connect` refuses flags before `<server>`; the handler uses unversioned `/api/connections/...`.

## Fix status

Fix round 1 (P2-F30 to P2-F34) started from `b361b5e`. The re-check, P2-R2c, read it at `0d8c236`.

| Finding | Fixed by (merge or commit) | After P2-R2c |
|---|---|---|
| H1 login on the tailnet | P2-F30 (`17f4fda`) | Closed |
| H2 requester can't withdraw | P2-F30 (`17f4fda`) | Closed |
| H3 health and the app shell | P2-F30 (`17f4fda`) | Closed |
| H4 HTTPS buffers before the device check | P2-F31 (`dd59b05`) | Closed |
| H5 push and webhook forgery | P2-F32 (`6ae8bfd`) | Closed for literal addresses; DNS checks are Wave 3's |
| H6 every assignee notified | P2-F32 (`6ae8bfd`) | Closed |
| H7 Linear sessions through the intake | P2-F33 (`01e3f6a`) | Closed |
| H8 OAuth forgery and pooled origins | P2-F32 (`6ae8bfd`) | Closed for literal addresses; DNS checks are Wave 3's |
| M1 unbounded tombstones | P2-F34 (`2f865c8`) | Closed (6 h 10 min, 4,096 entries) |
| M2 tombstones lost on restart | P2-F34 (`2f865c8`); lead `08b42e3` (`factory-net node` passes `--state-dir`) | Partly closed; then lead `f950eb7` |
| M3 git revoke before a delayed `Open` | P2-F34 (`2f865c8`) | Closed |
| M4 a reopen erases evidence | P2-F34 (`2f865c8`) | Closed |
| M5 `reauthenticateWith` and HTTPS | P2-F31 (`dd59b05`) | Closed |
| M6 retire and rejoin | P2-F31 (`dd59b05`) | Closed (the other path is N5) |
| M7 refused read as `outcome_unknown` | P2-F33 (`01e3f6a`); lead `42041c2` (a refused redelivery in the workflow) | Closed |
| M8 stray OAuth callback | P2-F32 (`6ae8bfd`) | Closed |
| M9 onboarding tokens not revoked | P2-F32 (`6ae8bfd`) | Closed as asked; success revoking the access token is N1 |
| L1 | P2-F34 (`2f865c8`) | Closed |
| L2–L4 | P2-F30 (`17f4fda`) | Closed |
| L5 | P2-F31 (`dd59b05`) | Closed (4,096 nonces per device, monotonic expiry) |
| L6 | P2-F31 (`dd59b05`) | Partly closed: `--tag` works; other admins still can't issue tokens or forget |
| L7, L8, L10 | P2-F32 (`6ae8bfd`) | Closed |
| L9 | P2-F33 (`01e3f6a`) | Closed |
| L11 | P2-F32 (`6ae8bfd`) | Partly closed: flags go anywhere; the route path waits for Wave 3's mounting |

## Re-checks

### P2-R2c (Claude Opus 5.5, xhigh, at `0d8c236`)
The re-check was briefed for Gemini 4 Neon, which hit its quota at once with no work done. It moved to Fable 5.2, then, at the owner's request, to Opus 5.5, and the Fable run was cancelled.

- **Verdict:** go for 2a on R2b's findings. Of the 17 high and medium findings, 16 closed and 1 partly closed (M2); all 8 highs closed, each R2b probe re-run.
- **Suites:** 131 Vitest tests on Node (15 files), 118 on Bun, and the Go `internal/api` and `internal/gitproxy` suites. Docker hidden.
- **M2, partly closed:** a node started with only `--socket` (the system Tailscale backend) has no state directory, so it kept revocations in memory, and no ADR said what it needs after a restart.
- **New findings** (1 medium, 7 low), and what the lead did:

| New | Finding | Status |
|---|---|---|
| N1 (medium) | Revoking the onboarding access token can kill the stored refresh token, where the provider cascades revocation (RFC 7009 allows it) | Fixed, lead `566c322`: a stored grant keeps its access token unrevoked; the fixture server has a cascading mode and a test |
| N2 | An approver's web `guide` passes the server (lead `bfac5dd`) and the decider always refuses it | Fixed, lead `ba2cfb4` reverts `bfac5dd`: the decider takes review guidance only through `github_review` |
| N3 | A device-signed HTTPS upload must finish within 60 s of signing | Open; matters only when HTTPS workers exist |
| N4 | In 2a, HTTPS still reads up to 256 MiB of an enrolled worker device's blob before refusing it | Open |
| N5 | A forgotten node, or one whose retire reply was lost, can't rejoin without deleting `device-key.pem` by hand; the CLI says only "HTTP 403" | Open |
| N6 | factory-net rewrites and fsyncs the revocation file under the data plane's lock on every revoke; a corrupt file disables the data plane with only a log line | Open |
| N7 | A test assertion was deleted rather than updated (a tailnet authenticator refusing an HTTPS peer) | Fixed, lead `fbc7496`: the test checks that `reauthenticateWith` sends HTTPS peers to the authenticator; the refusal is in `auth.test.ts` |
| N8 | The tailnet sync listener reads the body before WhoIs (pre-existing) | Open |

- **M2, after P2-R2c:** lead `f950eb7`: a socket-only factory-net node keeps its revocations in `factory-net-state` beside its socket, recorded in ADR-0018.
- **Not re-checked by a reviewer:** the lead's fixes after P2-R2c (`566c322`, `ba2cfb4`, `fbc7496`, `f950eb7`).

## Open or deferred
- **DNS-checked transports** for notify (H5), OAuth (H8), and the broker's refresh and revocation: supply a transport that checks resolved addresses and dials only an approved one. **P2-30** and **P2-31**.
- **Access-token revocation at teardown** (from N1): record per upstream whether revoking an access token cascades to the refresh token, and skip it where it does (ADR-0006). **P2-30.**
- **`/api/connections/...` against `/api/v0/...`** (L11), when the server mounts the connection handler. **P2-30.**
- **Linear wiring:** one shared intake source for both session events, poll cursor persistence and admission replay, and the effectors registered in `factory up`. **P2-34** (intake). **Owner:** live OAuth permissions, caller-supplied ids, ack timing, and whether Linear returns `agentSessions` and `agentActivities` newest first for `orderBy: createdAt`.
- **Notify wiring** into `factory up`, with a durable outbox. **P2-31.**
- **HTTPS workers** (N3, N4): 2a refuses worker calls over HTTPS, because an HTTPS coordinator has no worker data plane. Whether Wave 3 adds one is the **owner's** decision; no task holds it yet.
- **Unassigned lows:** N5 (rejoin after forget), N6 (revocation file writes and the corrupt-file signal), N8 (tailnet body read before WhoIs), and L6's remainder (node tokens and `forget` for other admins need server API routes).
- **Known gap** (P2-F34): a stage whose hard cap is longer than 6 h 10 min (a time limit over 6 h) outlives an unknown-id tombstone. Reachable only with remote workers, a long stage and a revoke racing a delayed install. Fix later by passing the lease's cap with the revocation (Go API, `packages/net` client, dispatcher), or with a coordinator maximum.
