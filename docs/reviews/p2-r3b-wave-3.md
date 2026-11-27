# P2-R3b: review of the GPT-written Phase 2 Wave 3 tasks

- **Reviewer:** Claude Opus 5.5 (xhigh), 2026-11-27. A different vendor from the authors.
- **Reviewed:** `phase-2/wave-3` at `05314df`:
  - P2-30, MCP in `factory up` (GPT-6.2 Sol, merge `1086569`, with lead `f61ba62`);
  - P2-31, people across channels (GPT-6.2 Astra, `e193351`);
  - P2-32, the Factory MCP server (GPT-6.2 Astra, `0f9c80b`);
  - P2-34, push intake (GPT-6.2 Sol, `9d0cd51`);
  - P2-37b, the git `BranchIntegrator` (GPT-6.2 Sol, `e63713d`, wired by lead `972147f`), reviewed last, at `972147f`.
- **Verdict:** hold 2b and 2c until H1, H2 and H3 are fixed.
  - **2b:** H1 breaks check 2b(4), outbound webhooks at least once. H2 lets anyone who knows a webhook or relay URL write to the replicated log without a signature.
  - **2c:** H3 means 2c(5) can't pass.
  - **Sound:** the credential half of 2c, by reading and by its tests. Solo `factory up` is untouched unless MCP, Slack, webhooks or intake are configured. P2-37b's git hardening, retries and conflict reports.
- **Counts:** 3 high, 5 medium, 17 low.
- **AGENTS.md:** all five tasks are runtime-neutral, use only erasable syntax and keep only `test-token-…` fakes. The targeted suites pass on Node 24 and Bun 1.4.5: 273 passed and 1 skipped on each, across 28 files; P2-37b 7 of 7 on each.

## High
1. **H1: outbound webhooks give up after five attempts in about 15 seconds, and the state change is lost** (P2-31; 2b(4)). Probed on Node and Bun.
   - **Where:** `packages/notify/src/webhook.ts` (`maxAttempts = 5`), as used by `packages/cli/src/up-people-outbox.ts`.
   - **Problem:** the outbox deletes the row after the fifth attempt. A receiver down for more than about 15 seconds loses every state change in that window. The probe sent 8 events to a receiver answering 503: each was tried 5 times over 15 s, then dropped. Slack and push rows retry without limit.
   - **Fix:** capped backoff (up to 60 s) for at least a day, then a dead-letter record the operator can see.
2. **H2: unsigned and forged push deliveries are written to the coordinator's log** (P2-34; 2b(3)). Probed on Node and Bun.
   - **Where:** `packages/cli/src/up-intake.ts` (`receive` records an audit event for every refusal).
   - **Problem:** every refused delivery becomes an `intake.event_received` event in the chained, replicated log. The id is a digest of the body, so one changed byte makes a new event. 50 unsigned bodies gave 50 × 401 and 50 events. The relay doesn't check signatures (ADR-0017), so its URL is the same write path, facing the internet.
   - **Fix:** record only deliveries that pass the signature; count the rest in bounded local state; answer 401 without touching the store.
3. **H3: a Factory MCP session can't submit a `git/change`** (P2-32; 2c(5)). Read.
   - **Where:** `packages/factory-mcp/src/work.ts`.
   - **Problem:** `work.claim` drops the assignment's `access`, with the lease's git session. An untrusted worker's change is accepted only through that session's frozen push records, so `submit` always gets `invalid_report`. Nothing issues sessions yet either (P2-R3a H2).
   - **Fix:** return the lease's git remote in the claim, for a session on the coordinator host. A remote developer needs a relay route, an ADR-0014 decision.

## Medium
1. **M1: a crashed coordinator leaves its MCP gateway container and network behind** (P2-30, `up-mcp-docker.ts`, `up-mcp.ts`). Read. Nothing sweeps them; repeated crashes use up Docker's bridge networks, and the `mcp/launch-*` directory keeps that start's gateway key. Fix: label them, and sweep leftovers at start.
2. **M2: a gateway that stops for good is never noticed** (P2-30, `up-mcp.ts`). Read. `openAttempt` still mints JWTs, and MCP attempts run without their tools. Fix: mark the deployment down; `openAttempt` throws a retryable `mcp_unavailable`.
3. **M3: one slow webhook endpoint delays every Slack card and push** (P2-31, `up-people-outbox.ts`). Read. Rows go one at a time in queue order, each with a 10 s timeout, and each attempt rewrites and fsyncs the state file twice. Fix: a lane per destination, Inbox rows first, one write per pass.
4. **M4: the Linear poll window trusts the local clock to within 60 seconds** (P2-34, `up-intake.ts`). Read. A fast clock or a late-visible session falls outside both windows. Fix: advance the cursor by Linear's `createdAt`, or widen the overlap.
5. **M5: a symlink or submodule anywhere in the repository refuses every partitioned integration** (P2-37b, `packages/verify/src/branch-integrator.ts`). Probed. A whole-tree scan refuses mode `120000` and `160000`, and a tree of about 150,000 files overflows its 16 MiB buffer. Fix: drop the scan; the gates re-run on the merged head.

## Low
- **P2-30:**
  - **L1:** the gateway container resolves and dials its upstreams itself, so a name that rebinds to a private address is reached. Fix: pin the checked addresses.
  - **L2:** a coordinator restart ends every running attempt's MCP (new keys and gateway each start). Say so in ADR-0018.
  - **L3:** ADR-0006's T9 and T17 rows say the run's upstream tokens are revoked at teardown. They now expire instead, within `maxAccessTokenTtlSeconds` (300 s).
- **P2-31:**
  - **L4:** the link page doesn't say which Slack account it will bind. Fix: show it, and bind on a second POST.
  - **L5:** the outbox writes the whole state file twice, with fsync, per attempt (see M3).
- **P2-32:**
  - **L6:** the `progress` scope writes repository context that later runs read.
  - **L7:** sessions are never pruned or revoked.
  - **L8:** an authenticated request body isn't size-limited.
  - **L9:** a child session gets a new worker id, so it can't act on its parent's claim. Say so if intended.
- **P2-34:**
  - **L10:** the hooks listener has no concurrency cap or body deadline.
  - **L11:** two sources that share a signing secret accept each other's deliveries.
  - **L12:** a forged delivery answers 503 while the store is down.
- **P2-37b:**
  - **L13:** each integration fetches the whole history into an empty scratch repository within a 3-minute session.
  - **L14:** the scratch directory defaults to `tmpdir()`, which can be a RAM-backed tmpfs, and a crash leaves it.
  - **L15:** `target_changed` blocks the run until a person deletes the ref by hand.
  - **L16:** `validRequest` doesn't refuse an integrate stage id shaped like `b<n>`; the integrator's test imports the CLI's code.
- **Lanes, L17:** P2-31, P2-30 and P2-34 made small edits outside their listed lanes (`packages/slack`, `packages/broker`, one intake export). None touches a shared contract. No change needed.

## What the review found sound
- **The run JWT and the broker (P2-30):** one lease per JWT; upstream tokens keyed by run and lease; the JWT lives until the dispatcher's cap, and the broker refuses a later `exp`; every exchange checks the lease's status and deadline. With the gateway's cache off, every upstream request after the lease ends needs a refused exchange. An upstream token outlives the deadline by at most its own life, 300 s by default.
- **Tools and egress:** the gateway filters tools on every call through a CEL rule on the signed token. The sandbox reaches MCP only through `gateway.factory.internal`, with the JWT added outside the box.
- **The outbound transport:** it resolves once, checks every answer and dials the checked IP with TLS for the original name. Probed on both runtimes, it refuses loopback, RFC 1918, link-local, metadata, CGNAT and tailnet addresses, their IPv6 and mapped forms, NAT64, 6to4, Teredo, ULA and `*.localhost`. Redirects are never followed.
- **Separation of duties (P2-31):** the cross-channel test covers web, GitHub review and Slack after the requester's Slack identity moves. A GitHub binding without a numeric id never grants approval. Each Slack tap is re-checked on the server; a card closes only on the recorded outcome.
- **Link codes:** 50 bits, 10 minutes, single use, stored as digests in a 0600 file; five failed redeems lock that user for the window. Push carries only `{ runId, itemId, kind }`; webhooks are signed with Standard Webhooks headers.
- **Factory MCP (P2-32):** 256-bit bearers stored as SHA-256; a child has the same run, fewer scopes and an earlier expiry; `submit` goes through the same gates as any untrusted worker.
- **Intake (P2-34):** HMAC over the raw bytes, compared in constant time, with rotation; replays are deduplicated; relay rows and their cursor commit before the ack.
- **P2-37b:** a fresh git environment with hooks off, `protocol.allow=never` except http, no redirects; `--force-with-lease` push; fixed dates make a retry rebuild the same commit; `.gitattributes` can't hide a conflict.
- **Not run here:** the Docker suites (`MCP_GATEWAY_SUITE`, `MCP_UP_SUITE`), Linux, live Slack, Linear, Sentry and PagerDuty, and the Factory MCP on a running `factory up`.

## Fix status

Wave 3b (P2-F45 to P2-F57) started from `1926ed6`. P2-R3e re-checked these findings at `1e175dd`, and P2-R3d read H3 at the same commit. The new findings went to Wave 3c (P2-F58 to P2-F66, from `dc59886`), which P2-R3g re-checked at `b97a247`, and one to Wave 3d (P2-F70, from `769e80e`).

| Finding | Fixed by (merge or commit) | After the re-checks |
|---|---|---|
| H1 webhooks given up | P2-F50 (`8d7b515`) | Closed: R3b's probe B, re-run, delivered all 8 after recovery (R3e). Then R3e N2, N3 |
| H2 forged deliveries logged | P2-F51 (`2dcc2ca`); lead `a827f7a` (a test expectation) | Closed: probe A, re-run, gave 50 × 401 and 0 events (R3e). R3e N6 accepted |
| H3 no `git/change` from a session | P2-F49 (`a446888`): the claim returns the lease's loopback `remoteUrl`; lead `1e175dd` (`LeaseAccess.git.enabledFor`, `factoryMcpGitAccess`) | Closed at the package level (R3e) and in the wiring (R3d). A remote developer's route stays open |
| M1 gateway leftovers | P2-F47 (`a8db8eb`): labels, leftovers and `launch-*` swept at start | Closed, by reading (R3e) |
| M2 dead gateway | P2-F47: `gatewayDown`, retryable `mcp_unavailable`, one warning | Closed (R3e). Then R3e N10 |
| M3 slow endpoint | P2-F50: a lane per destination, Inbox first, one checkpoint per pass | Closed |
| M4 Linear clock | P2-F51: a 5-minute overlap | Closed. Skew over 5 minutes is still lost, because the cursor is still local time |
| M5 symlinks and submodules | P2-F46 (`8f11293`); lead `cfa6b17` | Closed: probe C, re-run, merged |
| L1 gateway DNS | P2-F47: `--add-host` pins from a checked answer | Closed. Then R3e N9 |
| L2, L3 ADR text | P2-F47: ADR-0018 and ADR-0006 | Closed |
| L4 link page | P2-F50: the first POST shows the user and workspace; a second confirms | Closed |
| L5 outbox writes | P2-F50 | Closed. Then R3e N3 |
| L6 `progress` | P2-F49: needs `context.record` | Closed |
| L7 sessions kept | P2-F49: pruned on issue | Partly: R3e N5. Closed by P2-F60 (R3g) |
| L8 body size | P2-F49: 33 MiB | Closed |
| L9 child sessions | P2-F49: in the README | Closed |
| L10–L12 hooks listener | P2-F51: 16 reads at once, 5 s deadline; shared secrets refused at start; 401 while the store is down | Closed |
| L13 whole fetch | P2-F46: a bare cache per repository; a 12-minute budget | Closed. Then R3e N4 and the budget note |
| L14 scratch directory | P2-F46; lead `853082e` (`<stateDir>/integrate`, swept at start) | Closed |
| L15 `target_changed` | P2-F46: a new `integrationId` replaces a recorded merge under a lease on the exact head | Closed |
| L16 id check, imports | P2-F46 | Closed |
| L17 lanes | No change needed | — |

## Re-checks

Each re-check below lists only its new findings in this review's area. The others are in P2-R3a's and P2-R3c's write-ups.

### P2-R3e (Claude Opus 5.5, at `1e175dd`)
- **Verdict:** 2b go; 2c no-go, on check (5) only (N1, in P2-R3a's write-up). Of 36 assigned finding ids, 35 fixed and 1 partly fixed (R3b L7). R3b's probes A to D were re-run and now behave correctly.
- **Suites:** 367 passed and 2 skipped on each runtime, in 36 files; `up-wave3` and `serve-workers-wave3`, 9 on each; Go `internal/api`; typecheck and lint. Docker hidden.

| New | Finding | Fixed by | Next re-check |
|---|---|---|---|
| N2 (medium) | A factory's first start with a webhook destination sends it the whole log. Probed: 25 earlier runs gave 200 deliveries | P2-F61 (`c9e6e17`): each destination starts at the log head when it first appears; `backfill: true` opts in. Slack and push skip the Inbox items open at their first start | Closed (R3g) |
| N3 | Dead letters grow without bound in a state file read every second | P2-F61: the newest 256 are kept and the rest counted; the state stays in memory | Closed (R3g) |
| N4 | A crash mid-fetch leaves a ref `.lock` in the integrator's cache, and the run can never integrate; cached refs are never pruned | P2-F63 (`fc889c8`): stale locks swept at start, finished runs' refs pruned, commit pins per run; lead `e6f391e` (`isTerminal`, so an unknown run is kept) | Closed for a crash (R3g). Then R3g L2 |
| Budget note | The 12-minute integration outlasts its 10-minute git session | P2-F63: the session covers the whole budget | Closed (R3g) |
| N5 | A Factory MCP bearer can't be revoked, and outlives its run | P2-F60 (`fee7149`): `factory mcp session --revoke`, from stdin or `--token-file`; the route answers 204; a finished run's bearer gets 401. Lead `20d5096` mounts the route through the input gate | Closed (R3g) |
| N6 | Intake's refusal counts appear in no diagnostics | None: refusals are warned once a minute per source, and `diagnostics()` has no caller | Accepted |
| N7 | The printed client configuration puts the bearer in argv and shell history. The same as R3d M7 | P2-F60: `--write` makes a new 0600 file and refuses an existing one or a symlink; `--token-only` for scripts | Closed (R3g) |
| N9 | The gateway's host pins are resolved once per coordinator start | P2-F62 (`d26288d`): resolved and checked again on each supervised launch | Closed (R3g). Then R3g M2 |
| N10 | Preflight passes while the gateway is down, so every MCP run fails twice | P2-F62: preflight answers `mcp_preflight_unavailable` | Closed (R3g) |

N1 and N8 are in P2-R3a's write-up.

### P2-R3d (GPT-6.2 Astra, at `1e175dd`)
Its scope was P2-F45, F48, F52, F53, F54, F56 and F57, and the lead's commits. For this review it read only H3: fixed in the reviewed wiring, since `enabledFor` limits the loopback git session to the Factory MCP's caller. Its new findings are in P2-R3a's and P2-R3c's write-ups.

### P2-R3g (Claude Opus 5.5, at `b97a247`)
- **Verdict:** 2b go; 2c go for its tasks, on two conditions (see P2-R3a's write-up). All 13 assigned finding ids fixed. Cross-vendor for P2-F60 to P2-F64.
- **Suites:** 425 passed and 3 skipped on each runtime, in 39 files; the `factory up` batch, 30 on each; typecheck and lint.

| New | Finding | Fixed by | Next re-check |
|---|---|---|---|
| M2 | One DNS failure at a supervised restart stops the MCP gateway for good. Probed | P2-F70 (`bb63f34`): a DNS exception at launch uses the restart budget, with a 250 ms back-off and fresh pins; a mixed public and private answer still stops the launch | Fixed within the restart budget (P2-R3i). Its low, a budget of about 0.75 s, fixed by lead `3bc86f1`: a relaunch whose lookups keep failing reuses the last checked pins |
| L2 | An integration killed during a fetch (SIGKILL) leaves git's locks until the next start | None: the start sweep removes them | Accepted |
| L3 | `backfill` can't be set from `factory up` | None: off is the right default, and the API has it | Accepted |

### P2-R3i (Claude Opus 5.5, high)
On P2-F69, P2-F70 and P2-F71, at `fa95262`. **Verdict: 2b go; 2c go for these tasks.** All four findings are fixed, each with a test that fails without its fix, and there is no new High or Medium. The conditions that stand: 2c(5) needs a Docker or SSH pool with no worker tags and no MCP servers in the profile (now enforced, with a reason), and 2c(2) needs the Docker red-team suite. Its lows: L1, the DNS retry lasted only about 0.75 s, fixed by lead `3bc86f1` (a relaunch whose lookups keep failing reuses its last checked pins; a first launch still needs a good lookup); L2, no `factory up` test catches a revert of the hold's re-check, accepted (P2-F69's route tests cover the check).

## Open or deferred
- **Accepted lows:** R3e N6 (no diagnostics for refusal counts), R3g L2 (locks after a killed fetch), R3g L3 (no `backfill` setting).
- **Open:**
  - **A remote developer's Factory MCP session.** `/mcp` is loopback only, so a session runs on the coordinator host. A relay route for a remote developer is an ADR-0014 decision, still open from H3.
  - **Linear clock skew over 5 minutes** still loses a session, because the poll cursor is the coordinator's time (M4).
  - **No `factory up` test drives a partitioned fanout end to end.** 2d(1) needs one before Wave 4 signs off.
  - **New DCR client ids** must be added to the deployment by hand (P2-30).
- **Behaviour to know:**
  - A run's upstream access tokens aren't revoked at teardown; they expire within 300 s (ADR-0006).
  - A coordinator restart ends running attempts' MCP access (ADR-0018).
  - A new webhook, Slack or push destination gets nothing from before it first appeared.
  - Create a 2b(2) approval after `factory up` starts: items already open at a channel's first start aren't announced.
- **Owner:** Slack, Linear (OAuth app with `actor=app`), Sentry and PagerDuty accounts; a reachable hooks endpoint or the hosted relay (the listener binds 127.0.0.1); a public HTTPS webhook receiver; an MCP provider with OAuth and the hosted CIMD document for 2c.
- **Not run by these reviewers:** the Docker suites (the lead's serial runs ran `MCP_GATEWAY_SUITE` and `MCP_UP_SUITE`), Linux, and every live provider.
