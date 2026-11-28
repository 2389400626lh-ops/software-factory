# P2-R2: review of the GPT- and Gemini-written Phase 2 Wave 4 code

> **Wave 4's P2-R2** (Claude Fable 5.2), on the GPT- and Gemini-written code, at `d01d4db`. Below is the review as written, then the re-check P2-R2b.
> **What happened next:**
> - P2-F73, P2-F74 and P2-F75 fixed its findings, with lead `5e2d33c`;
> - P2-R2b (Fable, at `7a203bb`) gave a go for 2d: 22 of 22 fixed, no new High or Medium.


- **Reviewer:** Claude Fable 5.2, 2026-11-27. A different vendor from the authors.
- **Reviewed:** `phase-2/wave-4` at `d01d4db`.
  - P2-41, previews and joining, the worker's half (merge `232c5dc`);
  - P2-42, the context pack and intent briefing in the prompt (`d94134a`);
  - P2-45, fanout end to end through `factory up` (`d8121c3`);
  - P2-46, profiles resolved at the coordinator and context on the request (`4e8b702`);
  - P2-47, the team policy domain, `factory team policy` and the Wave 4 routes (`7d09cfd`);
  - the lead's `2cbd412`, and how P2-48 (`ddb3b18`) calls these pieces.
  - P2-40b isn't merged, so the worker's half of sessions and previews is reviewed against ADR-0020 and the contract.
- **Verdict:** hold 2d(5) until H1 and H2 are fixed. 2d(1), 2d(3) and 2d(4) can go ahead.
  - **2d(1), fanout and integrate: sound.** P2-45's four tests pass on both runtimes. Probe C shows the integrate gate runs on the merged tree, and that a failing one blocks the run with no pull request. The tests themselves can't tell that (M4).
  - **2d(3), profiles: sound for skills.** The archive is checked against its hash on the worker, `lock_mismatch` ends the attempt, `resource_unavailable` is retried, and a lease reads only its own archive. A bundle that names an MCP server still can't resolve: that is the URL question the lead already carries, not a finding here.
  - **2d(4), context: sound, with M2 to fix.** The pack and the briefing are fenced as data, the budget trims only the pack, the issue text is never cut, and a remote worker's prompt is the local one. An agent-written record can still pass part of itself off as a person's record (M2).
  - **2d(5), previews and joining, the worker's half: hold.**
    - H1: on Node 24, any peer of the gate, admitted or refused, ends the worker process by closing a WebSocket upgrade. Not reproduced on Bun 1.4.5.
    - H2: on native Linux Docker a preview opens only when the worker and the sandbox share a uid.
    - ADR-0020's conditions 1–3 otherwise hold at the gate: a tagged node, an unbound identity and a missing address are refused; the cookie is stripped both ways; nothing is served after the lease. It stays closed until P2-40b builds the coordinator's half.
- **Counts:** 2 high, 4 medium, 13 low.
- **AGENTS.md:** all five tasks are runtime-neutral, use only erasable syntax, import with `.ts`, and keep only `test-token-…` fakes.
  - The targeted suites pass on Node 24 and Bun 1.4.5: 186 passed and 58 skipped on each, across 22 files. The skipped ones need Docker, SSH or factory-net suites that were hidden.
  - Lanes: see L13.

## High

1. **H1: closing a WebSocket upgrade on the preview gate ends the worker process on Node 24, before the viewer is authorised** (P2-41, check 2d(5)). Probed on Node and Bun.
   - **Where:** `packages/workflow/src/worker-preview.ts:186-223` (`upgrade`).
   - **Problem:** Node's HTTP server takes its own `error` listener off a socket before it emits `upgrade`. The handler adds `close` listeners only, then awaits WhoIs and the coordinator. A write to a peer that has gone raises `error` on a socket with no listener, which is an uncaught exception.
     - **Refused peers too.** A tagged node, or anyone with no identity, sends the upgrade and closes. The gate's `403` then hits a closed socket. Probe A2: three tries, three `EPIPE`, and the process exits 1 without the probe's own listener.
     - **Ordinary use.** A viewer closes a tab while a dev server's live-reload socket is sending. Probe A: `ECONNRESET` in solo mode over TCP, `EPIPE` in tailnet mode over the gate's Unix socket.
     - **What dies:** `factory worker` with every attempt on it, or, in solo mode, `factory up` itself. Nothing installs a process-level handler.
     - **Bun 1.4.5:** the same probes raise nothing. The Bun binary is the main distribution (ADR-0007), so this is the Node fallback's defect. The plain HTTP path is safe on both (probe A3).
   - **Fix:** add `client.on("error", …)` as the first statement of `upgrade`, before any await, and destroy the origin request and the app socket from it. Don't write the `403`, `502` or `101` to a destroyed socket.
   - **Test:** in `worker-preview.test.ts`, for an admitted and for a refused peer: send the upgrade, close before and after the `101`, and assert that no `uncaughtException` fires and that the next request is still answered. It fails on Node today.
2. **H2: on native Linux Docker, a preview opens only when the worker's uid is the sandbox's** (P2-41, check 2d(5)). Read, with a kernel probe.
   - **Where:** `packages/sandbox/src/preview.ts:55-66` (`expose`, the non-Desktop branch).
   - **Problem:** the worker pins the relay's socket with `link()` so the workload can't swap it for a symlink. With `fs.protected_hardlinks=1`, Linux lets only the owner (or `CAP_FOWNER`) hard-link a socket. The relay runs as the container's user, so the socket is that user's.
     - Probe E, in one container on a 7.0 kernel with the sysctl at 1: a socket made by uid 65534, 0 or 1001 can't be linked by uid 1000 (`EPERM`). One made by uid 1000 can.
     - `link` throws, `expose` fails, and the timeline says "The sandbox preview could not start". The attempt carries on with no preview.
     - systemd sets this sysctl on every mainstream distribution. So a Linux worker gets no Docker preview unless it runs as root or happens to share the image user's uid.
     - **Why the tests pass.** The lead's Docker runs are on Docker Desktop, which takes the other branch. CI's `sandbox-suite` runs `docker.test.ts` with the reference image, whose `sandbox` user is uid 1001 (checked); GitHub's Ubuntu runner user is 1001 as well (not checked here). `preview.test.ts`, the one with `untrusted: true` (uid 65534), runs only with `SF_P2_41_PREVIEW_IMAGE`, which no script sets.
   - **Fix:** move the socket instead of linking it. The worker owns the sticky directory, so it may `rename()` another uid's socket out of it into its 0700 parent, and the listener keeps working (probe E's last line). Or take the gateway-container branch on Linux too.
   - **Test:** run `preview.test.ts` (`untrusted: true`) in CI's sandbox suite on Linux, as a worker whose uid is neither 0 nor 65534. It fails today.

## Medium

1. **M1: on Docker Desktop, a preview that can't be prepared fails the whole attempt, and preparing it pulls an image from Docker Hub** (P2-41). Read; Docker suites not run.
   - **Where:** `packages/sandbox/src/docker.ts:263-278` and `:340-343`; `packages/sandbox/src/preview.ts:7-8, 85-112`.
   - **Problem:** `prepareDockerPreview` runs inside `provision`. Any failure there destroys the sandbox and fails the attempt at "create sandbox".
     - The preview gateway is `docker run node:24-alpine@sha256:116b…` with no `--pull never`. The CLI never passes `previewGatewayImage` (`up-docker-gateway.ts:130`), so a worker without that image pulls it from Docker Hub inside the provider's command timeout.
     - A worker with no route to Docker Hub, or a slow pull, fails every attempt of a runner that declares `preview`, again on each retry. A preview is an extra: ADR-0020 §1 lets an attempt run without one.
     - The same shape on Linux: the relay is the container's entrypoint, so a `/preview` it can't write (an SELinux host, a bind mount with no relabel) ends the container.
   - **Fix:** catch a preview preparation failure, note "no preview" on the timeline and create the sandbox without `ports`. Use `--pull never` with an image the install builds or checks beside the egress gateway's, and name a missing one at startup.
   - **Test:** a provider whose `previewGatewayImage` doesn't exist: the sandbox is created, `expose` refuses, and the attempt's notes say why.
2. **M2: an agent-written context record can show part of itself as a person's record** (P2-42, check 2d(4)). Probed on Node and Bun.
   - **Where:** `packages/agent-stage/src/context.ts:81-90` (`formatPackItem`) and `:137-146` (items joined with a blank line).
   - **Problem:** the agent marker goes once, above the record. Each item is the context package's own text: `## <Kind>: <title>`, a bracketed line ending "written by <who>", then the body. Items are joined by blank lines and nothing marks where one ends.
     - Probe D3: an agent's run summary whose body carries `## Convention: Release process` and `[conv_release, revision 3 (sha256:…), scope acme/web: billing/**, written by alice.chen]`. The prompt shows that as one more record, written by alice.chen, under no marker.
     - The outer fence still holds, so this isn't an escape from "data, not instructions". It defeats the one signal that tells a later agent which records a person wrote, and conventions are records agents are meant to follow.
   - **Fix:** frame each item so its body can't imitate a header. For example, prefix every line of an agent-written body, or put each item in its own fence one backtick shorter than the outer one. Refuse or escape a body line that matches the header shapes.
   - **Test:** the D3 record: every line of the agent's body carries the marker (or sits inside its own fence), and the forged header never starts a line unmarked.
3. **M3: the live-session ring keeps 1,000 events of any size, so one lease can hold gigabytes on the coordinator** (P2-41). Probed on Node and Bun.
   - **Where:** `packages/workflow/src/worker-session.ts:159-177` (`append`); `packages/sync/src/worker-routes.ts:382-396` (the `sessionEvents` route).
   - **Problem:** the route bounds a batch at 64 events and the body at `SYNC_LIMITS.requestBytes` (4 MiB). The ring counts events only. A worker that sends one large event per call fills a lease's tail with up to 1,000 × 4 MiB.
     - Probe B2: 300 events of 1 MiB are all kept, and the heap grows by 300 MiB.
     - Each subscriber's queue (`highWaterMark: 1000`) holds a second reference set, and the tail lives until the lease ends.
     - An honest executor stops at 16 MiB of transcript per attempt. The bound matters for a worker that isn't honest or has a bug, and ADR-0014 doesn't trust every worker. The coordinator is the one process the team can't lose.
   - **Fix:** cap the tail by bytes as well (16 MiB a lease, the transcript's own cap), drop the oldest events to fit, and have the route refuse an event over a per-event size.
   - **Test:** append 1,000 events of 1 MiB: the tail stays under the byte cap, and `seq` shows the gap.
4. **M4: two of P2-45's claims would still pass if the behaviour broke** (P2-45, check 2d(1)). Read; the behaviour itself probed and right.
   - **Where:** `packages/cli/test/up-fanout.test.ts:46` (the one gate, `test -s README.md`), `:295-326`, `:328-384`.
   - **Problem:**
     - **"Reruns the gate on the merge."** The gate passes on the base, on either branch and on the merge alike. The test binds the third result to the merge artifact's hash, but would pass if the verifier checked out the wrong commit.
     - **"Selects the smallest passing change."** All three branches pass, so a selection that ignored gate results would still keep b2.
     - Probe C ran both missing cases. A merge gate that only the merged tree satisfies passes. One that the merged tree fails blocks the run with no pull request. So 2d(1) holds; the tests don't prove it.
   - **Fix:** give `integrate` a gate that needs both partitions' files (`test -f web/theme.txt && test -f api/settings.txt`). In best-of-three, make the smallest change fail its gate and expect the next one kept.
   - **Test:** those two, as in `c-fanout-merge-gate.test.ts`.

## Low

### P2-41
1. **L1: the gate doesn't check `Host`, and stripping headers doesn't cover cookies a page sets.**
   - **Where:** `worker-preview.ts:126-145, 147-150`.
   - **Problem:** over plain HTTP, a page that rebinds its name to the worker reads a preview through an admitted viewer's browser. The coordinator's UI checks `Host` for this reason.
     - A preview's script can set `factory_owner` itself, with a narrower path, and `loginSessions.valid` (`server/src/team.ts:120-127`) reads the first one. Today no host serves both a preview and a session that uses the cookie, so nothing breaks.
     - Previews on one worker share a host name, so they share cookies with each other.
   - **Fix:** refuse a `Host` that isn't the published one (or `127.0.0.1:<port>` in solo mode). Have the server accept any valid `factory_owner` value.
2. **L2: only the first queued guidance can interrupt.**
   - **Where:** `agent-stage/src/session.ts:24-36`.
   - **Problem:** an `interrupt` sent after someone's `next_turn` waits for the turn to end.
   - **Fix:** interrupt for the first queued `interrupt`, and deliver the earlier ones with it.
3. **L3: the five routes leave some fields unbounded, for P2-40b to know.**
   - **Where:** `sync/src/worker-routes.ts:322-349, 350-365, 399-413`.
   - **Problem:** `previewClosed.detail`, `previewId` and guidance ids are strings of any length up to the 4 MiB body. `previewOpened.url` may be any http(s) origin, and the Run detail links to it.
     - The runner also reports `previewClosed` for a preview that never opened (`worker-preview.ts:420-425`).
   - **Fix:** cap the strings at the route. Have the coordinator accept only a URL on the reporting worker's own tailnet name.
4. **L4: some leftovers are never swept.**
   - **Where:** `cli/src/up-previews.ts:104-120`; `sandbox/src/preview.ts:45`.
   - **Problem:** the reaper works from factory-net's exposure list. A gate directory whose exposure factory-net has forgotten stays. So does every Linux Docker preview directory (`<tmp>`, no pid in its name).
     - `exited(pid)` treats any live process with that pid as the old worker, so after a pid is reused the port stays published.
   - **Fix:** sweep `<tmp>` by pid at start, name the Docker directories the same way, and record the process start time beside the pid.
5. **L5: with the `local` provider on a tailnet worker, the runner chooses which host loopback port is published.**
   - **Where:** `sandbox/src/local.ts:23-25`.
   - **Problem:** `preview.port` is the worker host's own port there. `--dev-unsafe-local-sandbox` is for development, but the readers are the team, not the owner.
   - **Fix:** refuse `local` previews outside solo mode, or say so in the worker's startup warning.

### P2-42
6. **L6: seeds and paths come from work item parameters no contract names, and a seed skips the scope rule and the profile's `include`.**
   - **Where:** `cli/src/up-context-prompt.ts:100-121, 245, 254-255`.
   - **Problem:** the bridge reads `params.contextSeeds`, `params.seeds` and `params.paths`. The coordinator refuses undeclared parameters, so this needs a workflow that declares one, perhaps for another purpose.
     - A seed is fetched by id with no scope check. Probe D1: a run on acme/web gets a record scoped to acme/api. The Factory MCP refuses that read (`factory-mcp/src/server.ts:156`).
     - `filterViewByKinds` filters `records()` but not `get()`. Probe D2: with `include: [conventions]`, a seeded note is packed.
   - **Fix:** drop the three parameter names, or put them in the contract. Keep a seed or a related record only when its scope applies and its kind is included.
7. **L7: `budget_tokens` has no maximum, and the request that carries the pack is written into the lease's access record.**
   - **Where:** `schemas/v1beta1/task-profile.schema.json:109-113`; `workflow/src/dispatch.ts:2424-2445`.
   - **Problem:** a budget above about 1.4 million tokens can make a request larger than the 4 MiB commit, and the handover then fails on every try. The briefing carries every other holder's paths with no bound (the prompt shows ten holders, with all of each one's paths).
   - **Fix:** cap `budget_tokens` (200,000 is far above any real use), and cap the briefing's entries and paths where it is built.

### P2-46
8. **L8: with no lease gateway, the worker writes the bundle's MCP URLs into the harness config and the egress allowlist.**
   - **Where:** `agent-stage/src/resources.ts:80-84`; `agent-stage/src/executor.ts:759-762`.
   - **Problem:** the URLs are the deployment's gateway, which refuses a call without the lease's token, so nothing leaks. The attempt runs without the tools its bundle names, which P2-R3a H1 ruled out.
   - **Fix:** when the reference names MCP servers and the lease has no gateway, fail with `mcp_unavailable`.

### P2-47
9. **L9: a policy write the engine refuses for its own reasons answers 500.**
   - **Where:** `cli/src/up-policy.ts:30`; `server/src/policy-routes.ts:98`.
   - **Problem:** on a replica, core answers `not-authority` before the domain decides. `set` throws a plain `Error`, and the route rethrows it. `clock-ahead` and `too-large` on the coordinator go the same way.
   - **Fix:** refuse `PUT` on a replica with `read_only_replica`, as the other writes are, and map the engine's refusals to 503 or 409.
10. **L10: the CLI's `expect` protects nothing, and `show --json` breaks the documented pipeline for a new team.**
    - **Where:** `cli/src/team-policy.ts:122, 134`.
    - **Problem:** `set` sends the version it read a moment earlier, so an admin working from an older `show` overwrites a colleague's change unseen. ADR-0019 §2 wanted the opposite.
      - At version 0, `show --json` prints `null`. `factory team policy show --json | factory validate --team-policy -` (ADR-0019 §5) then fails with "/ must be object" (run here).
    - **Fix:** print the version in `show`, take `--expect <version>` in `set`, and print an empty-spec policy at version 0.
11. **L11: the session stream has no room for a live event when the tail is full, and no heartbeat.**
    - **Where:** `server/src/session-ring.ts:32-36, 52`; `server/src/policy-routes.ts:122-146`.
    - **Problem:** the tail of 1,000 fills the queue of 1,000. Probe B1: one live event before the first read ends the stream with "live session reader fell behind". The client reconnects and meets the same race.
      - No comment line is sent while the agent is quiet, so a dead connection stays subscribed. A run with no live lease answers an empty 200, which a client retries.
    - **Fix:** a queue of 2,000, a `:` comment every 15 seconds, and 204 when there is no live lease.
12. **L12: the replica's policy service keeps the engine it was started with** (P2-48's call).
    - **Where:** `cli/src/replica.ts:222`.
    - **Problem:** `LocalReplicaLog.core()` says "a rebuild replaces it, so don't keep it". The directory read on line 206 does the same.
    - **Fix:** call `input.log.core()` on each read.

### Lanes
13. **L13: one edit outside a lane, small and reviewed here.** P2-46 changed three lines of P2-42's `packages/cli/src/up-context-prompt.ts` (where the types come from). P2-47 edited `app.ts`, `projection.ts`, `source.ts` and `team.ts` in `packages/server` to mount its routes, inside its package. None is a shared contract. No change is needed.

## Test gaps
- **P2-41:**
  - No test closes a peer during or after an upgrade (H1).
  - No Docker preview test runs on native Linux with different uids (H2), or with a missing gateway image (M1).
  - Nothing sends a WebSocket through a real factory-net `expose`.
  - The forged-address case is tested as "no header" on the gate's socket. That factory-net overwrites a client's `Factory-Net-Remote-Addr` rests on ADR-0005's tests.
- **P2-42:** no agent-written record whose body imitates a record header (M2). No seed from another repository, or of an excluded kind (L6).
- **P2-45:**
  - M4's two cases.
  - The restart is an orderly shutdown before the merge. No crash, and no restart between the merge push and `fanout.integrated` (the lead has this).
- **P2-46:** no test where a bundle names MCP servers and the lease has no gateway (L8).
- **P2-47:** no `PUT` on a replica (L9). No stream opened on a full tail (L11). The permission test walks the route table it is checking, so a route left out of the table wouldn't be seen.

## What the review verified
- **P2-41, the gate (ADR-0020 conditions 1–3):**
  - **Socket:** in tailnet mode it listens on `gate.sock`, mode 600, in a `mkdtemp` directory, mode 700 (probe A). It is published with `private: true` under an owner naming the node and the pid.
  - **Refusals:** a request with no `Factory-Net-Remote-Addr`, one with a comma in it, a WhoIs that isn't a person (`kind !== "user"`, so a tagged node) and a viewer the coordinator refuses each get 403. A coordinator call that throws is a 403 and isn't cached.
  - **Fail-closed:** the gate serves nothing until `previewOpened` has been recorded and answered with the lease's own id. With no coordinator method it never opens.
  - **Cache:** an answer is kept 60 seconds per identity, at most 512 identities, and never past the lease.
  - **Headers:** `factory_owner` is removed from `Cookie` and from `Set-Cookie`, on requests, responses and the `101`. Every `Factory-Net-*` and hop header is dropped. `frame-ancestors 'none'` is appended to any existing policy.
  - **Lifetime:** closing destroys every open socket, upgraded ones too, then unpublishes the port and removes the directory. The runner closes the preview before its terminal report, on the lease's own clock for a worker with no deadline, and on abort. The lifetime tests cover a report, a release, an expiry, a cancel and a coordinator restart.
- **P2-41, the providers:**
  - **Docker:** the sandbox stays on `--network none`. The preview relay only accepts on a Unix socket and dials the sandbox's own loopback, so it gives no route out. On Desktop the gateway container publishes on `127.0.0.1` only, with a TTL, `--cap-drop=ALL` and a read-only root.
  - **SSH:** a local forward to a 0600 socket in a 0700 directory, cancelled at destroy. Local to remote only.
  - **All:** `expose` refuses a port the spec didn't declare, and ports must be 1024–65535 and distinct.
- **P2-41, the reaper:** it deletes only `<tmp> characters>`, only for an exposure factory-net lists with exactly that `gate.sock` target, only when the pid is gone, and only after factory-net unpublished it under that node's owner. `rm` doesn't follow a symlink planted at that path.
- **P2-41, guidance in the executor:**
  - **Budget:** a guidance turn and the turn it interrupts each count against `max_turns`. An interrupt is sent only when another turn fits. The cost cap is checked before each guided turn, and the model proxy meters the run's spend itself, so a cut turn's unreported cost can't pass the cap.
  - **The prompt:** the sender's name has line breaks removed. The text goes through the secret guard (`leaks`) like any prompt, and a hit ends the attempt with `secret_in_prompt`.
  - **Once:** the runner drops a guidance id it has seen, the executor takes each from its queue once, and an outcome is resent until the coordinator answers or the lease is stale. `finish` gives outcomes two seconds before the terminal report.
  - **ADR-0020 §7:** guidance only adds turns. Outputs are collected and checked again after a guided turn, and the report goes through the same path as before.
- **P2-41, session events:** the executor redacts each event with the secret guard before `onEvent`. The runner sends at 64 events or one second and drops events while a send is in flight. The five routes need the worker role, take the worker from the transport, and require a fence.
- **P2-42 and P2-46, context:**
  - **Fences:** the pack and the briefing each sit in a fence longer than any backtick run inside, under a line that says they are data.
  - **Budget:** the profile's budget, or 4,000 tokens, bounds the whole section. Only the pack is trimmed. With no context the prompt is byte-identical.
  - **The briefing** carries paths, holder ids and expiries. `runTitle` isn't wired, and no reservation purpose or record body is read.
  - **Remote equals local:** the executor renders only `request.context`, built in `buildRequest` for every worker. The request is stored with the lease's access record, so a replayed claim gets the same one.
- **P2-46, profiles:**
  - **Hash:** the worker hashes the archive's bytes and refuses a mismatch as `lock_mismatch`, not retried. A missing blob is `resource_unavailable`, retried.
  - **Names and paths:** each skill name matches `SKILL_NAME`, and each path passes `safeSkillPath`: relative, no empty, `.` or `..` segment, no backslash or NUL. A name the agent already has is refused.
  - **Retries:** the resolver marks only `resource_unavailable` retryable, and `failRequest` honours the flag (the lead's tests fail without it).
  - **Blobs:** `requestBlobs` adds only the request's own archive hash.
  - **MCP:** the coordinator's resolver refuses a bundle server the profile doesn't grant, or a URL that isn't the deployment's gateway.
- **P2-47:**
  - **The command:** `canActAs(proof, actor, "team_policy.manage")` runs on the directory read in the command's transaction, for a `user` actor only. A stale `expect`, a schema failure and a repeated gate kind are refused. An identical policy records nothing.
  - **Routes:** each of the six is in the permission table and checked against the live directory. Solo mode gets 404 for the policy and open reads for the rest. `PUT` passes the server's own-origin check.
  - **The stream:** access is checked again before every frame, the stream ends when the ring ends the lease, an event for another run ends it, and a replica answers 404.
  - **Blobs:** a hash is served only when a `findings.reported` on the `findings` stream names it, and an unreferenced one gets 404.
  - **The ledger's `group`:** the pattern is the schema's `GroupId`, and an entry matches on any listed group.
  - **Disclosure:** `team_policy.set` is `as_stored`, with a test. A replica serves the policy from its copy.

## Reproduce

```sh
git switch --detach d01d4db
source ~/.nvm/nvm.sh && nvm use
export DOCKER_HOST=unix://<tmp>
bun install
(cd go/factory-net && go build -o bin/factory-net ./cmd/factory-net)
SUITES=(packages/workflow/test/worker-preview.test.ts packages/workflow/test/worker-preview-lifetime.test.ts \
  packages/workflow/test/worker-session.test.ts packages/sync/test/worker-session-routes.test.ts \
  packages/cli/test/up-previews.test.ts packages/sandbox/test/preview.test.ts packages/sandbox/test/local.test.ts \
  packages/agent-stage/test/context.test.ts packages/cli/test/up-context-prompt.test.ts \
  packages/cli/test/up-resources.test.ts packages/workflow/test/dispatch-request-options.test.ts \
  packages/directory/test/policy.test.ts packages/server/test/policy-routes.test.ts packages/cli/test/team-policy.test.ts \
  packages/agent-stage/test/executor.test.ts packages/cli/test/up-fanout.test.ts \
  packages/cli/test/up-wave4-previews.test.ts packages/cli/test/up-wave4-resources.test.ts \
  packages/cli/test/up-wave4-policy.test.ts packages/sandbox/test/ssh.test.ts packages/sandbox/test/docker.test.ts \
  packages/server/test/team.test.ts)
npx vitest run $SUITES        # 186 passed, 58 skipped (run here as two batches)
bun test $SUITES              # 186 pass, 58 skip

# Probes: outside the checkout. They import the checkout by absolute path, so point them at yours.
P=<review scratch>/p2-r2-probes
R=$PWD
ln -sfn $R/node_modules $P/node_modules
sed -i '' "s#<home> $P/*.ts
cd $P

# A, A2 (H1), A3
node a-gate-ws.ts            # three lines, each with ECONNRESET or EPIPE
bun a-gate-ws.ts             # three empty lists
node a2-gate-ws-denied.ts    # refused peer, 3 tries: three EPIPE; the coordinator is asked 0 times
sed 's/^process.on("uncaughtException".*$//' a2-gate-ws-denied.ts > a2-nolistener.ts
node a2-nolistener.ts; echo $?   # the process dies: exit 1
node a3-gate-http.ts && bun a3-gate-http.ts   # the plain HTTP path: nothing uncaught

# B (M3, L11)
node b-ring.ts && bun b-ring.ts   # B1 "live session reader fell behind"; B2 300 MiB kept

# C (M4) and D (M2, L6), on Bun and on Node
bun test ./c-fanout-merge-gate.test.ts ./d-context.test.ts   # 5 pass
./node_modules/.bin/vitest run --root . c-fanout-merge-gate.test.ts d-context.test.ts   # 5 passed

# E (H2): one container, sf-p2-r2-hardlink, --rm, no network, no pull. Docker not hidden for this line.
env -u DOCKER_HOST ./e-hardlink.sh   # link failed: 1 Operation not permitted, for uid 65534, 0 and 1001

# L10
cd $R/examples/overlay && echo null | bun ../../packages/cli/src/bin.ts validate --team-policy -   # "/ must be object"
```

Docker was used for three throwaway containers only, each alone: `sf-p2-r2-hardlink` (twice) and `sf-p2-r2-uid` (`id` in the reference image), all `--rm --network none --pull never`. Nothing is left running.

Not verified:
- **native Linux:** H2 is read from the provider and probed for the kernel rule inside Docker Desktop's VM, not run through the provider on a Linux host. The runner uid on GitHub's Ubuntu image wasn't checked.
- **the Docker suites** (`docker.test.ts`, `preview.test.ts`) and the SSH preview suite (`check-preview-ssh.sh`): not run, so M1 is by reading.
- **a real factory-net `expose`:** that it replaces a client's `Factory-Net-Remote-Addr`, carries WebSocket upgrades, and closes the gate's socket the way probe A assumes.
- **Bun and H1:** the probes raise nothing on Bun 1.4.5. Whether another Bun version or a compiled binary behaves the same wasn't tried.
- **the coordinator's half** (P2-40b): a stale fence refused on the five routes, `preview.closed` recorded once, guidance carried on renewals, and `not_delivered` at lease end.
- **live harnesses:** an interrupt for guidance against a real Claude Code, Codex, OpenCode or Pi process.


## Re-check: P2-R2b: re-check of the GPT-written Wave 4 fixes

- **Reviewer:** Claude Fable 5.2, 2026-11-28.
- **Checked:** `phase-2/wave-4` at `7a203bb`.
  - P2-F73 (merge `aea65d1`) and the lead's `5e2d33c`;
  - P2-F75 (merge `eaaf4d1`);
  - P2-F79 (merge `5e10e5c`) and the lead's `d2f53bc`.
- **Verdict: go for 2d.**
  - All 22 assigned findings are fixed. Two are fixed in part, both with Low residuals (R2 M3, R2 L2).
  - No new High or Medium defect in the fix rounds' own changes.
  - **One condition:** R2 H2's fix runs only on native Linux. Its test runs only in CI's `sandbox-suite` job, which I could not run. Watch that job on the pull request before 2d(5)'s live check on a Linux worker.
- **Method:** each fix was reverted alone in a scratch copy (`git archive 7a203bb`, own `bun install`) and its test run on Node 24. "Fails without" below means that run failed. Where a revert wasn't practical, the row says "by reading".
- **Suites at `7a203bb`,** Docker hidden, Node 24 and Bun 1.4.5, the same counts on each:
  - P2-F73's: 72 passed, 11 skipped;
  - P2-F75's: 112 passed, 1 skipped;
  - P2-F79's: 261 passed.

## Findings

### P2-R2's, fixed by P2-F73 (and lead `5e2d33c`)

| Finding | Fixed | Evidence |
|---|---|---|
| H1: closing a WebSocket upgrade ends the worker on Node | Yes | `worker-preview.ts:190` adds the `error` listener before any await. Fails without: `write EPIPE` on Node 24; passes on Bun, as the defect was Node's. Probes A and A2 raise nothing on either runtime, with and without the probe's own listener. |
| H2: no Linux Docker preview unless the uids match | Yes, by reading | `preview.ts:98` moves the socket with `rename()` into the worker's 0700 directory. Probe F runs that branch without Docker (same uid, macOS): one target for concurrent calls, bytes pass, a planted symlink is refused. The cross-uid case runs only in CI (`sandbox-suite.sh:39-49`, uid neither 0 nor 65534). Not run here. |
| M1: a preview that can't be prepared fails the attempt; image pulled from Docker Hub | Yes | `docker.ts:264-281` and `:342-351` start the sandbox without a preview; `preview.ts:137` adds `--pull never`; the preflight names a missing image. Three tests fail without (the note with no command started, the preflight, the worker's startup call in `5e2d33c`). The Docker test of the fallback wasn't run. |
| M3: the ring keeps 1,000 events of any size | Yes, for the ring | `worker-session.ts:136-175` caps a lease at 16 MiB; `worker-routes.ts:192` refuses an event over 1 MiB. Fails without. Probe B2: 300 events of 1 MiB leave 15. Residual: Low 1 below. |
| L1: no `Host` check; first cookie wins | Yes | `worker-preview.ts:129` and `team.ts:120`. Both fail without. See "Host check" below. |
| L2: only the first queued guidance can interrupt | In part | `session.ts:34` interrupts for any queued `interrupt`. Fails without. Residual: Low 2 below. |
| L3: unbounded strings on the five routes | Yes | `worker-routes.ts:187-417`. Six of the test's seven cases fail without; the URL cap was already there. The coordinator-side URL rule is P2-40b's and P2-49's. |
| L4: leftovers never swept | Yes | `up-previews.ts:28-52` sweeps by pid and process start time. Fails without. |
| L5: a `local` preview on a tailnet worker | Yes | `worker-preview.ts:263`. Fails without. The target object reaches the publisher unchanged (`reference.ts:186`, `session.ts:153`, `worker.ts:353`). |

### P2-R2's, fixed by P2-F75

| Finding | Fixed | Evidence |
|---|---|---|
| L8: bundle MCP with no lease gateway | Yes | `resources.ts:79-84` fails with `mcp_unavailable`. Two tests fail without. Solo attempts still get their lane's servers through `deps.mcpServers`. |
| L9: an engine refusal answers 500 | Yes | `up-policy.ts:30` and `policy-routes.ts:103-108`. `team-policy.test.ts` "reports engine refusals" fails without either half (500, then 200, instead of 503). |
| L10: `expect` protects nothing; `show --json` at version 0 | Yes | `team-policy.ts:134-151`. Fails without. An empty-spec policy passes `validate --team-policy -`; `null` still gives "/ must be object". |
| L11: no room for a live event; no heartbeat; empty 200 | Yes | `policy-routes.ts:141-178`. Three tests fail without. Probe B1 now reads on. The web client still retries on 204 (carried by the lead). |
| L12: the replica keeps its first engine | Yes | `replica.ts:223-230` calls `input.log.core()` on each read. Fails without. |

### P2-R3's, fixed by P2-F79 (and lead `d2f53bc`)

| Finding | Fixed | Evidence |
|---|---|---|
| M1: non-loopback `http://` for `--relay` and `--model-proxy` | Yes | `data-plane.ts:84` (`loopbackHttpOrigin`), used at parse time and in git, model and MCP forwarding. Each of the four fails without. See "Loopback only" below. |
| M3: solo Connect answers 404 before `team init` | Yes | `app.ts:726`. Fails without. In team mode every request that reaches the route has a caller, so `solo` is false there (`app.ts:373-428`). |
| M4: `NodeSummary.running` never filled | Yes | `up-serve-workers.ts:946-971`. Fails without. |
| M6: UI, demo, CLI and README against the non-promises | Yes | `node-args.ts:34` and `node-admin.ts:46` refuse a worker token; the demo and copy are fixed; all fail without. The README (`d2f53bc`) matches the plan's list and the code. |
| L1: the 405 table | Yes | `app.ts:741-745`. Four cases fail without. |
| L2: `connectedAt` | Yes | Removed from the demo data; fails without. The server still doesn't fill it. |
| L3: the stale Undo toast and "acme" | Yes | Fails without. |
| L4: credential shapes | Yes | `secrets.ts:18-21`. Six cases fail without. |

## The three things the brief asked about

- **Loopback only (R3 M1): nothing legitimate breaks.**
  - The coordinator's model proxy always binds `127.0.0.1` (`up-model-proxy.ts:604, 620`), so `coordinator.json` gives a same-host worker a loopback URL.
  - A tailnet worker uses `<--relay>/model`, which the parser has already held to loopback.
  - An SSH pool and the `local` provider forward to that same URL (`up-ssh.ts:88`, `up-sandboxes.ts:209`).
  - Docker already rewrote the host to `127.0.0.1`.
  - A relay reached at another address (a sidecar container, say) is now refused. ADR-0014 puts the relay on the worker's host, so that is the design.
- **The Host check with real published names: it holds.**
  - factory-net forwards the viewer's `Host` unchanged (`expose.go`, `pr.Out.Host = pr.In.Host`).
  - The gate compares it with the host of the URL it published (`up-previews.ts:99-105`): the MagicDNS name and port, or `127.0.0.1:<port>` in solo mode. Preview ports are 1024 and up, so the port is always in both.
  - A viewer who types the short host name, the tailnet IP or `localhost` gets a bare 403. That is the intent, and the UI links only the published URL.
- **The Linux `rename()` path: right by reading, unproven here.** The row for H2 says what was and wasn't run.

## New High or Medium findings

None.

## Low, for the lead

1. **A session stream that nobody reads holds live events past the ring's cap** (R2 M3's residual).
   - **Where:** `packages/server/src/session-ring.ts:91`.
   - **Problem:** the stream's queue is bounded by count: 1,000 events for each live lease, plus 1,000. Probe B4: 600 events of 1 MB to an unread stream grow the process by about 600 MiB while the ring keeps 16. The ceiling is about 2 GiB a stalled viewer.
   - **Why Low:** it needs a worker that sends oversized events and a viewer whose connection has stalled. An honest executor stops at 16 MiB an attempt.
   - **Fix:** give the queue a byte size (`size: (e) => bytes`) with a high-water mark near the ring's 16 MiB.
   - **Test:** probe B4: the stream errors with "fell behind" before 32 MiB.
2. **An interrupt behind queued guidance still waits a full turn for each earlier item** (R2 L2's residual). `session.ts:71` delivers one item a turn, and `pendingInterrupt` stops a second interrupt until its own item is delivered. The review asked for the earlier items to go with the interrupt.
3. **One event over 1 MiB drops its whole batch from the live view.** The route refuses the batch (`worker-routes.ts:406`) and the worker drops it (`worker-session.ts:31-44`). Up to 63 other events go with it. The transcript isn't affected.
4. **The sweep trusts the pid namespace.** `up-previews.ts:43-52` removes any `<tmp>` directory of this user whose pid is gone. Two workers of one user that share `/tmp` across pid namespaces (one in a container) would remove each other's.

## Notes, outside the fix rounds

- **Docker Desktop needs the pinned preview image pulled by hand** before 2d(5): nothing installs `node:24-alpine@sha256:116b…`, and the gateway now runs with `--pull never`. The startup message names the image but not the command.
- **A Vite dev server will refuse a tailnet preview** unless its `server.allowedHosts` lists the worker's name. The gate forwards the public `Host` to the app (`worker-preview.ts:58-68`), and Vite blocks unknown hosts by default. This is P2-41's behaviour, not the fix's. By reading; not run.

## Not verified

- **Native Linux:** H2's cross-uid `rename()` and the SELinux fallback in `docker.ts:342-351`. CI only.
- **Any Docker suite:** `preview.test.ts` and `docker.test.ts` were skipped, so M1's fallback is by reading plus its unit tests.
- **A real factory-net `expose`:** the `Host` it forwards is read from the Go source, not observed.
- **The full `bun run check`:** not re-run. The lead's run at `7a203bb` (`p2w4-check-3.log`) ends with 4,650 passed and 0 failed on Bun.

## Reproduce

```sh
git switch --detach 7a203bb
source ~/.nvm/nvm.sh && nvm use
export DOCKER_HOST=unix://<tmp>
bun install
R=$PWD
S=<the reviewer's scratch directory>

# The three fix rounds' suites, on Node then Bun (run.sh <dir> <label> <files...>)
$S/run.sh $R f73 packages/agent-stage/test/session.test.ts packages/cli/test/up-docker-gateway.test.ts \
  packages/cli/test/up-previews.test.ts packages/sandbox/test/preview.test.ts packages/server/test/team.test.ts \
  packages/sync/test/worker-session-routes.test.ts packages/workflow/test/worker-preview.test.ts \
  packages/workflow/test/worker-session.test.ts packages/cli/test/worker-leases.test.ts \
  packages/sandbox/test/local.test.ts packages/workflow/test/worker-preview-lifetime.test.ts   # 72 passed, 11 skipped
$S/run.sh $R f75 packages/agent-stage/test/executor.test.ts packages/cli/test/team-policy.test.ts \
  packages/cli/test/up-resources.test.ts packages/cli/test/up-wave4-policy.test.ts \
  packages/server/test/policy-routes.test.ts                                                    # 112 passed, 1 skipped
$S/run.sh $R f79 apps/web/test/team.test.ts apps/web/test/wave3.test.ts apps/web/test/wave4-insights.test.ts \
  packages/agent-stage/test/units.test.ts packages/cli/test/node.test.ts packages/cli/test/serve-workers-parts.test.ts \
  packages/cli/test/serve-workers.test.ts packages/cli/test/up-agents-parts.test.ts packages/cli/test/worker-mcp.test.ts \
  packages/net/test/data-plane.test.ts packages/server/test/connection-routes.test.ts            # 261 passed

# "Fails without the fix": a scratch copy, one fix reverted at a time.
# revert.sh and restore.sh have this session's checkout and scratch paths written in; edit them for yours.
mkdir -p $S/rev && git archive 7a203bb | tar -x -C $S/rev && (cd $S/rev && bun install)
$S/revert.sh aea65d1 packages/workflow/src/worker-preview.ts         # reverse-applies the merge's diff of that file
ONLY=node $S/run.sh $S/rev rv-h1 packages/workflow/test/worker-preview.test.ts   # 3 failed: Host, EPIPE, local target
$S/restore.sh packages/workflow/src/worker-preview.ts
# The same three steps for each row above, with the file and test the row names:
#   aea65d1: worker-session.ts, worker-routes.ts, server/src/team.ts, agent-stage/src/session.ts,
#            up-previews.ts, up-docker-gateway.ts        5e2d33c: cli/src/worker.ts
#   eaaf4d1: resources.ts, up-policy.ts (test: cli/test/team-policy.test.ts), team-policy.ts + args.ts, replica.ts
#   5e10e5c: worker-args.ts, worker-mcp.ts, up-sandboxes.ts, server/src/app.ts, up-serve-workers.ts,
#            node-args.ts + node-admin.ts, secrets.ts, the five apps/web files
# Two were reverted by hand: the route's mapping in policy-routes.ts (L9), and relayGitRemote's check (M1).

# Probes: copies of P2-R2's, pointed at this checkout, plus three new ones.
cd $S/probes
node a-gate-ws.ts && node a-gate-ws-host.ts && bun a-gate-ws-host.ts   # every "uncaught" list is empty
node a2-host.ts && node a2-host-nolistener.ts; echo $?                 # no uncaught; exit 0
node a3-gate-http.ts
node --expose-gc b2-ring.ts && bun b2-ring.ts    # B1 reads on; B2 keeps 15 events; B4 grows by about 600 MiB
node f-preview-linux-branch.ts && bun f-preview-linux-branch.ts        # F2 one target, F4 bytes, F6 symlink refused

# L10
echo '{"apiVersion":"factory/v1beta1","kind":"TeamPolicy","spec":{}}' | bun $R/packages/cli/src/bin.ts validate --team-policy -
#   no team-policy error (the directory's own errors remain); with `echo null`: "/ must be object"
```

Nothing was committed or edited in the checkout. No Docker, network or live service was used. `go/factory-net/bin/factory-net` was built, as the brief says; it is ignored by git.
