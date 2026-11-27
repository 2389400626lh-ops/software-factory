# P2-R3a: review of the Claude-written Phase 2 Wave 3 core

- **Reviewer:** GPT-6.2 Astra (xhigh), 2026-11-27. A different vendor from the authors.
- **Reviewed:** `phase-2/wave-3` at `05314df`, detached. The Claude-written core:
  - P2-37, fanout, `integrate` and selection (Opus 5.5, merge `6e3c7f5`, with lead `979d819`);
  - P2-32b, `Dispatcher.claimRun` and the blackboard on the worker routes (Opus 5.5, `129e97e`);
  - P2-38, context, connections and push served (Opus 5.5, `abb3f84`, with lead `8047752`);
  - P2-39, the Wave 3 assembly in `factory up` (Opus 5.5, `05314df`);
  - the lead's commits. P2-37b's integrator and its wiring (`972147f`) went to P2-R3b.
- **Verdict:** hold 2b and 2c. A teammate can't finish the default remote PKCE connection, an external Factory MCP client can't get its first session, and the assembled coordinator has no outbound webhook destination. Fanout also needs fixes before 2d.
- **Counts:** 10 high, 9 medium, 3 low.
- **Tests:** 82 targeted tests passed on Node 24.22.3 and Bun 1.4.5. Offline probes on both runtimes found wrong results through ordinary configuration, retries and concurrent starts.

## High
1. **H1: the deployment that connects MCP accounts can't give their tools to workers** (P2-39; 2c(1) and (3)). Read.
   - **Where:** `packages/cli/src/{up-agents,up}.ts`, `packages/server/src/app.ts`.
   - **Problem:** team mode runs every attempt on a worker, and a worker has no path to the coordinator's MCP gateway. A stored grant passes preflight, and the run goes ahead without its tools. Solo mode has local bindings, but its connection routes need a team caller, so nothing can connect an account there. The solo test seeds the vault directly.
   - **Fix:** carry the lease-bound gateway access to the worker's sandbox; an authenticated Connect in every deployment that offers MCP.
2. **H2: an external Factory MCP client can't get its first bearer** (P2-39; 2c(5)). Read.
   - **Where:** `packages/cli/src/{up-agents,up-factory-mcp}.ts`.
   - **Problem:** startup makes the session issuer but keeps it in process. No command or owner-socket route calls it. The test calls `sessions.issue` itself.
   - **Fix:** an authenticated owner operation that issues a short-lived, run-scoped session.
3. **H3: outbound state-change webhooks have no configuration** (P2-39; 2b(4)). Read.
   - **Where:** `packages/cli/src/{up-agents,up-people,up-integrations}.ts`.
   - **Problem:** notifications start only for Slack or web push, and never get the `webhooks` option. The destination map is always empty.
   - **Fix:** destinations with signing-key references, and notifications started for a webhook-only factory.
4. **H4: the team web origin can't register a phone for push** (P2-39; 2b(2)). Read.
   - **Where:** `packages/cli/src/up-agents.ts`, `packages/server/src/listeners.ts`, `apps/web/src/model/push.ts`.
   - **Problem:** the tailnet web listener has no TLS, and links use HTTP. A phone needs a secure origin for the service worker. This is the owner's certificate decision.
   - **Fix:** an HTTPS web origin through `expose`, the generated links and the Origin checks.
5. **H5: the browser OAuth callback goes to the wrong machine for a remote teammate** (P2-38; 2c(3)). Read. P2-R3c's H1 is the same finding.
   - **Where:** `packages/server/src/connection-routes.ts`, `packages/broker/src/oauth-onboarding.ts`.
   - **Problem:** the coordinator listens for the callback on its own loopback and gives that URL to the provider. A browser on another machine follows the redirect to its own loopback.
   - **Fix:** a reachable, registered callback bound to the caller and the PKCE state, or a client-local handoff.
6. **H6: a fanout-only workflow gets no model access for its branch agents** (P2-39). Probed.
   - **Where:** `packages/cli/src/{up-model-proxy,up-executor,up-agents}.ts`.
   - **Problem:** a workflow whose only agent is a fanout branch got an empty model list, so its grant allows no provider. Pool discovery also needs a top-level agent.
   - **Fix:** count the effective branch agents for model grants and pools.
7. **H7: two partitions can own and submit the same path** (P2-37). Probed.
   - **Where:** `packages/workflow/src/{compile,decide}.ts`.
   - **Problem:** overlapping patterns compiled. Both branches changed one file, and both went to integration. Each glob is checked alone.
   - **Fix:** exclusive ownership at compile time, and a check of the paths a branch really changed. Fail closed.
8. **H8: a non-empty merge can skip a required downstream stage** (P2-37). Probed.
   - **Where:** `packages/workflow/src/{scheduler,decide}.ts`.
   - **Problem:** integration records the merge and advances in one decision, before the merge's statistics exist. A `change.files_changed > 0` guard read zero and skipped the stage.
   - **Fix:** get the trusted statistics first, persist them with the merge, and handle "unknown".
9. **H9: a branch's fence is checked outside the transaction that commits its work** (P2-37, P2-32b). Read.
   - **Where:** `packages/workflow/src/{dispatch,engine}.ts`.
   - **Problem:** a branch report checks the lease, awaits preparation, then commits with no core fence. A blackboard append previews, then submits unfenced. A read doesn't check that the branch still runs.
   - **Fix:** admit them against the branch lease and the active branch in the store transaction, receipt first.
10. **H10: concurrent first starts can strand an encrypted vault** (P2-39). Probed.
    - **Where:** `packages/cli/src/{up-integrations,up-secrets}.ts`.
    - **Problem:** two starters sharing an empty credential store both made a key and both wrote it. The store kept one, so a vault written under the other can't be read after a restart. VAPID keys raced the same way.
    - **Fix:** an atomic create-if-absent, with every caller using the stored winner.

## Medium
1. **M1: local MCP setup looks up the current stage, not the assigned lease** (`up-agents.ts`, `packages/workflow/src/worker.ts`). Read. A local fanout branch with an MCP profile fails, and an ordinary agent keeps its first expiry after a renewal. Fix: pass the lease id, branch and fence, and check the live deadline.
2. **M2: a restart forgets whether a claim id was run-scoped** (`dispatch.ts`). Read. A changed scope can release a live assignment. Fix: persist the requested scope apart from the awarded run.
3. **M3: a retried context write can acknowledge a revision it didn't write** (`packages/server/src/context-routes.ts`). Probed: create, revise, then retry the create answered revisions 1, 2, 2. Fix: answer from the accepted command's own event.
4. **M4: a person's selection ignores `keep: 2`** (`decide.ts`, `schemas/v1beta1/stage.schema.json`). Probed. Fix: several picks, or allow only one.
5. **M5: branch verification drops the branch's own `runner`** (`up-agents.ts`, `packages/verify/src/gate-runner.ts`). Read. Fix: resolve the branch's stage for a branch pass.
6. **M6: push rotation at the cap deletes before it inserts** (`packages/server/src/push-routes.ts`). Read. A failed save loses the old registration. Fix: one store update.
7. **M7: intake can be open outside the startup sweep and the shutdown drain** (`up-agents.ts`, `up-intake.ts`, `up.ts`). Read. Solo opens its hooks before the first sweep; shutdown closes services while the web server still accepts. Fix: one ready-and-draining gate.
8. **M8: a Linear polling setting can take over a Sentry source** (`up-integrations.ts`, `up-intake.ts`). Probed at the configuration edge. Fix: check the source's type.
9. **M9: registering a known push endpoint can remove another person's registration** (`push-routes.ts`, `packages/notify/src/push-subscriptions.ts`). Read. Fix: keep the owner until they release it.

## Low
1. **L1:** reading the blackboard is unbounded (`decide.ts`, `dispatch.ts`). Fix: pages with a revision cursor.
2. **L2:** the POSIX credential store is less durable than the vault (`up-secrets.ts`). It renames without fsync, and follows symlinks when it checks the directory.
3. **L3:** say what an "advisory" selection judge means (`docs/architecture-plan.md`, `decide.ts`). As built, its ranking picks among the candidates that passed their gates.

## What the review found sound
- **Fanout:** all three kinds, gate disqualification, tie-breaking, cancellation and branch expiry. Three branch costs added up to the run's 4.5. A cold scheduler kept a completed branch and a leased sibling, and replay matched. A restart during a pending integration retry delivered one integration.
- **Merge and selection:** the merge gates re-run on the merged hash and ref. `979d819`'s conflict with paths validates. A mandatory gate failure removes a branch before ranking. A person's pick checks `canActAs`, and records no approval.
- **Dispatcher and worker protocol:** the run filter applies before any reservation. A `null` claim reserves nothing. Worker routes take the node from the transport and check the worker and fence.
- **Server:** context routes check roles and re-check the directory at write time; a stale write gets 409; a replica is read-only. `own` connections take the subject from the proven person, and `team` needs `connections.manage`. Push sends go through P2-30's checked transport.
- **Listeners and credentials:** team startup checks authority and sweeps leases before any listener. `/mcp` is loopback only, and checks both origins and its own bearer. The Slack link route needs a directory person on the tailnet. Keychain values go over stdin. POSIX secrets are 0600 files in a 0700 directory, read without following links. The vault is AES-256-GCM with fresh nonces.
- Typecheck passed, and lint exited 0 with one warning and one note. Not run: the full check, Docker, a phone, a forge, a model or any external service.

## Fix status

Wave 3b (P2-F45 to P2-F57) started from the Wave 3b-0 contracts, `1926ed6`. P2-R3d and P2-R3e re-checked it at `1e175dd`. Their new findings went to Wave 3c (P2-F58 to P2-F66), from `dc59886`, which P2-R3f and P2-R3g re-checked at `b97a247`. The last ones went to Wave 3d (P2-F67 to P2-F72), from `769e80e`, re-checked by P2-R3h at `fa95262` and by P2-R3i.

| Finding | Fixed by (merge or commit) | After the re-checks |
|---|---|---|
| H1 MCP on workers; solo Connect | Team: P2-F48 (`cd093cd`); lead `f05eb35`, `853082e`. Solo: P2-F47 (`a8db8eb`), P2-F56 (`fcf8455`), P2-F57 (`15664d0`, the web screen) | Solo closed (R3e). Team partly: R3d H2, M5, M6, then R3f H2, L2. Closed by P2-F68 (R3h); L2 accepted |
| H2 no first session | P2-F49 (`a446888`); lead `1e175dd` | Closed (R3d). Then R3d M7, R3e N1, R3f M5 (= R3g M1), R3g L5, R3h M2. The last fix, lead `6599677`, has P2-F72's team-restart test (`8a9f2be`), which fails on `6599677^`. Fixed |
| H3 webhook configuration | P2-F56 (`fcf8455`), P2-F50 (`8d7b515`); lead `853082e` | Closed (R3d, R3e). R3e N2 is in P2-R3b's write-up |
| H4 HTTPS for push | P2-F55 (`d3788c4`); lead `853082e`; P2-F52 (`2d60504`), the manifest | Closed, with fakes (R3d, R3e). R3e N8: lead `d0a28c4` |
| H5 remote browser callback | P2-F47 (`a8db8eb`); P2-F52 (`2d60504`); lead `e6383cd`, `9635c99` | Closed for the agreed split: the browser flow on the coordinator host only, the device flow elsewhere |
| H6 fanout-only model grant | P2-F56 (`fcf8455`) | Closed |
| H7 overlapping partitions | P2-F45 (`d935ed4`) | Closed |
| H8 a merge skips a stage | P2-F45 (`d935ed4`) | Partly: R3d M1, then R3f M3. Closed by P2-F67 (R3h) |
| H9 branch fence | P2-F45 (`d935ed4`) | Partly: R3d H3, then R3f M1 and M2, then R3h M1, fixed by P2-F72 (`8a9f2be`): a head needs the committed `lease.released`, not just a receipt. Fixed |
| H10 first-start keys | P2-F56 (`fcf8455`) | Closed |
| M1 local MCP by stage | P2-F47 (`localMcpHook`); lead `1e175dd` (`AgentStageHooks.lease`) | Closed |
| M2 claim scope | P2-F45 | Closed for new claims |
| M3 context retry | P2-F50 (`8d7b515`); lead `e6383cd` (the `contextRecord` doc) | Closed |
| M4 `keep: 2` | P2-F45: a person's selection compiles only with `keep: 1` | Closed |
| M5 branch runner | P2-F45 (`effectiveStage`, `passRunner`); lead `853082e` | Closed |
| M6 push rotation | P2-F50 | Closed |
| M7 input gate | P2-F56; lead `853082e` | Partly: R3d M2, then R3f H1 and M4. Closed by lead `1048f05` and `769e80e` (R3h) |
| M8 Linear over Sentry | P2-F56 | Closed |
| M9 push endpoint takeover | P2-F50 | Closed |
| L1 blackboard pages | P2-F45; lead `9c7b8b4`, `3094c9e`; P2-F49's paging (`1079b3b`) | Partly: R3d M8 (already fixed by `1079b3b`) and L1. Closed by P2-F58 |
| L2 credential store | P2-F56 | Partly: R3d L2; lead `aa69814`. R3f L1 accepted |
| L3 the judge | P2-F45, in `packages/workflow/README.md` | Closed |

## Re-checks

Each re-check below lists only its new findings in this review's area. The others are in P2-R3b's and P2-R3c's write-ups.

### P2-R3d (GPT-6.2 Astra, at `1e175dd`)
- **Verdict:** 2b no-go, 2c no-go. Of the original findings it was given, 24 fixed and 12 partly fixed. OpenAI's safety filter ended the run after it had written the re-check.
- **Suites:** three targeted batches, 147, 40 and 36 tests on each runtime; the Go data-plane and relay tests; the web build. Docker hidden.

| New | Finding | Fixed by | Next re-check |
|---|---|---|---|
| H2 (high) | Concurrent remote branches share the worker's model and MCP lookup key | P2-F59 (`9050741`): keyed by lease id and fence; a lane executor per attempt | Partly (R3f): the Docker model binding is still keyed by run, R3f H2 |
| H3 (high) | A branch report after its lease is lost gets an empty success receipt, and its head is accepted | P2-F58 (`7844c01`): `Domain.fencedBy` in core; branch outcomes go through `core.handleWorker`, fenced by the branch lease, receipt first | Partly (R3f): M1, M2 |
| M1 | Merge statistics aren't persisted | Wave 3c-0 `68008e6` (`FanoutIntegratedPayload.stats`); P2-F58 (`RunView.mergeStats`) | Partly (R3f): M3 |
| M2 | Slack and push intake bypass the input gate while it drains | Lead `d0a28c4` | Partly (R3f): H1, M4 |
| M5 | The worker's MCP front outlives the lease's deadline | P2-F59: the two-clock deadline from `worker-deadline.ts` | Partly (R3f): L2, accepted |
| M6 | MCP is offered for SSH-only pools | P2-F58: MCP needs Docker in the pool and on the worker; otherwise the run blocks with `policy_denied` and `blocked.pool` | Closed (R3f) |
| M7 | `factory mcp session` prints the bearer inside a shell command | P2-F60 (`fee7149`): `--write` makes a new 0600 file; `--token-only` for scripts | Closed (R3g) |
| M8 | The Factory MCP tool can't read a second blackboard page | Already fixed by P2-F49's paging (`1079b3b`) | Closed (R3e) |
| L1 | A branch's first request copies the whole blackboard | P2-F58: the newest 50 notes, with the older count and a cursor | Closed (R3f) |
| L2 | Two first-use durability gaps in the file store | Lead `aa69814` | Partly (R3f): L1, accepted |

### P2-R3e (Claude Opus 5.5, at `1e175dd`)
- **Verdict:** 2b go; 2c no-go, on check (5) only. Of 36 assigned finding ids, 35 fixed and 1 partly fixed. In this area: H1's solo half, H2, H3's notifications half, H4 (with fakes), H5, M1, M3, M6 and M9 fixed.
- **Suites:** 367 tests and 2 skips on each runtime, plus 9 in `up-wave3` and `serve-workers-wave3`. Docker hidden.

| New | Finding | Fixed by | Next re-check |
|---|---|---|---|
| N1 (high) | In `factory up`, a Factory MCP session loses every attempt to the coordinator's own worker. Probed | P2-F60 (`fee7149`): issuing a session holds its run for the session's worker (`heldFor`), until expiry, revocation or the run's end; a second issue gets 409. P2-F58 (`7844c01`): the dispatcher checks the hold at choice and again in the admission transaction. Lead `30af14b` wires it | Closed (R3g), probed end to end |
| N8 (low) | `integrations.web.https` is ignored without a word when there is no tailnet web listener | Lead `d0a28c4`: a warning | Closed (R3f) |

### P2-R3f (GPT-6.2 Astra, at `b97a247`)
- **Verdict:** 2b no-go, 2c no-go. Receipt-first fenced admission is atomic. `packages/redteam` was kept out of its scope.
- **Suites:** two batches, 124 and 183 tests on each runtime, plus probes on both.

| New | Finding | Fixed by | Next re-check |
|---|---|---|---|
| H1 (high) | A push delivery refused during the drain leaves a pending admission, and every later start fails replaying it | Lead `1048f05`: startup replay goes through the ungated coordinator (`IntakeRuntime.replay`); the test fails without it | Closed for restart (R3h) |
| H2 (high) | Sibling Docker lanes share one model binding keyed by run id | P2-F68 (`09d256e`): each lane binds `model-proxy:<run>/<lane>`; lead `81ace2e` (the red team reads the run id) | Closed (R3h) |
| M1 | The cancellation sweep accepts a cancelled branch's pushed head | P2-F67 (`5a5d9f9`): a head needs the lease's `release:` receipt, and a cancel's push stays evidence; lead `fa95262` (ADR-0014) | Partly (R3h): R3h M1 |
| M2 | A cold engine without the run's pinned config acks a branch report with zero events | P2-F67: `config_unavailable` rolls back; the worker gets `unavailable` | Closed (R3h) |
| M3 | Merge statistics over the 4 MiB result limit are dropped before they are bounded | P2-F67: `recordableStats`, bounded at 1 MiB before serializing | Closed (R3h) |
| M4 | Slack acks and caches a tap the draining gate refused | Lead `769e80e`: `{ ack: false }`, not cached | Closed (R3h) |
| M5 | A `work.get`-only session, or a run with an MCP profile, takes a hold it can't claim | P2-F69 (`e7e3c3a`): no hold without `work.claim`; 422 with a reason for a provider, tag or MCP mismatch; lead `7a800f8` | Partly (R3h): R3h M2, fixed by lead `6599677`. Fixed (P2-R3i: a local pool gets 422 with the reason; a `work.get`-only session holds nothing) |
| L1 | A retried first start can skip the ancestor directory syncs | None | Accepted |
| L2 | The worker's front rebuilds the runner's deadline | None | Accepted |

### P2-R3g (Claude Opus 5.5, at `b97a247`)
- **Verdict:** 2b go; 2c go for its tasks, on two conditions: run 2c(5) on a Docker or SSH pool with no worker tags and no MCP servers in the profile, and 2c(2) needs the Docker red-team suite. All 13 assigned finding ids fixed. N1 was probed end to end: on solo `factory up` with the local worker on, a held session claimed, pushed and submitted, and the gates ran on its head.

| New | Finding | Fixed by | Next re-check |
|---|---|---|---|
| M1 | Same as R3f M5 | P2-F69 | Fixed (P2-R3i) |
| L1 | A session whose token is lost holds its run until it expires | None (revocation by token exists) | Accepted |
| L4 | Each claim look opens one store transaction per active run | None | Accepted |
| L5 | No `factory up` test of the hold | P2-F69: `packages/cli/test/up-factory-mcp-hold.test.ts` | Fixed (P2-R3i: it fails when the lead's wiring is replaced) |

### P2-R3h (GPT-6.2 Astra, high, at `fa95262`)
- **Verdict:** 2b go for owner testing; 2c no-go for sign-off. 119 tests passed on each runtime. With the fixes removed, nine regression cases failed on each.
- Closed: R3f H1, H2, M2, M3, M4. Partly: R3f M1; the hold lookup (`7a800f8`); lead `fa95262`'s wording on cancelled pushes, which waits for M1's fix.

| New | Finding | Fixed by | Next re-check |
|---|---|---|---|
| M1 | A shutdown hand-back writes a release receipt with zero events, which still lets a cancelled branch's head be accepted (`dispatch.ts`, `decide.ts`, `dispatch-records.ts`) | P2-F72 (Opus 5.5, `8a9f2be`): `handedBackIn` requires that the release receipt lists the lease's `lease.released`. Its test failed before (the cancelled branch's head was accepted) | Fixed |
| M2 | At a team restart, a worker can claim a held attempt before the hold lookup exists | Lead `6599677`: the lookup is built before the scheduler. P2-F72 (`8a9f2be`) adds the team-restart test (`up-factory-mcp-restart.test.ts`), which fails on `6599677^` on both runners | Fixed |

### P2-R3i (Claude Opus 5.5, high)
On P2-F69, P2-F70 and P2-F71, at `fa95262`. **Verdict: 2b go; 2c go for these tasks.** All four findings are fixed, each with a test that fails without its fix, and there is no new High or Medium. The conditions that stand: 2c(5) needs a Docker or SSH pool with no worker tags and no MCP servers in the profile (now enforced, with a reason), and 2c(2) needs the Docker red-team suite. Its lows: L1, the DNS retry lasted only about 0.75 s, fixed by lead `3bc86f1` (a relaunch whose lookups keep failing reuses its last checked pins; a first launch still needs a good lookup); L2, no `factory up` test catches a revert of the hold's re-check, accepted (P2-F69's route tests cover the check).

## Open or deferred
- **Accepted lows:**
  - R3f L1: a retried first start can skip ancestor syncs. It needs a failed directory fsync, then a retry, then a power loss.
  - R3f L2: a gap of microseconds at the deadline boundary. Cancelling the attempt still cuts the streams.
  - R3g L1 and L4.
  - P2-F58's note: a run's own lease (not a branch's) reporting after a cancel still gets an empty success receipt. Harmless, and in `packages/workflow/README.md`.
- **Owner:**
  - **Fanout rules (P2-37):** a question, no-op or budget stop in a branch counts as a failed branch, with one retry after a retryable failure; a gate error or inconclusive result disqualifies a branch; `judge` picks among eligible candidates on its own. If §5.8's "advisory" means a person confirms, that needs a confirm step.
  - **Merge statistics (P2-F67):** CEL refuses requests over 256 KiB, so a guard on statistics between 256 KiB and 1 MiB fails closed. This predates the wave. A recovered release is labelled `closed.why: "canceled"`.
  - **HTTPS (H4):** the Tailscale certificate puts the node's name in public Certificate Transparency logs; PEM files are the other choice.
  - **Remote MCP (P2-F48):** a worker host offering MCP needs `openssl`, and the coordinator's factory-net must be restarted on the new build.
- **Later:**
  - The projection and the web app keep branch events (`stage.branch`) out of a run's current artifacts: P2-43.
  - An `io.agentrail.branch` sandbox label and the branch in the `Factory-Stage:` trailer (agent-stage).
  - Branches built at different times may have different bases; the merge goes onto the first's.
  - P2-F68: the executor could take the binding name from the sandbox entry.
  - P2-F59: the runner could expose its deadline per lease.
  - P2-32b: list the blackboard routes in `packages/sync/README.md`; an end-to-end `serve-workers` blackboard test.
- **Not run by these reviewers:** the Docker suites (the lead's serial runs ran them), a phone, live OAuth, and R3h M2's team restart race at runtime.
