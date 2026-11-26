# Phase 2: team on peer machines, release 0.2

**Status:** designed (P2-00, 2026-11-25). The plan, ADRs 0013–0017 and the Wave 1 contracts are on `phase-2/p2-00`. Wave 1 starts when the lead has briefed it. Phase 1's first live agent run still waits for the owner, and Phase 2's live checks come after it.

The goal, scope and exit criteria are in [architecture-plan §9, Phase 2](../architecture-plan.md#phase-2-team-on-peer-machines-release-02-8-weeks). The design behind them is in §5.2, §5.3, §5.6–§5.9, §2.5, §3.3 and §5.12. This file is the task board.

The lead (Opus 5.5) owns this board:

- writes the shared contracts and briefs every task;
- reviews and merges each branch through a pull request;
- runs the checks across processes and machines.

## Kickoff decisions

- **v1beta1 stays unfrozen.** The schema `$id` domain is still the owner's open question. Phase 2 may add to v1beta1 schemas and records each addition in `schemas/v1beta1/CHANGELOG.md`; no existing field changes.
- **Replicas pull the coordinator's log** (ADR-0013). Only the coordinator writes the team's log, and a replica ingests it through core's `ingest`, extended for relayed events. Blobs move on first view.
- **Workers report through a fenced RPC, not their own event streams** (ADR-0014). This reads §5.9 differently: a worker never writes events. It calls `WorkerService`, and the coordinator records what it reports after checking it. Offline reports wait in the worker's local outbox. A report under a lost lease is refused, and recorded as `lease.conflict_detected` if the attempt ran again.
- **Credentials stay at the coordinator** (ADR-0014). The forge token, the model key and MCP grants never reach a worker host. A worker gets a git session and a model token per lease, which the coordinator revokes when the lease ends or expires. It relays its sandboxes' git and model traffic to the coordinator.
- **Gate passes stay on the coordinator** in Phase 2.
- **Solo mode doesn't change** until `factory team init` (ADR-0015). With no directory, everything behaves as in Phase 1.
- **The directory moves into Wave 1.** 2a's "WhoIs → user" needs a directory to map to, so users and roles start in Wave 1, beside sync. The people-facing features (approvals by role across channels, notifications) stay in 2b.
- **"Per-team budgets" means budgets on directory groups:** a run counts against the groups owning its repository. factory.yaml's repository budgets stay, and per-workflow budgets are added (`budgets.workflows`). A team-wide total in team policy is an open question for the owner.
- **ARR defaults to the git catalog plus the content-addressed mirror** (ADR-0003). A self-hosted ARR stays an optional backend. Hosted ARR is Phase 3.
- **The composition root is the lead's.** `packages/cli/src/up-agents.ts` wires everything, and several tasks per wave need it. A task puts its wiring in its own `packages/cli/src/up-<task>.ts` and exports one `wire…` function; the lead calls it at integration. Only P2-20 (2a assembly) edits `up-agents.ts` itself.
- **New event types come with their Timeline sentence.** `apps/web/src/data/contract-map.ts` fails the typecheck until every catalog type has one. So the one task per wave that adds events also adds their sentences and their examples; otherwise the lead adds them in the wave's contracts. In Wave 1 that task is P2-03 (the directory's events).
- **Live checks need the owner,** as in Phase 1. Tasks use fakes and recorded fixtures only (AGENTS.md rule 6). Fixtures made from vendor documentation are marked synthetic in their header until a live check replaces them.

## Milestones and when you can test

| Checkpoint | What you can test | Still a stub |
| --- | --- | --- |
| **Now (P2-00)** | Nothing new runs. The contracts typecheck, and their tests pass on Node and Bun | Everything |
| **Wave 1 done** | Libraries with their suites: sync across processes on one machine (a Unix socket), workers through `WorkerService` in tests, the directory and roles, the push intake adapters, the relay, the broker's durable vault, the gateway config generator, egress allowlists, budgets per workflow and group, the findings report (`factory findings`), the OpenCode and Pi mappers on fixtures | No new `factory` command except `findings`; nothing across machines |
| **2a done (end of Wave 2): the multi-machine core** | The commands are `factory up --serve-workers` on an always-on coordinator, `factory worker --coordinator mini` on a laptop, and `factory replica --standby` on a third machine. Over the tailnet: **(1)** label an issue; the attempt runs in the laptop's Docker; **(2)** kill the worker mid-attempt: the run shows `stalled`, then finishes on another worker with one PR; **(3)** restart the coordinator mid-run: it recovers; **(4)** take the laptop offline: it browses its replica, and the banner shows how stale it is; **(5)** stop the coordinator and `factory coordinator promote` the standby: runs continue, and there is no second PR or comment; **(6)** the coordinator's web UI over the tailnet knows who you are (WhoIs → directory user) and hides what your role can't do. The same works on one machine over a Unix socket, with no tailnet | Slack, Linear, Sentry, PagerDuty; MCP |
| **2b done (end of Wave 3): people and intake** | **(1)** Users with roles; `role:approver` and CODEOWNERS approvals; separation of duties holds when the requester approves from Slack instead of the web. **(2)** A Slack approval card for a low-tier run, re-checked on the server; mobile web push for an approval. **(3)** Work starts from a Slack command, a Linear issue assigned to the factory's app, a Sentry alert and a PagerDuty incident, through the relay or Socket Mode. **(4)** Outbound webhooks for every state change | Hosted relay (until the owner hosts it); Teams cards |
| **2c done (end of Wave 3): credentials and MCP** | **(1)** A run whose profile grants a Sentry MCP tool sees only its allowed tools (`tools/list` filtered). **(2)** The injection suite finds no credential in the sandbox or on the worker host. **(3)** A run missing a connection blocks as `needs_connection` with a Connect link; the CIMD/PKCE flow connects it and the run continues. **(4)** Egress is denied except the allowlist. **(5)** Your own Claude Code session, through the Factory MCP, claims a work item and submits into the same gates | Enterprise-managed authorization (Phase 5) |
| **2d done (end of Wave 4): several agents and context** | **(1)** A `fanout` of three attempts with `best_by` selection; a partitioned fanout with `integrate` and the gates re-run on the merge. **(2)** `spawn`. **(3)** ARR-style task profiles from the git catalog, fail-closed on a lock mismatch. **(4)** Context records, a context pack in the agent's prompt, an intent briefing, path reservations. **(5)** A preview URL per run, and joining a running session. **(6)** Team policy floors that a repo can't loosen; group budgets. **(7)** The weekly findings report. **(8)** OpenCode and Pi on recorded runs | OpenCode and Pi live (the owner's keys) |
| **Phase 2 exit = release 0.2** | The exit criteria below | Phase 3 items |

### Why this order

The milestones are the brief's, with these moves:

- **Users, roles and identity start in Wave 1.** 2a's WhoIs identity needs a directory to map to; replicas need roles to know what to serve.
- **Independent leaf work starts in Wave 1**, though its milestone is later: the broker's vault, the gateway config, egress allowlists, budgets, the findings report, the OpenCode and Pi mappers. None of it touches the engine, and each needs only existing contracts or this task's.
- **The engine lane decides the rest.** Preflight and `needs_connection` (2c) and `fanout` (2d) both edit `packages/workflow/src/scheduler.ts`, after the worker split (2a) has rewritten it. So 2c's engine work comes in Wave 2 and 2d's in Waves 3–4.
- **Team policy floors and `spawn` come last** (Wave 4). They edit `compile.ts` and `decide.ts`, which `fanout` rewrites in Wave 3.
- **The relay** is under "Network" in the architecture plan and under 2b in the brief. It is built in Wave 1, with no dependencies, and wired with the other push intake in Wave 3.

## Phase 2 exit criteria

From the architecture plan:

- **Design partners:** 3–5 teams of 3–15 engineers running on peers for 4 weeks.
- **No credentials in sandboxes:** none ever present in a sandbox, verified by injection tests. ADR-0014 extends this to the worker host.
- **Recovery:** a coordinator restart and a laptop going offline mid-run both recover without lost or duplicated effects.

And from this plan's checkpoints, each needing the owner's go-ahead:

- 2a's six checks over a real tailnet, with two or three machines.
- One live run each of the Slack card, the Linear app, a Sentry webhook and a PagerDuty webhook.
- One live MCP connection through the CIMD/PKCE flow.
- The ADR-0001-style live checks for OpenCode and Pi.

## What Phase 1 delivered that Phase 2 builds on

Reuse these; don't rebuild them.

- **The durable engine** (`packages/core/src/engine.ts`):
  - commands, events and projections in one transaction;
  - the outbox with idempotency keys and a visibility timeout;
  - timers;
  - per-node event ids and the HLC (`clock.ts`);
  - `ingest(event, sender)`, with the sender, skew, sequence and clock checks ADR-0013 builds on;
  - `handleWorker(command, fence)`, with the `workerCommand` allowlist.
- **Leases** (`packages/core/src/leases.ts`):
  - claim, renew, release;
  - fences of stream, holder, per-stream epoch and store `generation`;
  - `promote()`, which raises the generation.
- **The scheduler as a worker** (`packages/workflow/src/scheduler.ts`):
  - a worker id, the lease TTL (60 s) and heartbeat;
  - an expired lease is reclaimed, the run shows `stalled`, and the attempt re-runs from its stored resume bundle;
  - per-pool caps and `--max-agents`.
- **The catalog events Phase 2 needs:** `lease.*`, `lease.conflict_detected`, `coordinator.epoch_bumped`, `fanout.*`, `blackboard.note_appended`; also `spawn` and `fanout` in `stage.schema.json`, quorum groups and the `slack` and `mobile_push` channels in `approval-policy.schema.json`, `McpGrant` and `ArrBundle` in `task-profile.schema.json`, and `worker_tags` in `pool.schema.json`.
- **Approvals** (`packages/approvals`):
  - quorum by maximum matching, the four exclusions, the timeout ladder and escalation;
  - static, CODEOWNERS, requester, team and CEL resolvers;
  - the GitHub review bridge, recorded as `github_review` through `Coordinator.act(…, via)`.
- **Effectors that find an earlier call's result** (`packages/effectors`). This is the basis of exactly-once effects across restarts and promotion.
- **The proxies:**
  - the git proxy (`go/factory-net/internal/gitproxy`, `packages/net/src/git-proxy.ts`): sessions per attempt, exact refs only;
  - the model proxy with `sfrun_` run tokens (`packages/model-proxy`);
  - Docker egress through one socket per proxy (ADR-0011) and SSH egress (ADR-0012).
- **The tsnet sidecar** (`go/factory-net/internal/node`, `packages/net`): WhoIs with capability maps, expose, proxy. Headscale tested (ADR-0005).
- **The broker** (`packages/broker`): run tokens, token exchange, the vault, OAuth with PKCE and `iss` checks, signed admin commands, `requiredConnections`. Its agentgateway config and 50 end-to-end tests are in `spikes/gateway` (ADR-0006).
- **Intake** (`packages/intake`): issues, the pull-request poller and cron, with admission and deterministic delivery ids.
- **The rest:**
  - the ledger and Insights (`packages/ledger`), which the findings report mines;
  - budgets per run and the estimator (`packages/budgets`);
  - telemetry from the log;
  - harness drivers and the conformance testkit (`packages/harness`);
  - the agent stage (`packages/agent-stage`);
  - the server's API v0 with SSE resume (`packages/server`);
  - the web app, the Mac app, and the red-team suite (`packages/redteam`).

## Shared contracts (owned by the lead)

Task agents code against these and don't edit them. Ask in your report if you need a change.

**From Phase 1, unchanged except as listed below:** `packages/contracts/src/envelope.ts`, `packages/gates/src/contract.ts`, `packages/verify/src/contract.ts`, and the v1beta1 schemas.

**Added in P2-00:**

- **[`packages/sync/src/contract.ts`](../../packages/sync/src/contract.ts)** (new package `@agentrail/sync`): the peer sync protocol and its transport (ADR-0013):
  - the routes, headers and limits;
  - `PeerIdentity`, `NodeRole` and `NodeGrant` (the tailnet capability `agentrail.dev/cap/factory`), and `PeerAuthenticator`;
  - `SyncHello`/`SyncWelcome`, `LogCursor`, `VersionVector`, `LogPage`, `BackfillRequest`;
  - `SourceLog` (the coordinator), `ReplicaLog` (the replica, over core), `Replicator`;
  - `BlobAuthority`, `ReplicaBlobs`, `LeaseBlobs`;
  - `PeerTransport`, `PeerListener`, and `SyncRoutes`, the route groups the server mounts.
- **[`packages/workflow/src/contract.ts`](../../packages/workflow/src/contract.ts), additions at the end:**
  - the worker protocol (ADR-0014): `WorkerService`, `WorkerHello`, `WorkerWelcome`, `WorkClaim`, `LeaseGrant`, `AttemptAccess`, `AttemptAssignment`, `AttemptReport`, `WorkerRefusal`;
  - people (ADR-0015): `DirectoryView`;
  - spend windows: `SpendRecord`, `BudgetScope`, `BudgetAdmissionInput`, `BudgetAdmission`, and the optional `BudgetPolicy.admit`;
  - `ApprovalOpenInput.resolverInputs.roles`, optional.
- **[`packages/contracts/src/api.ts`](../../packages/contracts/src/api.ts), additions:**
  - `MeResponse` is now `Principal & MeView` (mode, roles, permitted actions, how the caller was identified); every new field is optional, so a bare `Principal` still satisfies it;
  - `HealthResponse.node` (`NodeView`: solo, coordinator or replica);
  - `AccessAction`, `AuthChannel`, `AccessRefusal` and `AccessError` (401/403);
  - `TEAM_API_ROUTES` (`users`, `nodes`), with `DirectoryResponse`, `DirectoryCommand`, `DirectoryRefusal`, `NodeSummary` and `NodesResponse`. These routes are kept apart from `API_ROUTES` until the server and the web app both serve them, because the web app's tests hold it to every route in `API_ROUTES`.
- **[`packages/intake/src/contract.ts`](../../packages/intake/src/contract.ts)** (ADR-0016): `InboundDelivery`, `SourceSecret`, `VerifyResult`, `IntakeObservation`, `IntakeAdapter` and `ParseResult`.
- **Schemas:**
  - [`schemas/v1beta1/user.schema.json`](../../schemas/v1beta1/user.schema.json) (`User`, a new `validate` kind, plus `Role`, `Identity`, `Group`, `GroupBudgets` and `Directory`);
  - `Budgets.workflows` in `factory.schema.json`;
  - the example `examples/directory/directory.json` and the invalid fixture `factory-workflow-budget-empty`.
  - The directory's *event types* are P2-03's (ADR-0015 lists them).

## The engine lane: work that must be serialised

Several items edit the same few files. They go one at a time, one per wave, in this order:

| Wave | Task | Edits |
| --- | --- | --- |
| 1 | P2-02 the worker split | `scheduler.ts` (split into a dispatcher and a worker runner), new `worker*.ts` and `dispatch*.ts` |
| 2 | P2-24 preflight and `needs_connection` | `scheduler.ts` (preflight at attempt start), `decide.ts`/`state.ts` (the `needs_connection` block and its resume) |
| 3 | P2-37 `fanout`, `integrate`, selection | `compile.ts` (accept `fanout`), `decide.ts`, `state.ts`, `scheduler.ts` (a sandbox and branch per branch, `factory/<run>/b<n>`) |
| 4 | P2-40 `spawn`, team policy floors, budget admission at start, path-reservation conflicts, profile selection | `compile.ts` and `overlay.ts` (floors), `decide.ts`, `coordinator.ts` |

Other shared spots:

- **`packages/cli/src/up-agents.ts`:** see the kickoff decision. Each task writes its own `up-<task>.ts`; only P2-20 edits the root.
- **`schemas/v1beta1/events.schema.json`, the generated types and the Timeline sentences** (`apps/web/src/data/contract-map.ts`): at most one task per wave (Wave 1: P2-03, for the directory), otherwise the lead in the wave's contracts (Wave 2-0: node and context-record events).
- **`packages/sync/src/index.ts`** is P2-01's. P2-02 imports its own worker modules by relative path; the lead adds their exports at integration.
- **`go/factory-net/go.mod` and `go.sum`:** P2-06 and P2-10 may both add modules. Each says so in its report, and the lead merges them; don't hand-merge.
- **`packages/agent-stage`:** P2-12 in Wave 1 (harness resolution only), P2-30 and P2-36 in Wave 3 on disjoint files (MCP config; skills), P2-42 in Wave 4 (the prompt).

## Roster

Models are chosen per task, as in Phase 1:

- Opus 5.5 or Fable 5.2 for engine and distributed-systems work;
- GPT-6.2 Astra for security-sensitive work;
- GPT-6.2 Sol for infrastructure and wiring;
- Sonnet 5.5 for UI and contained features;
- Gemini 4 Neon or Haiku 5.5 for contained, well-tested pieces.

Every task runs in its own worktree, branches from the wave's base commit, and is merged by the lead through a pull request with signed-off commits.

### Wave 0 (this task)

| ID | Task | Deliverable |
| --- | --- | --- |
| P2-00 | Phase 2 plan, ADRs and the Wave 1 contracts | This file; ADRs 0013–0017; `packages/sync` with its contract; the additions to `workflow/src/contract.ts`, `api.ts` and the schemas; `packages/intake/src/contract.ts` |

### Wave 1: foundations (parallel; branch from the P2-00 merge)

No two lanes overlap. "Not `contract.ts`" means the package's lead-owned contract file.

| ID | Task | Lane | Model | Deliverable | Test strategy |
| --- | --- | --- | --- | --- | --- |
| P2-01 | Peer sync and the core changes | `packages/sync` (not `contract.ts`, not `src/worker*`), `packages/core`, `packages/store`, `packages/net/src/client.ts` (additive) | Fable 5.2 | ADR-0013's core changes 1–7; `SourceLog`, `ReplicaLog`, `Replicator`, `ReplicaBlobs`, `LeaseBlobs`; the hello, log, backfill and blob routes; the Unix and tailnet transports and authenticators; `NetClient.fetch` gains a timeout and an abort signal | Two engines in one test process, then across a real Unix socket. A property test of replication under appends, restarts, page sizes, cursor loss and a coordinator change. WhoIs from factory-net's golden files; no tailnet |
| P2-02 | Coordinator and worker processes | `packages/workflow` (not `contract.ts`), `packages/sync/src/worker*`, `packages/sync/test/worker*` | Opus 5.5 | `WorkerService` on the coordinator; the worker runner with its local outbox and both-clock deadline; the one-process path through the same interface; `lease.conflict_detected`; the promotion hold; the run domain's `settles` (core's new hook, from P2-01); the worker routes and a `WorkerService` client over `PeerTransport` | Every existing workflow test unchanged. Workers over a JSON loopback transport with fake clocks; the scripted executor and fake harness; a fake git proxy recording pushes |
| P2-03 | Directory: users, roles and identity | `packages/directory` (new), `packages/approvals`, `schemas/v1beta1/events.schema.json` (the directory's events) and the generated types, `examples/events/directory.yaml`, the file count in `packages/cli/test/examples.test.ts`, the directory's sentences in `apps/web/src/data/contract-map.ts` | GPT-6.2 Astra | The directory domain and its rules; `DirectoryView` for team and solo; the ADR-0015 permission table as data; `role:` references and canonical comparisons in approvals; code owners without the approver role dropped with a note | Property tests for separation of duties across bound identities; the permission table checked against the ADR; Phase 1's approvals tests unchanged |
| P2-04 | Intake adapters for push sources | `packages/intake` (not `contract.ts`) | GPT-6.2 Sol | Sentry, PagerDuty, Linear and Slack adapters (`verify`, `parse`); the shared matcher from observation to `WorkItemRequest`, with requesters resolved through `DirectoryView` | Synthetic deliveries from each vendor's docs, marked synthetic. Signature, tamper, rotation and freshness cases; deterministic delivery ids |
| P2-05 | Hosted webhook relay | `packages/relay` (new) | GPT-6.2 Astra | ADR-0017: the relay server (Hono), storage (memory, SQLite), the coordinator client (register, pull, ack, open), HPKE seal and open, `factory relay serve` as a library entry | RFC 9180 test vectors on Node and Bun; a fake provider posting to an in-process relay; replay, tamper, retention and rate-limit cases |
| P2-06 | factory-net: system Tailscale, hosted enrollment, the coordinator relay | `go/factory-net/cmd/factory-net`, `go/factory-net/internal/{api,node}`, new `go/factory-net/internal/{system,relay}`, `packages/net` (not `src/client.ts`) | GPT-6.2 Sol | Detect a running `tailscaled` and serve it as a second backend behind the same socket API (ADR-0005's layer 2); enrollment with an OAuth client secret (tags required) for Tailscale's hosted control plane; `factory-net relay` (ADR-0014): streaming `/model/` and `/git/` forwarding from loopback and the Docker bridge to a tailnet target | Go tests with `testcontrol` and a fake LocalAPI socket; streaming measured as chunk timing; TS tests on golden files. No live Tailscale |
| P2-07 | Broker: durable vault, run registry, keys, lease-scoped tokens | `packages/broker` | GPT-6.2 Astra | A run registry on an injected store; an encrypted vault (AES-256-GCM, key from the OS keychain or a 0600 file); signing-key rotation with overlap and JWKS; separate keys for run tokens and admin commands (ADR-0006 question 3); run tokens scoped to a lease and revoked with it | The existing broker suite unchanged; a broker restart mid-run; rotation windows; a leaked admin key can't mint run tokens; a revoked lease stops exchange |
| P2-08 | Budgets per workflow and group | `packages/budgets` | Haiku 5.5 | `BudgetPolicy.admit` (contract); spend from ledger entries and usage events | UTC day and month boundaries, the scope order, several groups, `expectedUsd`; a property test that more spend never admits what less refused |
| P2-09 | MCP gateway config, lint and supervisor | `packages/mcp-gateway` (new) | GPT-6.2 Sol | A config generated from profile `McpGrant`s and broker endpoints; a lint enforcing every ADR-0006 condition-2 rule; a supervisor for the pinned container behind an injected Docker runner | Golden configs; one mutation test per lint rule; a fake Docker. An optional Docker suite (`MCP_GATEWAY_SUITE=1`, containers `sf-p2-09-*`) reuses the spike's checks |
| P2-10 | Default-deny egress with allowlists | `go/factory-net/internal/gateway`, `go/factory-net/cmd/egress-image`, `packages/sandbox/src/{gateway,docker}.ts` and their tests | GPT-6.2 Astra | Domain (exact and `*.suffix`) and CIDR allowlists for CONNECT passthrough, with private and link-local addresses refused after DNS resolution; the MCP gateway as a destination with the run token added outside the sandbox; the Docker provider accepts allowlists | Go unit tests, including DNS rebinding to a private address and IPv6 literals; the Docker suite in CI's sandbox job; the token never visible inside the container (environment, files, `/proc`) |
| P2-11 | Findings report (self-improvement, step 1) | `packages/ledger/src/findings*.ts` and tests, `packages/cli/src/findings*.ts` and the `findings` case in the CLI's argument parsing | Sonnet 5.5 | `mineFindings(entries, window, thresholds)` over the §5.12 signals the ledger holds; Markdown and JSON output; `factory findings [--since 7d] [--json]` | Golden reports from `examples/ledger/ledger.jsonl` and generated ledgers; thresholds; deterministic order; no model |
| P2-12 | OpenCode and Pi harnesses | `packages/harness`, `packages/agent-stage/src/harnesses.ts` | Gemini 4 Neon | Mappers, capability entries, an isolation recipe (a throwaway home and config), invocation, resume where supported, usage | The conformance testkit on synthetic fixtures from each tool's documented JSON output; unknown events kept raw, never a crash |

#### Brief notes for Wave 1

**P2-01, peer sync and the core changes.**

- **Read first:**
  - ADR-0013, and ADR-0014's promotion section for the core items;
  - `packages/sync/src/contract.ts`;
  - `packages/core/src/{engine,leases,domain,clock,projections}.ts` and `packages/store/src/{types,index,migrate}.ts`;
  - `packages/net/src/client.ts` and ADR-0005;
  - `packages/server/src/core-source.ts`, for how the server reads history today.
- **Implements** every interface in the sync contract except the worker routes, and the seven core changes in ADR-0013:
  - relayed ingest;
  - a persisted followed coordinator;
  - `clock-skew`;
  - `heads()`;
  - `page` and `appended`;
  - `rebuildQueues` with `Domain.settles`, and `leases.promote(floor)`;
  - `composeDomains`.
- **Acceptance tests:**
  1. The property test in ADR-0013 condition 4: the replica's `history()` and projections equal the coordinator's.
  2. Skew of six minutes: hello answers `clock_skew` and nothing is ingested.
  3. A tampered event: `fork`, and the replica stops.
  4. A coordinator whose peers hold more of its own events refuses to write.
  5. Blobs:
     - a bad hash is refused;
     - an unreferenced blob is a 404;
     - a restricted blob is refused to a plain replica;
     - `pin` fetches everything.
  6. An event relayed by a non-coordinator is refused.
  7. `rebuildQueues` on a copied store reproduces the original's pending effect and timer keys.
  8. `composeDomains` keeps two domains' projections apart.
  9. The tailnet authenticator, on WhoIs golden files:
     - a tagged node with a worker grant is a worker;
     - a tagged node without a grant is refused;
     - a person's node whose owner is a viewer is a replica;
     - a declared id that isn't the host name is refused.
  10. Both runtimes, and `heads()` in the store's Postgres suite.

**P2-02, coordinator and worker processes.**

- **Read first:**
  - ADR-0014;
  - the `WorkerService` section of `packages/workflow/src/contract.ts`;
  - `scheduler.ts` and `engine.ts` in `packages/workflow/src`;
  - `packages/core/src/leases.ts`;
  - `packages/agent-stage/src/executor.ts`, for what an attempt needs: `GitProxy`, `BlobStore`, secret bindings;
  - `packages/cli/src/up-agents.ts`, read-only;
  - `SyncRoutes` and `LeaseBlobs` in the sync contract.
- **Implements** `WorkerService` on the coordinator, the worker runner, the one-process path through the same interface, the worker routes (`/sync/v1/worker/<method>`), and a `WorkerService` client over `PeerTransport`. Also `settles` for the run domain, so core's `rebuildQueues` (P2-01) knows which events close an effect or a timer: `effect.succeeded` and `effect.failed` close `<idempotencyKey>@<causationId>`; `timer.fired` and `timer.canceled` close their `timerId`; a revert watch's result closes its observe job. Code it against the hook's signature in ADR-0013; the lead joins the two at integration.
- **Acceptance tests:**
  1. Two workers over a loopback transport that serializes to JSON: one gets the attempt, the other `null`.
  2. Abort a worker without a release: after the TTL (fake clock) the other worker re-runs the attempt, and there is exactly one `agent_outcome`.
  3. A stale report after a reclaim is refused, and `lease.conflict_detected` names both leases.
  4. An identical retried report lands once; a different one is refused.
  5. Refused reports:
     - one naming a blob not uploaded under the lease (`blob_missing`);
     - one whose `git/change` head isn't the session's last accepted push (`invalid_report`).
  6. Failing renewals abort the executor at the worker's deadline, including after a wall-clock jump that simulates a laptop's sleep.
  7. After a generation bump, old fences are refused and in-flight attempts wait one TTL.
  8. Hello refusals:
     - an identity without the pool's grant;
     - a worker that has seen a higher epoch (`stale_epoch`).

**P2-03, directory: users, roles and identity.**

- **Read first:**
  - ADR-0015;
  - `schemas/v1beta1/user.schema.json` and `examples/directory/directory.json`;
  - the Phase 2 section of `api.ts`;
  - `DirectoryView` and `resolverInputs.roles` in the workflow contract;
  - `packages/approvals/src/{resolve,principal,policies,quorum}.ts`;
  - how an event type is defined in `events.schema.json`, and the Timeline in `apps/web/src/data/contract-map.ts`.
- **Implements:**
  - the directory's events (ADR-0015's table), with examples and Timeline sentences;
  - the directory domain and its refusals;
  - `directoryView(snapshot)` and `soloDirectory(owner)`;
  - the permission table, exported as data for the server and the web app;
  - approvals built with a `DirectoryView`.
- **Acceptance tests:**
  1. ADR-0015 condition 2's property test.
  2. A test generated from ADR-0015's table.
  3. Every `DirectoryRefusal`.
  4. Solo mode behaves as Phase 1: the approvals suite is unchanged.
  5. `role:approver` expands with implications and skips deactivated users.
  6. An unbound identity recorded earlier is canonical once bound.

**P2-04, intake adapters for push sources.**

- **Read first:**
  - ADR-0016 and `packages/intake/src/contract.ts`;
  - `packages/intake/src/{sources,work,issues}.ts`;
  - `Admission` in `common.schema.json`;
  - `DirectoryView`.
- **Implements** the four adapters and the shared matcher.
- **Acceptance tests:**
  1. Per adapter:
     - a valid signature passes, and a flipped byte, a missing header or a stale timestamp fails;
     - a rotated second secret passes;
     - comparisons use `timingSafeEqual`.
  2. Golden observations, and the same delivery id for a redelivery.
  3. Matcher configuration: an unknown filter key is a configuration error.
  4. Requesters:
     - a bound Linear user resolves to `user:<id>`, an unbound one to `user:linear/…`;
     - alerts resolve to `system:<provider>`.
  5. Admission for person sources.
  6. `recordIntake` for every observation, and `submitWorkItem` idempotent.

**P2-05, hosted webhook relay.**

- **Read first:** ADR-0017, ADR-0016, `InboundDelivery`, and `packages/store`'s injected SQLite driver pattern (ADR-0007).
- **Implements** ADR-0017 as `packages/relay`.
- **Acceptance tests:**
  1. RFC 9180 A.1 vectors on both runtimes.
  2. Opening fails on tampered ciphertext, a wrong `aad` or a wrong key.
  3. A pull signature outside the window is refused.
  4. Ack deletes; retention counts `dropped`; the 1 MiB cap holds.
  5. End to end: a fake provider's delivery comes out of the client byte for byte, headers included.

**P2-06, factory-net: system Tailscale, hosted enrollment, the coordinator relay.**

- **Read first:**
  - ADR-0005 (layers, findings, the hosted-control-plane table) and ADR-0014's relay section;
  - `go/factory-net/internal/{api,node}`;
  - `packages/net/src/{types,socket-api}.ts`.
- **Implements:**
  - detection of a running `tailscaled` and the second backend;
  - enrollment with an OAuth client secret, read from the environment or stdin, never from arguments;
  - `factory-net relay` and its TS control types.
- **Acceptance tests:**
  1. Go tests with `testcontrol`.
  2. A fake LocalAPI socket for detection.
  3. The relay passes a streamed response chunk by chunk, not buffered.
  4. The relay refuses paths other than `/model/` and `/git/`.
  5. The relay binds only loopback and the Docker bridge.

**P2-07, broker: durable vault, run registry, keys, lease-scoped tokens.**

- **Read first:**
  - ADR-0006 (conditions 3–5; questions 3 and 5);
  - `packages/broker/src/*`;
  - how `spikes/gateway` uses the broker;
  - ADR-0014 on lease-scoped access.
- **Implements** the four items in its row.
- **Acceptance tests:**
  1. A restart keeps runs and grants.
  2. A token minted before a rotation verifies until the overlap ends.
  3. The admin key can't mint run tokens.
  4. A revoked lease stops exchange at once.
  5. The vault file is unreadable without the key.

**P2-08, budgets per workflow and group.**

- **Read first:**
  - `BudgetPolicy.admit` and the spend types in the workflow contract;
  - `Budgets.workflows` in `factory.schema.json` and `GroupBudgets` in `user.schema.json`;
  - `packages/budgets/src/policy.ts`.
- **Implements** `admit` and the spend helpers.
- **Acceptance tests:** its row.

**P2-09, MCP gateway config, lint and supervisor.**

- **Read first:**
  - ADR-0006: conditions 1–2, and the defaults that had to change;
  - `spikes/gateway` (its config and `run.sh`);
  - `McpGrant` in `task-profile.schema.json`;
  - the broker's run-token claims.
- **Implements** the generator, the lint and the supervisor.
- **Acceptance tests:**
  1. The generator reproduces the spike's config from its grants.
  2. Each lint rule fails when its control is removed.
  3. The supervisor restarts a crashed container and refuses an image without a digest.

**P2-10, default-deny egress with allowlists.**

- **Read first:**
  - ADR-0011, ADR-0012, and ADR-0005's egress design note;
  - `go/factory-net/internal/gateway` and `cmd/egress-image`;
  - `packages/sandbox/src/{gateway,docker}.ts`;
  - the runner schema's egress fields.
- **Implements** its row.
- **Acceptance tests:**
  1. An allowed host passes and others are refused.
  2. A name that resolves to a private address is refused.
  3. CONNECT to an IP literal is allowed only inside a listed CIDR.
  4. The run token is never visible inside the container.

**P2-11, findings report.**

- **Read first:**
  - §5.12 (the "Mine" step and the signal table);
  - `packages/ledger/src/{insights,reduce,entries}.ts` and `ledger-entry.schema.json`;
  - `examples/ledger/ledger.jsonl`.
- **Implements** `mineFindings`, the renderers and the command.
- **Acceptance tests:**
  1. Golden Markdown and JSON.
  2. Each finding lists the runs behind it.
  3. The threshold (the same fingerprint five times in seven days) trips exactly at its boundary.
  4. An empty ledger gives a one-line report.

**P2-12, OpenCode and Pi harnesses.**

- **Read first:**
  - ADR-0001 and ADR-0002;
  - `packages/harness/src/{mappers/*,capabilities,protocols,exec-driver,isolation}.ts` and the testkit;
  - `packages/agent-stage/src/harnesses.ts`.
- **Implements** its row.
- **Acceptance tests:**
  1. The conformance testkit passes for both harnesses on synthetic fixtures.
  2. The agent stage resolves `opencode` and `pi`.
  3. The live checks are listed for the owner.

### Wave 2-0 (lead)

- **Merge and wire.** Merge Wave 1 and run both suites. Compose the run and directory domains in one engine (`composeDomains`). Wire the replicator and the `WorkerService` routes behind flags.
- **Contracts for Wave 2:**
  - `node.joined` and `node.retired` events, for device-key nodes;
  - a `ConnectionPreflight` interface for P2-24, over the broker's existing `preflight(actor, resources)` and `requiredConnections` (`packages/broker/src/{broker,admin}.ts`);
  - `Notifier` and `NotificationRoute` for P2-25;
  - the context-record event types for P2-28, with their Timeline sentences (P2-22 owns `apps/web` in Wave 2, so the lead adds them).
- **Housekeeping:** move `TEAM_API_ROUTES` into `API_ROUTES` once P2-21 and P2-22 both use them. Point `AGENTS.md` at this board, with Docker names `sf-p2-<task>-*`.

### Wave 2: 2a assembled, 2b and 2c building blocks

| ID | Task | Lane | Model | Deliverable |
| --- | --- | --- | --- | --- |
| P2-20 | 2a assembly | `packages/cli` (`up*`, `worker*`, `replica*`, `coordinator*`, `team*`), `packages/model-proxy` | Opus 5.5 | `factory up --serve-workers`, `factory worker`, `factory replica [--standby]`, `factory coordinator promote` and `orphans`, `factory team init/add/role/bind/group`; model-proxy tokens per lease; the ADR-0014 condition-1 tests across processes on recorded data |
| P2-21 | Server: identity, roles, replica mode | `packages/server` | GPT-6.2 Astra | WhoIs → directory user on the tailnet listener; a Host allowlist for tailnet names; every route checked against the permission table (`AccessError`); `me` with roles; `users` and `nodes`; replica mode (read-only, `ReplicaBlobs`, `HealthResponse.node`) |
| P2-22 | Web app: team, nodes, replica | `apps/web` | Sonnet 5.5 | The Team screen (users, roles, identities, groups), the node list, the replica banner, buttons by role (`MeResponse.can`), solo mode unchanged |
| P2-23 | HTTPS transport with device keys; joining a node | `packages/sync/src/https*`, `packages/cli/src/node*` | GPT-6.2 Astra | §5.9's baseline without a tailnet: Ed25519 device keys, signed requests with a replay window, join tokens, `factory node join` and `retire` |
| P2-24 | Preflight and `needs_connection` (engine lane 2) | `packages/workflow` (not `contract.ts`) | Fable 5.2 | A preflight at attempt start over `ConnectionPreflight`; `blocked: needs_connection` with the connection named; resume when connected; the Inbox item |
| P2-25 | Notifications and outbound webhooks | `packages/notify` (new) | GPT-6.2 Sol | Who to notify for each Inbox item; web push (VAPID, RFC 8291 encryption); outbound webhooks for every state change, signed, retried, with an idempotency key |
| P2-26 | Slack app | `packages/slack` (new) | Sonnet 5.5 (Astra reviews) | A Socket Mode client (ack within 3 s, reconnects); Block Kit approval cards for low tier (high tier links to the web); interactions resolved through `DirectoryView` and sent to `Coordinator.act(…, via: slack)`; slash commands as observations; `/factory link` |
| P2-27 | Linear app (`actor=app`) | `packages/linear` (new), its effector | GPT-6.2 Sol | Agent-session handling, comments and activity back, an effector that finds earlier comments, a polling fallback |
| P2-28 | Team context service v1 | `packages/context` (new) | Fable 5.2 | Records (Decision, Spec, Convention, Runbook, Note, RunSummary), relations, scopes, revision digests, point-in-time reads, bounded search, the pack assembler, path reservations as leases with heartbeats |
| P2-29 | Connections: CIMD and PKCE onboarding | `packages/broker/src/oauth*`, `packages/cli/src/connect*` | GPT-6.2 Astra | The client-metadata document, loopback redirects, device flow, a DCR fallback, `factory connect <server>`; tested against a fake authorization server |

**2a checkpoint (lead, needs the owner):** the six checks in the milestones table, over the owner's tailnet.

### Wave 3: 2b and 2c assembled; `fanout`

| ID | Task | Lane | Model | Deliverable |
| --- | --- | --- | --- | --- |
| P2-30 | MCP in `factory up` | `packages/cli/src/up-mcp*`, `packages/agent-stage/src/{harnesses,sandbox-spec,secrets}.ts` | GPT-6.2 Sol | The broker, the supervised gateway, egress allowlists and preflight wired; run JWTs per lease; the harness's MCP config pointing at the gateway |
| P2-31 | People across channels | `packages/cli/src/up-people*`, `packages/approvals/src/github-review.ts` | GPT-6.2 Astra | Slack cards and the link flow in `factory up`; the review bridge through the directory; notifications wired; a separation-of-duties test across web, GitHub review and Slack |
| P2-32 | Factory MCP | `packages/factory-mcp` (new) | GPT-6.2 Astra | About nine tools (§5.8), session tokens hashed and expiring, a child never wider than its parent, leased claims, `submit` into the gates |
| P2-33 | Web app: connections, notifications, context | `apps/web` | Sonnet 5.5 | The Connect flow, the `needs_connection` Inbox item, notification settings with web push (a service worker), context records |
| P2-34 | Push intake wired | `packages/cli/src/up-intake*`, `packages/server/src/hooks*` | GPT-6.2 Sol | The webhook listener (`/hooks/v1/:source`), the relay client, Socket Mode, source secrets; every source end to end on recorded deliveries |
| P2-35 | Red team, Phase 2 | `packages/redteam` | Fable 5.2 | Injection tests for credentials in the sandbox and on the worker host, through MCP too; a Slack self-approval attempt; relay forgery and replay; a stale worker pushing after reclaim |
| P2-36 | ARR per task | `packages/resources` (new), `packages/agent-stage/src/skills.ts` | Sonnet 5.5 | `ResourceResolver` over the git catalog, the mirror and an optional ARR; the profile catalog and a classifier (a CEL `match`); fail-closed lock checks; text-skill search within policy |
| P2-37 | `fanout`, `integrate`, selection (engine lane 3) | `packages/workflow` (not `contract.ts`), `packages/ledger` (per-branch entries) | Opus 5.5 | Independent, blackboard and partitioned fanout; a sandbox and branch per branch; `integrate` with the gates re-run on the merge; `best_by`, judge and person selection; the `fanout.*` events |

**2b and 2c checkpoints (lead, needs the owner):** the live runs listed under "Needs the owner".

### Wave 4: 2d finished

| ID | Task | Lane | Model | Deliverable |
| --- | --- | --- | --- | --- |
| P2-40 | `spawn`, floors, admission, reservations, profiles (engine lane 4) | `packages/workflow` (not `contract.ts`), `packages/cli/src/checks/*` (floors in `validate`) | Opus 5.5 | The `spawn` stage; team policy floors (a `TeamPolicy` contract written in Wave 4-0) applied at compile and refused by `factory validate`; budget admission at run start; path reservations as `blocked: conflict`; profile selection from P2-36 |
| P2-41 | Previews and joining a session | `packages/sandbox`, `go/factory-net/internal/node` (expose) | GPT-6.2 Sol | A preview URL per run from its sandbox (`expose`) on the tailnet; joining a running session to steer it |
| P2-42 | Context in agent stages | `packages/agent-stage/src/prompt.ts` | Gemini 4 Neon | The context pack in the prompt within the profile's token budget; the intent briefing ("two other runs touch `billing/**`") |
| P2-43 | Web app for 2d | `apps/web` | Sonnet 5.5 | The fanout view, previews and joining, the findings report, group budgets, team policy |
| P2-44 | Findings on a schedule; Insights by group | `packages/cli/src/up-findings*`, `packages/ledger` | Haiku 5.5 | The weekly report as an Inbox item and a blob; Insights grouped by directory group |
| P2-R1 | Review of the Claude-written Phase 2 code | — | GPT-6.2 Astra | As Phase 1's reviews |
| P2-R2 | Review of the GPT- and Gemini-written code | — | Fable 5.2 | As Phase 1's reviews |
| P2-R3 | Review of the whole of Phase 2: every credential's path across machines; contracts against implementations | — | Gemini 4 Neon | As Phase 1's reviews |

### Wave 5: exit

- **Fixes** from the reviews and the red team.
- **The team quickstart:** a Mac mini coordinator, laptops as workers and replicas, a tailnet, Slack.
- **Design partners on peers for four weeks** (the owner).

## Needs the owner

| What | Why | Blocks |
| --- | --- | --- |
| Phase 1's first live agent run (still open) | Phase 2 assumes 1b works live | Every Phase 2 live check |
| A tailnet: Tailscale with an OAuth client allowed to tag `tag:factory-worker` and `tag:factory-coordinator`, or a Headscale server with TLS. A grants policy with `agentrail.dev/cap/factory` | Multi-machine 2a; hosted enrollment is untested (ADR-0005) | P2-06's live check; the 2a checkpoint |
| Two or three machines: an always-on coordinator (Mac mini or small VM) and a laptop, with Docker; a third for the standby | 2a | The 2a checkpoint |
| A decision: Tailscale's HTTPS certificates for the coordinator's UI (the names land in public Certificate Transparency logs) | Web push needs a secure context; iOS push needs the app installed from an HTTPS page | Mobile push live (P2-33) |
| A Slack workspace and app: Socket Mode on, an app-level token, a bot token, the signing secret | Cards, commands, the link flow | P2-26 and P2-31 live |
| A Linear workspace and an OAuth app with `actor=app` | Assignment intake and agent sessions | P2-27 live |
| A Sentry organization and a PagerDuty account (free or developer tiers) with webhook integrations | Real deliveries to replace synthetic fixtures | P2-04 and P2-34 live |
| Hosting, a domain, a budget and an abuse policy for the relay; an HTTPS URL for the CIMD client-metadata document (a CIMD client id is a URL) | ADR-0017; MCP spec 2026-07-28 | Deploying P2-05; P2-29's live flow |
| An MCP server to connect for 2c, with OAuth (for example Sentry's or GitHub's) | The end-to-end MCP check | The 2c checkpoint |
| Model keys and approval for live runs of OpenCode and Pi | ADR-0001- and ADR-0002-style live checks | P2-12 live |
| ADR-0003: hosted ARR or one per tenant, and whether any design partner wants ARR at all | Phase 2 defaults to the git catalog and mirror | P2-36, only if ARR is wanted |
| The license and business model for the relay: Apache-2.0 here, or commercial (§10, decision 1) | Where the relay ships | Publishing the relay |
| The schema `$id` domain | The v1beta1 freeze | The freeze; no Phase 2 task |
| "Per-team budgets": is a team-wide total wanted, beyond group and repository budgets? | ADR-0015's open question | P2-40's scope |
| 3–5 design-partner teams of 3–15 engineers | The Phase 2 exit | Wave 5 |

## Rules for Phase 2 tasks

- **AGENTS.md applies:**
  - stay in your lane;
  - signed-off commits; no push or merge;
  - no secrets;
  - no live agent or model runs, and no calls to Slack, Linear, Sentry, PagerDuty, Tailscale or api.github.com (use fakes);
  - Docker names `sf-p2-<task>-*`; tests bind `127.0.0.1:0`.
- **Synthetic fixtures** say so in their first line and name the documentation they follow.
- **Wiring.** A task that wires into `factory up` puts it in its own `packages/cli/src/up-<task>.ts`, exporting one `wire…` function. Only P2-20 edits `up-agents.ts`.
- **New dependencies:** pin exact versions, check the license, run `bun install`, and commit `bun.lock`. The lead regenerates it on merge. Third-party code only from permissive licenses, recorded in `THIRD_PARTY.md`; describe the row in your report if that file is outside your lane.

## Integration notes (lead)

Empty until Wave 1 merges.
