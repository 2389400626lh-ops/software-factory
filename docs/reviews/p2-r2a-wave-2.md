# P2-R2a: review of the Claude-written Phase 2 Wave 2 tasks

- **Reviewer:** GPT-6.2 Astra (xhigh), 2026-11-27.
- **Reviewed:** `phase-2/wave-2` at `b361b5e`, the first-parent range `ac43daf..b361b5e`. The Claude-written tasks: P2-F28, P2-20 (Opus 5.5); P2-20b, P2-22, P2-22b, P2-26 (Sonnet 5.5); P2-24, P2-28 (Fable 5.2); and the lead's commits.
- **Verdict:** hold milestone 2a. The production Docker worker can't complete the tailnet route. A coordinator restart can break running attempts, drop accepted push evidence and refill a spent model budget. Plain `factory up` can serve a bound team's history without team checks.
- **Counts:** 7 high, 11 medium, 2 low.

## High
1. **H1: Docker workers can't use the production relay, and Linux Unix workers get unusable git addresses** (P2-20, check 1). Probed.
   - **Where:** `packages/cli/src/worker.ts`, `up-docker-gateway.ts`, `up-serve-workers.ts`; `packages/agent-stage/src/executor.ts`; `go/factory-net/internal/{gateway,relay,gitproxy}`.
   - **Problem:**
     - The Docker lane keeps only the relay's port, so the harness gets `/openai/v1` where the relay needs `/model/openai/v1`.
     - Git and model share one relay authority, so an ordinary git request needs a model credential.
     - On a one-machine Linux worker, `gitReach` asks for a bridge address, which the egress allowlist then refuses.
   - **Fix:** keep the model path; enforce git and model credentials on separate routes; a loopback git session for a Unix Docker gateway.
2. **H2: plain `factory up` can serve a bound team's history without team checks** (P2-20, checks 4–5). Read.
   - **Where:** `packages/cli/src/up.ts`, `up-agents.ts`; `packages/server/src/core-source.ts`.
   - **Problem:** the authority check sits inside agent preparation. Plain startup and `--verify` skip it, so a stopped coordinator's store, or a copy, is served to any loopback client.
   - **Fix:** check the store's role and identity at the common entry, before replay, verification or any listener. Keep never-bound and promoted solo stores working.
3. **H3: a restarted tailnet coordinator can't reclaim its own live listeners** (P2-20, check 3). Read.
   - **Where:** `packages/cli/src/up-serve-workers.ts`; `go/factory-net/internal/api/{data_plane,expose}.go`; `packages/workflow/src/dispatch.ts`.
   - **Problem:** a killed coordinator leaves its data plane in factory-net, and the next start gets a conflict. An orderly stop removes the grants with the plane, and renewing a missing grant doesn't reinstall it.
   - **Fix:** reconcile the plane, target and exposures before accepting work; keep unexpired grants; tell a renewing worker when access is gone.
4. **H4: a running Unix attempt loses its proxy endpoints across a coordinator restart** (P2-20, check 3). Read.
   - **Where:** `packages/cli/src/{up-model-proxy,worker,up-executor,up-sandboxes,up-agents,up-git-proxy}.ts`.
   - **Problem:** the model proxy binds port 0, and a lane pins the address it saw. Unix startup supervises a fresh git proxy on a new control socket, so the restarted coordinator can't freeze, extend or query the old session. The test fixture hid both.
   - **Fix:** a stable endpoint for running lanes, and the original git session controller kept for the life of its grant.
5. **H5: recovery drops a frozen, durable push snapshot before recording its head** (P2-F28, blocker 3). Probed on Node and Bun.
   - **Where:** `packages/workflow/src/dispatch.ts`.
   - **Problem:** interrupted after the freeze and the persisted push, with the proxy session gone on restart: `takeHead` read the absence as done and cleared the owed close. The run had no accepted head.
   - **Fix:** keep the session id, freeze proof and completeness with the evidence, and recover from them.
6. **H6: restoring a lease token refills the run's model budget** (P2-20, check 3). Probed on Node and Bun.
   - **Where:** `packages/model-proxy/src/registry.ts`, `packages/cli/src/up-model-proxy.ts`.
   - **Problem:** 70 of 100 tokens settled, then a restart: settled usage read zero and a further 70 was admitted. Dollars reset the same way.
   - **Fix:** account settled usage per run durably, and reconcile reservations conservatively on restart.
7. **H7: a queued renewal can move the core lease past its hard cap** (P2-F28). Probed on Node and Bun.
   - **Where:** `packages/workflow/src/dispatch.ts`, `packages/core/src/leases.ts`.
   - **Problem:** the dispatcher samples the time left before the store transaction, and core adds it to a later clock. A 13 ms gap gave an expiry 13 ms past the cap. Confirmation at the cap also kept a live fence whose TTL was already past it.
   - **Fix:** enforce an absolute deadline in the transaction; confirmation at the cap returns expired.

## Medium
1. **M1: one stalled freeze holds a sweep for two heartbeats** (`dispatch.ts`). Probed. Fix: one deadline for the whole sweep.
2. **M2: the coordinator accepts worker RPCs on its replica-only HTTPS listener** (`up-serve-workers.ts`, `packages/sync/src/https.ts`). Read. An enrolled worker device can take an attempt that HTTPS can't run (no data plane). Fix: refuse worker routes there.
3. **M3: a refused browser gets JSON or demo data instead of the refused page** (`packages/server/src/app.ts`, `apps/web/src/data/{http-client,select}.ts`). Probed. Fix: a public shell or a server-rendered refusal; access errors handled at the first request.
4. **M4: the unknown-outcome dialog promises "It can't happen twice" and can send a retry with no effect key** (`apps/web/src/screens/InboxScreen.tsx`). Read. Fix: describe the residual risk; send only the reviewed key.
5. **M5: losing the preflight adapter on restart turns a missing connection into a passed check** (`packages/workflow/src/{engine,preflight}.ts`). Probed: the run left `needs_connection` with two leases granted. Fix: a retryable "checker unavailable".
6. **M6: Slack marks the first vote on a multi-person approval as final** (`packages/slack/src/{cards,app}.ts`). Read. Fix: re-read after a vote; keep the button until the quorum closes.
7. **M7: a low-privilege context note can displace a maintainer's convention from a pack** (`packages/context`). Read. Fix: a supersession needs authority over its target.
8. **M8: a context reader can change the cached view without an event** (`packages/context/src/model.ts`). Probed. Fix: deep-immutable results.
9. **M9: a complete tailnet replica can't cold-start offline** (`packages/cli/src/replica.ts`). Read. It needs factory-net's `self` before opening its own copy. Fix: keep the replica's identity on join.
10. **M10: the machine-derived coordinator key can accept a copied store, or refuse its own host** (`packages/cli/src/coordinator-identity.ts`). Read. Fix: a high-entropy installation id outside the state directory; explicit failures; no automatic rebind.
11. **M11: reservation overlap admits a path component no repository can hold** (`packages/context/src/paths.ts`). Probed: `src/.?/end` and `src/?./end` overlap only on `..`. Fix: realizable components only.

## Low
1. **L1: a login error reply can repeat a login code on stderr** (`packages/cli/src/{login,team-client}.ts`). Fix: a fixed diagnostics vocabulary.
2. **L2: Slack artifact links bypass delimiter escaping** (`packages/slack/src/cards.ts`). Fix: parse and validate the URL, encode delimiters, fall back to the label.

## What the review found sound
- The targeted suites passed on Node 24 and Bun 1.4.5 (352 and 351 plus one skip; 154 each in the extra CLI and contract batch). Lint, typecheck, the UI licence check, `git diff --check` and the secrets scan passed.
- On the flagged path, the startup order follows ADR-0018: the authority gate, then the sweep, then the listeners.
- Team actions carry `via.authenticatedBy` into the decider. The server enforces disclosure apart from the browser's controls. Lease-token records hold only SHA-256 hashes, in a 0600 file.

## Fix status

Fix round 2 (P2-F35 to P2-F40) started from `5c94f89`. The first re-check, P2-R2d, read it at `0d8c236`. Its new findings went to fix round 3 (P2-F41 to P2-F44).

| Finding | Fixed by (merge or commit) | After P2-R2d |
|---|---|---|
| H1 Docker worker routes | P2-F36 (`d147547`) | Closed |
| H2 plain start serves a bound store | P2-F37 (`4578f6e`), P2-F37b (`aee1680`) | Closed |
| H3 tailnet listeners after a restart | P2-F35 (`892321c`) | Partly closed: N3, N5, N9 |
| H4 Unix lanes lose their endpoints | P2-F35 (`892321c`); lead `b89d348` (`keepFor`), `39c7d28` (socket path limit) | Partly closed: N3, N4, N8 |
| H5 recovery drops a frozen head | P2-F38 (`a1d5c1d`) | Closed |
| H6 restart refills the model budget | P2-F35 (`892321c`) | Partly closed: N1, N2 |
| H7 renewal past the hard cap | P2-F38 (`a1d5c1d`) | Closed (N7 is separate) |
| M1 a sweep held two heartbeats | P2-F38 (`a1d5c1d`) | Closed |
| M2 worker RPCs over HTTPS | P2-F35 (`892321c`) | Closed |
| M3 refused browser | P2-F39 (`8514e9a`), client; P2-F30 (`17f4fda`), server | Closed |
| M4 unscoped unknown-outcome retry | P2-F39 (`8514e9a`); lead `42041c2` (a refused redelivery blocks `outcome_unknown`) | Closed |
| M5 missing preflight checker | P2-F38 (`a1d5c1d`) | Closed |
| M6 Slack quorum | P2-F40 (`327f75f`) | Partly closed: N12 |
| M7 a note displaces a convention | P2-F40 (`327f75f`) | Closed, enforced at read time (agreed) |
| M8 mutable context reads | P2-F40 (`327f75f`) | Closed |
| M9 replica offline cold start | P2-F37 (`4578f6e`) | Partly closed: N13 |
| M10 machine-derived key | P2-F37 (`4578f6e`), P2-F37b (`aee1680`) | Partly closed: N6, N10 |
| M11 unrealizable overlap | P2-F40 (`327f75f`) | Closed |
| L1 login code on stderr | P2-F37 (`4578f6e`) | Closed |
| L2 Slack link delimiters | P2-F40 (`327f75f`) | Closed |

Lead `b492177`, `0d8c236` and `ddfe8bc` carried the fixes into ADR-0013, ADR-0014, ADR-0018 and the lease contract.

## Re-checks

### P2-R2d (GPT-6.2 Astra, xhigh, at `0d8c236`)
- **Verdict:** hold. Of the 18 high and medium findings, 12 closed, 6 partly closed, none open. Both lows closed.
- **Suites:** 26 targeted files, 348 passes and 2 skips on each runtime (the skips are the Docker clone/push/model tests, with Docker hidden). The Go API, gateway, relay and git-proxy suites passed.
- **New findings** (N1–N6 high, N7–N13 medium), and fix round 3:

| New | Finding | Fixed by |
|---|---|---|
| N1 | A damaged model spend file restores zero and reopens spending | P2-F41 (`45b5e61`): the file is validated whole; a `created` marker tells first use from a lost file; a damaged or lost file is kept, and no lease token is minted or accepted (503 with the reason) |
| N2 | Restored tokens can spend before the run's recorded spend is checked | P2-F41: restored runs are held until reconciled; failures are retryable |
| N3 | One settling request erases every saved lease token on an orderly stop | P2-F41: `close()` refuses new requests, drains for 5 s and keeps lease records |
| N4 | A taken model-proxy port moves the address while running lanes keep the old one | P2-F41: a taken saved port with live lease tokens refuses startup, naming the port; with none live it listens elsewhere |
| N5 | A second coordinator can take over the first one's data-plane target | P2-F43 (`344dfeb`): reclaiming needs the same coordinator identity and state directory; worker listeners bind before the model route changes |
| N6 | The installation id can sit inside the copied state directory | P2-F42 (`4f947cd`): equal or nested directories are refused after resolving symlinks, before an id is made or read |
| N7 | A fractional-hour stage limit throws after leasing the run | P2-F44 (`bbfa4e2`): the cap is rounded down to a whole millisecond and clamped; negative or NaN means no time left |
| N8 | A renewal is acknowledged when its new expiry didn't reach disk | P2-F41 (model half: saved before it answers, `model_token_persistence`); lead `36c99f6` (the worker sees `unavailable`); P2-F43 (git half: keeper metadata must persist) |
| N9 | Concurrent callers both win one stale exposure | P2-F43: one winner, with a race test under `-race` |
| N10 | An identity refusal writes the wrong node name into `coordinator.json` | P2-F42: the sidecar is written only after the store admits the coordinator; `--node` wins over a kept sidecar |
| N11 | A crashed git proxy leaves its old shell keeper running | P2-F43: one keeper deadline per proxy generation; a supervised crash retires the old group |
| N12 | Slack labels a withdrawn approval "Approved" | P2-F44: an optional `outcomes` lookup; only `satisfied` says "Approved by" |
| N13 | An offline cold start loses the replica's last sync time | P2-F42: the last whole-page sync time is kept in the copy's store; `--rebuild` clears it |

### P2-R2e (GPT-6.2 Astra, high, at `36c99f6`)

**Verdict at `36c99f6`: hold for one blocker, E1;** no solo-path blocker. Of the 19 items re-checked (N1–N13, and the partly closed H3, H4, H6, M6, M9, M10), **11 closed, 8 partly closed, 0 open**. Every part still open came down to E1–E5 below. The solo agent suite passed on both runtimes.

| ID | Finding | Fix | Status |
| --- | --- | --- | --- |
| E1 (high, blocker) | A model-token renewal read the clock three times and ignored the registry's answer, so one that began just before the old expiry answered ok for a lapsed token, or pruned it from the ledger | lead `98cb7f6`: one admission instant for the preview, the kept record and the move; a refused move rolls back and refuses. Tests: a clock ticking 1 ms per reading from 1 ms before the expiry (fails without the fix), and a renewal at the expiry (refused) | fixed |
| E2 (medium) | A failed first-use marker write still admitted spending, so a later lost ledger could refill an account | lead `98cb7f6`: the write that needed the marker reports failure, so nothing chargeable is admitted until it exists | fixed, not covered by a test (failing only the marker's write needs an injected file system) |
| E3 (medium) | Moving a coordinator's state directory (or, on macOS under Node, a case-only spelling of it) changes its factory-net owner, so the surviving data plane can't be reclaimed | none: an owner id that survives a move is a design change | **open**: after moving a state directory, restart `factory-net node` before `factory up` (Wave 3, with the team quickstart) |
| E4 (low) | A whole replica copy with no kept sync time still said "never synced" | lead `793d94b`: "last sync time unknown", counted stale | fixed |
| E5 (low) | A lease cap past what a Date holds turned the taken-port refusal into a RangeError without the port | lead `98cb7f6`: the port and the remedy are always named | fixed |

With E1 fixed, N8 and the restart findings H3 and H4 are closed as far as the re-check's probes reach; E3 is the one restart case left, with its workaround.

## Open or deferred
- **Accepted constraints** (recorded by P2-R2d):
  - a kept git session's forge credential isn't refreshed after a coordinator restart (documented in ADR-0014);
  - context supersession (M7) is enforced at read time. Refusing it at write time needs a cross-stream lookup in core. **Owner.**
- **Skipped by the lead:** rolling back factory-net routing when the outer web bind fails late in startup (raised by P2-F43). Only the same coordinator can reclaim its routing, so the failed start leaves workers as after a crash, and the next start reclaims.
- **Upgrade notes (dev nodes only, nothing released):**
  - a factory-net started before P2-F43 needs one restart to clear unowned routes;
  - a tailnet replica copied before P2-F37 needs one online start to save its identity;
  - a copy made before P2-F42 shows "never synced" offline until its first page.
- **Not verified by any review:** Linux, Docker inside a real container on a worker, the owner's two-machine tailnet. These are the **2a checkpoint (owner)**.
- **Slack wiring:** pass `outcomes` to `createSlackApp` (N12), keep link codes across restarts, and limit failed redeem attempts: **P2-31**.
- **Context wiring:** API routes and MCP tools, **P2-32** and **P2-33**; agent-written notes reach prompts and must be treated as untrusted, **P2-42**.
- **Later, unassigned:** lost access is caught in the CLI wrapper rather than the dispatcher (P2-F35's note).
- **E3 (P2-R2e):** a moved state directory changes the coordinator's factory-net owner; until an owner id survives a move, restart `factory-net node` after moving one. With the team quickstart (Wave 5) and its restart runbook.
