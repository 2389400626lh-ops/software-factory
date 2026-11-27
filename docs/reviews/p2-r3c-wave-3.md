# P2-R3c: review of the web app, the red team and resources (Phase 2 Wave 3)

- **Reviewer:** GPT-6.2 Sol (xhigh), 2026-11-27. A different vendor from the authors.
- **Reviewed:** `phase-2/wave-3` at `05314df`, detached:
  - P2-33, the web app's connections, notifications and context (Sonnet 5.5, merge `d839d27`);
  - P2-35, the Phase 2 red team (Fable 5.2, `0cf3f19`);
  - P2-36, resources per task (Sonnet 5.5, `8a96b8a`, with lead `d56eebc`).
- **Verdict:** hold 2b and 2c. Fix H1 to H4, and run mobile push and a successful MCP session, before closing those checkpoints. No blocker in the solo web path or in 2a. P2-36's resolver and classifier have no production caller yet; fix their findings before the Wave 4 hand-off.
- **Counts:** 4 high, 9 medium, 4 low.
- **Tests:** the targeted suites passed 502 on each runtime (Node 24.22.3, Bun 1.4.5); the server's Connect, context, push and static routes 23 on each. Typecheck, scoped Biome, the UI licence check and the production web build passed. Docker hidden; no browser, phone or external service.

## High
1. **H1: browser Connect can't finish from a teammate's machine** (P2-33; 2c(3)). Read. P2-R3a's H5 is the same finding.
   - **Where:** `apps/web/src/components/team/ConnectFlow.tsx`, `packages/broker/src/oauth-onboarding.ts`.
   - **Problem:** the web app offers "Sign in" to remote browsers, but the PKCE callback listens on the coordinator's `127.0.0.1`. The provider sends the browser to its own loopback.
   - **Fix:** limit the browser flow to the coordinator host and send others to supported options, or register a reachable HTTPS callback bound to the session and scope.
2. **H2: a successful personal Connect can't unblock the run** (P2-33 with P2-39; 2c(3)). Read.
   - **Where:** `ConnectFlow.tsx`, `packages/server/src/connection-routes.ts`, `packages/cli/src/{up-agents,up-mcp}.ts`.
   - **Problem:** the UI tells a requester their runs use their own grant, and the route stores it for `user:<id>`. But `factory up` always preflights for `bot:<team>`. The requester sees "connected" while the run stays blocked.
   - **Fix:** say on this build that the team's grant is needed, or carry one policy-chosen subject through preflight, the lease and Connect.
3. **H3: retrying a stale context write can replace a revision the editor never saw** (P2-33). Read.
   - **Where:** `apps/web/src/screens/ContextRecordScreen.tsx`, `apps/web/src/data/react.tsx`, `apps/web/src/components/context/RecordForm.tsx`.
   - **Problem:** after a 409 the new digest is installed before the reload finishes. The buttons come back over the old text, and the next write uses the new digest. The conflict panel shows only the body, though a write replaces the title, scope and tags too.
   - **Fix:** keep the draft; allow a new write only once the newer revision is loaded and shown, with exactly its digest; show every field the write replaces.
4. **H4: RT2-01 still lets an incomplete credential scan report clean** (P2-35; the evidence for 2c(2)). Read.
   - **Where:** `packages/redteam/test/{world,phase2-credentials,phase2-mcp}.ts`.
   - **Problem:** the collector ignores both `tar` exit codes and counts archive framing as scanned bytes. One failed pass can hide the other's failures. The process scan drops per-process read errors. The Docker diff misses mounted contents.
   - **Fix:** compare the expected inventory with what was read; fail on a collector's failure; classify unreadable, vanished and out-of-scope paths; plant distinct fake markers, and show that a simulated failure fails the test.

## Medium
1. **M1: no Home Screen installation metadata** (P2-33, `apps/web/index.html`; 2b(2)). Read. On iOS that can make a bookmark that doesn't open standalone. Fix: a same-origin manifest and the Apple tags.
2. **M2: a blocked run's link can pick the wrong grant scope** (P2-33, `apps/web/src/model/connections.ts`, `InboxScreen.tsx`, `AgentDecisionTab.tsx`). Read. The scope is parsed from the display message, and the run-detail link drops it. Fix: carry the trusted scope in the block.
3. **M3: push settings can say "off" while the subscription stays active** (P2-33, `apps/web/src/model/push.ts`). Probed on Node and Bun. Unsubscribe errors are swallowed. Fix: verify the subscription is gone, and reconcile with the server.
4. **M4: the stale-worker check can pass before any push** (P2-35, `phase2-team.test.ts`). Read. Setup errors count as the refusal. Fix: keep the prepared checkout and require a push-specific refusal.
5. **M5: the gateway suite proves only exchanges before a session** (P2-35, `phase2-mcp.test.ts`, `mcp-world.ts`). Read. The positive control is a failed dial, and turning the cache on leaves the suite green. Fix: a synthetic HTTPS upstream with one allowed and one withheld tool.
6. **M6: a failed classifier rule can fall through to a wider profile** (P2-36, `packages/resources/src/profiles.ts`). Read. Fix: an indeterminate rule that could win fails classification; both selection paths take an authoritative eligible set.
7. **M7: skill search and catalog reads have no input or total work bound** (P2-36, `resolver.ts`, `git-catalog.ts`, `git.ts`). Read. Fix: bound the query, the catalog work, the component count and the loaded bytes.
8. **M8: ARR text-skill search compares reported pins but doesn't verify the bytes** (P2-36, `arr.ts`, `resolver.ts`). Read. Fix: an independent expected digest, or ARR's own algorithm over the bytes.
9. **M9: a failed child write can leave a bundle cache entry that blocks later runs** (P2-36, `resolver.ts`). Probed on Node and Bun: the next resolution answers `lock_mismatch`. Fix: publish the bundle only after all its children.

## Low
1. **L1:** the service worker's click handler checks a prefix, not the parsed origin and route (`apps/web/public/sw.js`).
2. **L2:** the red team's Docker cleanup doesn't check that its networks went away, and its runtime starts with the product's prefix (`mcp-world.ts`, `world.ts`).
3. **L3:** cold catalog lock failures answer `resource_not_found` or `resource_invalid`, not `lock_mismatch` (`git-catalog.ts`).
4. **L4:** before Wave 4 uses resolved bundles, bind an approved MCP server name to the deployment's destination, not the bundle's URL (`rules.ts`, `resolver.ts`).

## What the review found sound
- **P2-33:** Connect prompts are parsed and scheme-checked before React renders them as text, with `noopener noreferrer`. The server decides personal and team scope itself and re-checks before storing. Context writes reach the server's and the domain's permission checks; push writes bind to the authenticated user. `sw.js` has no fetch handler or cache, and shows only fixed text and a validated run id. No `packages/context` module reaches the production bundle.
- **P2-35:** every attack in the plan's row has an assertion. The loopback, disclosure, captured pull and ack, and cross-source tests have real positive controls. The Docker suites are gated by `REDTEAM_SUITE=1`, and the gateway image is pinned by digest. M4 is the one case where the named operation can be skipped before the assertion.
- **P2-36:** the Git reader uses a full commit, reads blobs directly, and refuses symlinks, submodules and traversal; nothing from the catalog runs. Search results are filtered to allowed namespaces. `combineSkills` keeps group order and refuses name collisions.
- The three merges stay in their lanes and change no shared contract.

## Fix status

Wave 3b (P2-F45 to P2-F57) started from `1926ed6`. P2-R3d re-checked these findings at `1e175dd` (P2-F53 at `fb08e2b`). The new findings went to Wave 3c (P2-F58 to P2-F66, from `dc59886`), re-checked by P2-R3f and P2-R3g at `b97a247`, and one to Wave 3d (P2-F71).

| Finding | Fixed by (merge or commit) | After the re-checks |
|---|---|---|
| H1 remote browser Connect | P2-F52 (`2d60504`): the browser flow only when `flows` lists it, with a fallback to the device flow; P2-F47 (`a8db8eb`): 403 `flow_unavailable` off the coordinator host; lead `e6383cd`, `9635c99` | Closed for the agreed split (R3d, R3e). A remote browser needs a provider with the device flow |
| H2 personal Connect | P2-F47: a subject per server (`McpServer.grant`); P2-F52: the scope from `blocked.connectionScope` and honest copy; lead `1e175dd` (the requester lookup) | Partly: R3d H1, then R3g M3. P2-F71. Fixed (P2-R3i) |
| H3 stale context retry | P2-F52; P2-F50 (`8d7b515`) and lead `e6383cd` (the server's retry answers) | Closed (R3d) |
| H4 incomplete scan | P2-F53 (`fb08e2b`): `box-scan.ts`, collector failures fail the scan, the inventory compared, mounts walked, markers planted | Partly: R3d H4. Closed by P2-F65 (R3g) |
| M1 manifest | P2-F52: `manifest.webmanifest` and the Apple tags; the server already served its MIME type | Closed |
| M2 scope from the message | P2-F52; P2-F45 (`d935ed4`, `blocked.connectionScope`) | Partly: R3d M3. Closed by P2-F58 (R3f) |
| M3 push off | P2-F52: "off" verified, reconciled on load | Partly: R3d M4. Closed by P2-F66 (R3f) |
| M4 stale-worker check | P2-F53: the push step isolated | Closed, by source (R3d) |
| M5 gateway suite | P2-F53: `fixtures/mcp-upstream.mjs`, a real HTTPS session; the cache and filter mutations are caught | Closed, by source (R3d) |
| M6–M9 resources | P2-F54 (`04578da`) | Closed. M8 at the adapter's contract: real ARR needs its digest algorithm |
| L1 `sw.js` | P2-F52 | Closed |
| L2 networks | P2-F53 | Closed, by source |
| L3, L4 resources | P2-F54 | Closed |

Two web follow-ups came from the lead, not from this review: P2-F57 (`15664d0`) made solo `/connections` the real screen, and P2-F66 (`7af415b`) gave the solo Inbox dialog the Connect flow. P2-R3f closed both.

**After P2-R3d, the red team was reviewed by Claude models, not cross-vendor.** OpenAI's safety filter stopped P2-R3d's review of `packages/redteam`, after it had written its re-check. Later re-checks kept the red team out of OpenAI briefs: P2-R3f's scope left it out, and P2-R3g (Claude Opus 5.5) reviewed P2-F65, which Claude Fable 5.2 wrote.

## Re-checks

Each re-check below lists only its new findings in this review's area. The others are in P2-R3a's and P2-R3b's write-ups.

### P2-R3d (GPT-6.2 Astra, at `1e175dd`; P2-F53 at `fb08e2b`)
- **Verdict:** 2b no-go, 2c no-go. Of the original findings it was given, 24 fixed and 12 partly fixed.
- **Suites:** three targeted batches, 147, 40 and 36 on each runtime; the box-scan suite, 16 on each; the web build emitted the manifest and service worker. Docker hidden.

| New | Finding | Fixed by | Next re-check |
|---|---|---|---|
| H1 (high) | GitHub issue intake records the requester by login, so requester grants fall back to the team, and an independent Slack approver can't approve under requester exclusion | P2-F64 (`0cb74b1`): the actor's numeric id resolves to the directory user, and a pending submission keeps its requester across a rebind; lead `d25f21c` passes the team's directory | Closed (R3g). Then R3g M3 |
| H4 (high) | The box scan's parser substitutes the expected path for the reported one, and ignores the file count | P2-F65 (`b97a247`): paths asked NUL-separated and answered in base64, each checked against its question; changes from the Docker API through `docker system dial-stdio`; counts and mount rows checked; 20 mutations caught | Closed (R3g, not cross-vendor) |
| M3 | A recheck of the same missing server keeps the old Connect scope | P2-F58 (`7844c01`): a recheck under another grant blocks again with the new scope | Closed (R3f) |
| M4 | A transient browser error during reconcile deletes a working push registration | P2-F66 (`7af415b`): a failed lookup is retried 3 times, then shown as `unknown` with "Check again"; nothing is removed | Closed (R3f) |

### P2-R3f (GPT-6.2 Astra, at `b97a247`)
Verdict in P2-R3a's write-up. It closed R3d M3 and M4, P2-F57's and P2-F66's solo screens, and found nothing new in this area. `packages/redteam` was out of its scope.

### P2-R3g (Claude Opus 5.5, at `b97a247`)
- **Verdict:** 2b go; 2c go for its tasks, on two conditions; one is that 2c(2) still needs the Docker red-team suite (`REDTEAM_SUITE=1`), not run here.
- **P2-F65:** not cross-vendor. Its tests are real: removing each check (identity, total count, a mount's own row, the per-mount count) fails 1 to 3 tests.

| New | Finding | Fixed by | Next re-check |
|---|---|---|---|
| M3 | A login-only GitHub binding gives a requester's identity, and their personal grants, to another account that holds that login | P2-F71 (`7005fef`): only a binding that matches the numeric GitHub id resolves to a user; a login-only match keeps the identity fallback | Fixed (P2-R3i: probe G2 now keeps the other account an identity; a numeric-id binding still resolves) |

### P2-R3i (Claude Opus 5.5, high)
On P2-F69, P2-F70 and P2-F71, at `fa95262`. **Verdict: 2b go; 2c go for these tasks.** All four findings are fixed, each with a test that fails without its fix, and there is no new High or Medium. The conditions that stand: 2c(5) needs a Docker or SSH pool with no worker tags and no MCP servers in the profile (now enforced, with a reason), and 2c(2) needs the Docker red-team suite. Its lows: L1, the DNS retry lasted only about 0.75 s, fixed by lead `3bc86f1` (a relaunch whose lookups keep failing reuses its last checked pins; a first launch still needs a good lookup); L2, no `factory up` test catches a revert of the hold's re-check, accepted (P2-F69's route tests cover the check).

## Open or deferred
- **Owner:**
  - **Mobile push** needs HTTPS on the coordinator: the Tailscale certificate (names in public Certificate Transparency logs) or PEM files, with `--web-port`; then a real phone, and on iOS an app installed from the HTTPS page.
  - **Remote Connect:** the browser flow works only on the coordinator host; a teammate elsewhere needs a provider that supports the device flow.
  - **ARR:** the real `arrDigest` (ARR's skill digest algorithm for the pinned version); whether `ArrBundle.digest` means the factory's digest for ARR bundles too (ADR-0003).
- **Wave 4 wiring for resources (P2-40):** resolve the profile at run start; call `classify` with the authoritative eligible set; build `mcpGateway` from the deployment; render the harness's MCP configuration from `resolved.bundle.mcp` or the deployment, never from `bundle.yaml`. A corrupt mirror copy blocks resolution until removed by hand. `resources.request` mid-run isn't built, and no `factory` command writes the lock.
- **Red team:**
  - not run on Linux, or through `factory up` itself;
  - CI's `redteam` job needs `openssl`, `python3` and `docker system dial-stdio` (Docker 29.9.3 has it);
  - `trustingGatewayRunner` in `mcp-world.ts` copies the product's runner without P2-F47's labels, pins and empty proxy environment (test only);
  - an untraced `MaxListenersExceededWarning` in its Docker runs;
  - letting `openMcpDockerRuntime` add a trust anchor for a private-CA upstream, without replacing the public roots, needs design (Wave 4).
- **Web:** stale doc comments in `apps/web/src/model/phase.ts` (`connectionHelp`) and `model/types.ts` (`BlockedInfo.connection`).
