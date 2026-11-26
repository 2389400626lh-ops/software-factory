# Phase 2: team on peer machines, release 0.2

**Status:** designed (P2-00), then revised (P2-00b, 2026-11-25) to answer the cross-vendor design review [P2-R0](../reviews/p2-r0-design.md). The review's verdict was no; its "Fix status" says how each finding was answered. The plan, ADRs 0013–0018 and the Wave 1 contracts are on `phase-2/p2-00b`. Four leaf tasks (P2-09 to P2-12) started from `phase-2/p2-00` before the revision; the review didn't touch their lanes. The rest of Wave 1 starts when the lead has briefed it (see "Ready to brief"). Phase 1's first live agent run still waits for the owner, and Phase 2's live checks come after it.

The goal, scope and exit criteria are in [architecture-plan §9, Phase 2](../architecture-plan.md#phase-2-team-on-peer-machines-release-02-8-weeks). The design behind them is in §5.2, §5.3, §5.6–§5.9, §2.5, §3.3 and §5.12. This file is the task board.

The lead (Opus 5.5) owns this board:

- writes the shared contracts and briefs every task;
- reviews and merges each branch through a pull request;
- runs the checks across processes and machines.

## Kickoff decisions

- **v1beta1 stays unfrozen.** The schema `$id` domain is still the owner's open question. Phase 2 may add to v1beta1 schemas and records each addition in `schemas/v1beta1/CHANGELOG.md`; no existing field changes.
- **Trusted replicas pull the coordinator's log as commits** (ADR-0013). Only the coordinator writes the team's log. One store transaction is one commit, with its events, receipts and queue changes, chained per writer. A replica ingests each commit whole. Only trusted nodes replicate: the standby, tagged replica nodes, and the machines of maintainers and admins. Everyone else uses the coordinator's HTTP API.
- **Workers report through a fenced RPC, not their own event streams** (ADR-0014). This reads §5.9 differently: a worker never writes events. It calls `WorkerService`, and the coordinator records what it reports after checking it against the request it kept and the proxy's push record. Offline reports wait in the worker's local outbox. A report that already landed gets its first answer; a new one under a lost lease is refused, and recorded as `lease.conflict_detected` if the attempt ran again.
- **Credentials stay at the coordinator** (ADR-0014). The forge token, the model key and MCP grants never reach a worker host. A worker gets a git session and a model token per lease, which the coordinator revokes when the lease ends or expires. It relays its sandboxes' git and model traffic to the coordinator's data plane.
- **Changing coordinator is manual** (ADR-0018). A planned handoff from a reachable coordinator loses nothing. When the coordinator is gone, an operator confirms it is stopped and promotes the standby in recovery mode: work after the standby's last commit may be lost, and no effect runs until the operator resumes. Automatic failover is not in Phase 2.
- **Effects say what they guarantee** (ADR-0018): `idempotent`, `lookup` or `at least once`. An effect that needs an approval must be idempotent at its receiver. A lookup effect waits two minutes before it looks again, and an outcome it can't settle goes to a person.
- **Gate passes stay on the coordinator** in Phase 2.
- **Solo mode doesn't change** until `factory team init` (ADR-0015). With no directory, everything behaves as in Phase 1, `role:` references included.
- **In team mode, loopback is not the owner** (ADR-0015). Owner actions need the owner's socket or a `factory login` session. Requesters from Slack and Linear must be directory users.
- **The directory moves into Wave 1.** 2a's "WhoIs → user" needs a directory to map to, so users and roles start in Wave 1, beside sync. The people-facing features (approvals by role across channels, notifications) stay in 2b.
- **"Per-team budgets" means budgets on directory groups:** a run counts against the groups owning its repository. factory.yaml's repository budgets stay, and per-workflow budgets are added (`budgets.workflows`). Spend is summed from deltas, and each run reserves its estimate at admission. A team-wide total in team policy is an open question for the owner.
- **The relay is trusted with what it carries** (ADR-0017). It reads deliveries in plaintext; the coordinator trusts only provider signatures and signed times. Only Sentry and PagerDuty use it.
- **ARR defaults to the git catalog plus the content-addressed mirror** (ADR-0003). A self-hosted ARR stays an optional backend. Hosted ARR is Phase 3.
- **The composition root is the lead's.** `packages/cli/src/up-agents.ts` wires everything, and several tasks per wave need it. A task puts its wiring in its own `packages/cli/src/up-<task>.ts` and exports one `wire…` function; the lead calls it at integration. Only P2-20 (2a assembly) edits `up-agents.ts` itself.
- **New event types come with their Timeline sentence.** `apps/web/src/data/contract-map.ts` fails the typecheck until every catalog type has one. So the one task per wave that adds events also adds their sentences and their examples; otherwise the lead adds them in the wave's contracts. In Wave 1 that task is P2-03 (the directory's events). Commits, receipts and authority changes are sync records, not catalog events, so P2-01a adds none.
- **Live checks need the owner,** as in Phase 1. Tasks use fakes and recorded fixtures only (AGENTS.md rule 6). Fixtures made from vendor documentation are marked synthetic in their header until a live check replaces them.

## Milestones and when you can test

| Checkpoint | What you can test | Still a stub |
| --- | --- | --- |
| **Now (P2-00b)** | Nothing new runs. The contracts typecheck, and their tests pass on Node and Bun | Everything |
| **Wave 1a done (P2-01a)** | Core's commit journal, receipts before fences, the authority gates, handoff and promotion in one transaction, on one machine in tests | Replication, workers |
| **Wave 1 done** | Libraries with their suites: sync across processes on one machine (a Unix socket), handoff and orphan handling between two engines, workers through `WorkerService` in tests, the directory and roles, the push intake adapters, the relay, the broker's durable vault, the gateway config generator, egress allowlists, budgets per workflow and group, the findings report (`factory findings`), the OpenCode and Pi mappers on fixtures | No new `factory` command except `findings`; nothing across machines |
| **2a done (end of Wave 2): the multi-machine core** | The commands are `factory up --serve-workers` on an always-on coordinator, `factory worker --coordinator mini` on a laptop, and `factory replica --standby` on a third machine. Over the tailnet: **(1)** label an issue; the attempt runs in the laptop's Docker. **(2)** Kill the worker mid-attempt: the run shows `stalled`, then finishes on another worker with one PR. **(3)** Restart the coordinator mid-run: it recovers. **(4)** Take a maintainer's laptop offline: it browses its replica, and the banner shows how stale it is. A viewer's laptop has no replica; it browses the coordinator while online. **(5)** `factory coordinator promote` on the standby while the coordinator runs: a planned handoff. Runs continue, and there is no second PR or comment. **(6)** The coordinator's web UI over the tailnet knows who you are (WhoIs → directory user) and hides what your role can't do; on the coordinator host, the browser needs `factory login`. **(7)** Power off the coordinator, then `factory coordinator promote --recover --confirm old_coordinator_stopped`: the standby serves, no effect runs until `factory coordinator resume`, and the banner says what may have been lost. The same works on one machine over a Unix socket, with no tailnet | Slack, Linear, Sentry, PagerDuty; MCP; automatic failover |
| **2b done (end of Wave 3): people and intake** | **(1)** Users with roles; `role:approver` and CODEOWNERS approvals; separation of duties holds when the requester approves from Slack instead of the web, and when an identity was rebound. **(2)** A Slack approval card for a low-tier run, re-checked on the server; mobile web push for an approval. **(3)** Work starts from a Slack command (Socket Mode), a Linear issue assigned to the factory's app (webhook or polling), a Sentry alert and a PagerDuty incident (webhook or the relay). **(4)** Outbound webhooks for every state change, at least once | Hosted relay (until the owner hosts it); Teams cards |
| **2c done (end of Wave 3): credentials and MCP** | **(1)** A run whose profile grants a Sentry MCP tool sees only its allowed tools (`tools/list` filtered). **(2)** The injection suite finds no credential in the sandbox or on the worker host. **(3)** A run missing a connection blocks as `needs_connection` with a Connect link; the CIMD/PKCE flow connects it and the run continues. **(4)** Egress is denied except the allowlist. **(5)** Your own Claude Code session, through the Factory MCP, claims a work item and submits into the same gates | Enterprise-managed authorization (Phase 5) |
| **2d done (end of Wave 4): several agents and context** | **(1)** A `fanout` of three attempts with `best_by` selection; a partitioned fanout with `integrate` and the gates re-run on the merge. **(2)** `spawn`. **(3)** ARR-style task profiles from the git catalog, fail-closed on a lock mismatch. **(4)** Context records, a context pack in the agent's prompt, an intent briefing, path reservations. **(5)** A preview URL per run, and joining a running session. **(6)** Team policy floors that a repo can't loosen; group budgets, with two runs starting at once never both passing one remaining limit. **(7)** The weekly findings report. **(8)** OpenCode and Pi on recorded runs | OpenCode and Pi live (the owner's keys) |
| **Phase 2 exit = release 0.2** | The exit criteria below | Phase 3 items |

### Why this order

The milestones are the brief's, with these moves:

- **Core recovery comes first** (P2-01a). Replication and workers both depend on commits, receipts read before fences, and the authority gates. So they start from its merge, and P2-01's old scope is split.
- **Users, roles and identity start in Wave 1.** 2a's WhoIs identity needs a directory to map to; the server needs roles to decide who may hold a replica.
- **Independent leaf work starts in Wave 1**, though its milestone is later: the broker's vault, the gateway config, egress allowlists, budgets, the findings report, the OpenCode and Pi mappers. None of it touches the engine, and each needs only existing contracts or this task's.
- **The engine lane decides the rest.** Preflight and `needs_connection` (2c), the decider's directory checks (2b), and `fanout` (2d) all edit `packages/workflow/src`, after the worker split (2a) has rewritten the scheduler. So 2c's engine work and the directory checks come in Wave 2, and 2d's in Waves 3–4.
- **Team policy floors and `spawn` come last** (Wave 4). They edit `compile.ts` and `decide.ts`, which `fanout` rewrites in Wave 3.
- **The relay** is under "Network" in the architecture plan and under 2b in the brief. It is built in Wave 1, with no dependencies, and wired with the other push intake in Wave 3.

## Phase 2 exit criteria

From the architecture plan:

- **Design partners:** 3–5 teams of 3–15 engineers running on peers for 4 weeks.
- **No credentials in sandboxes:** none ever present in a sandbox, verified by injection tests. ADR-0014 extends this to the worker host.
- **Recovery:** a coordinator restart, a laptop going offline mid-run, and a planned handoff to the standby all recover without lost or duplicated effects. ADR-0018 sets what that means per effect:
  - idempotent effects (PRs, merges) never duplicate;
  - lookup effects (comments, Linear and Slack posts) duplicate only if the provider commits more than two minutes late, and an outcome they can't settle goes to a person;
  - notifications are at least once.

And from this plan's checkpoints, each needing the owner's go-ahead:

- 2a's seven checks over a real tailnet, with two or three machines.
- One live run each of the Slack card, the Linear app, a Sentry webhook and a PagerDuty webhook.
- One live MCP connection through the CIMD/PKCE flow.
- The ADR-0001-style live checks for OpenCode and Pi.

### What Phase 2 doesn't promise

These limits come from the P2-R0 review. The UI and the docs say them plainly:

- **No automatic failover.** A dead coordinator needs a person to confirm it is stopped, promote the standby, and resume effects.
- **A recovery promotion can lose work.** Whatever the old coordinator committed after the standby's last commit is gone from the team's history. Approvals decided there must be decided again. If the old store survives, `factory coordinator orphans` lists what it held.
- **Lookup effects are not exactly once.** A comment can still duplicate if GitHub commits the first post more than two minutes after it was sent.
- **Offline browsing is for maintainers and admins.** A full replica holds restricted data, so other roles browse the coordinator while online.
- **The relay reads what it relays.** Self-host it, or use the hosted one under its terms. Its timestamps aren't trusted.
- **Slack and Linear requesters must be directory users.** Unbound people are offered the link.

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
  - per-pool caps and `--max-agents`;
  - `effect.started` recorded before each delivery.
- **The catalog events Phase 2 needs:** `lease.*`, `lease.conflict_detected`, `coordinator.epoch_bumped`, `effect.started|succeeded|failed`, `fanout.*`, `blackboard.note_appended`; also `spawn` and `fanout` in `stage.schema.json`, quorum groups and the `slack` and `mobile_push` channels in `approval-policy.schema.json`, `McpGrant` and `ArrBundle` in `task-profile.schema.json`, and `worker_tags` in `pool.schema.json`.
- **Approvals** (`packages/approvals`):
  - quorum by maximum matching, the four exclusions, the timeout ladder and escalation;
  - static, CODEOWNERS, requester, team and CEL resolvers;
  - the GitHub review bridge, recorded as `github_review` through `Coordinator.act(…, via)`.
- **Effectors that find an earlier call's result** (`packages/effectors`). ADR-0018 classifies each one's guarantee on top of this.
- **The proxies:**
  - the git proxy (`go/factory-net/internal/gitproxy`, `packages/net/src/git-proxy.ts`): sessions per attempt, exact refs only;
  - the model proxy with `sfrun_` run tokens (`packages/model-proxy`);
  - Docker egress through one socket per proxy (ADR-0011) and SSH egress (ADR-0012).
- **The tsnet sidecar** (`go/factory-net/internal/node`, `packages/net`): WhoIs with capability maps, expose (to a TCP or Unix-socket target), proxy. Headscale tested (ADR-0005).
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

**From Phase 1, unchanged except as listed below:** `packages/contracts/src/envelope.ts`, `packages/gates/src/contract.ts`, `packages/verify/src/contract.ts`, and the v1beta1 schemas. The only change above the Phase 2 section of `packages/workflow/src/contract.ts` is the optional `Effector.guarantee`.

**Added in P2-00, revised in P2-00b:**

- **[`packages/sync/src/contract.ts`](../../packages/sync/src/contract.ts)** (new package `@agentrail/sync`): the peer sync protocol, the handoff and the transport (ADR-0013, ADR-0018):
  - `SYNC_ROUTES` (hello, log, handoff, blobs), `WORKER_ROUTES`, `DATA_PLANE`, the headers and `SYNC_LIMITS`;
  - `PeerIdentity` (with the stable key, pools and tags), `NodeRole`, `NodeGrant`, `PeerAuthenticator`;
  - commits: `LogCommit`, `CommitRef`, `CommandReceipt`, `QueueRow`, `QueueChange`, `AuthorityChange`;
  - `SyncHello`/`SyncWelcome`, `HandoffRequest`/`HandoffResult`, `LogPage`, `IngestResult`;
  - `SourceLog` (the coordinator), `ReplicaLog` (the replica, over core), `Replicator`, `ReplicatorOptions`, `StandbyReadiness`;
  - `ReplicaBlobs`, `UploadReceipt`, `LeaseBlobs`;
  - `PeerTransport` (with abort and timeout), `PeerListener`, and `SyncRoutes`, the route groups the server mounts.
- **[`packages/workflow/src/contract.ts`](../../packages/workflow/src/contract.ts), additions at the end:**
  - authority (ADR-0018): `CoordinatorAuthority`, `FenceCheck`, `AuthorityState`, `BlobReferences`;
  - effects: `EffectGuarantee`, `EffectAmbiguityMs`, `OutcomeUnknown`, and the optional `Effector.guarantee`;
  - the worker protocol (ADR-0014): `WorkerService`, `LeaseId`, `WorkerHello`, `WorkerWelcome`, `WorkClaim`, `LeaseGrant`, `AttemptAccess`, `AttemptAssignment`, `LeaseRenewal`, `AttemptReport`, `ReportAccepted`, `ReleaseAccepted`, `WorkerRefusal`;
  - people (ADR-0015): `DirectoryView`, with `aliases` and `samePerson`;
  - spend windows: `SpendDelta`, `BudgetReservation`, `BudgetScope`, `BudgetAdmissionInput`, `BudgetAdmission`, and the optional `BudgetPolicy.admit`;
  - `ApprovalOpenInput.resolverInputs.roles`, optional, team mode only.
- **[`packages/contracts/src/api.ts`](../../packages/contracts/src/api.ts), additions:**
  - `MeResponse` is now `Principal & MeView` (mode, roles, permitted actions, how the caller was identified). Every new field is optional, so a bare `Principal` still satisfies it;
  - `HealthResponse.node` (`NodeView`: solo, coordinator or replica; its authority state; the standby's readiness);
  - `AccessAction`, `AuthChannel` (with `owner_socket` and `owner_session`), `AccessRefusal` and `AccessError` (401/403/503);
  - `TEAM_API_ROUTES` (`users`, `nodes`), with `DirectoryResponse` (`full` or `public`), `DirectoryCommand`, `DirectoryRefusal`, `NodeSummary` and `NodesResponse`. These routes are kept apart from `API_ROUTES` until the server and the web app both serve them, because the web app's tests hold it to every route in `API_ROUTES`.
- **[`packages/intake/src/contract.ts`](../../packages/intake/src/contract.ts)** (ADR-0016): `InboundDelivery`, `SourceSecrets`, `VerifiedDelivery`, `VerifyResult`, `IntakeObservation`, `IntakeAdapter` and `ParseResult`.
- **Core's new engine members** (P2-01a) are typed in ADR-0013 ("What changes in core and the store"). Core can't import `@agentrail/sync`, so it declares the same shapes, and P2-01b's tests check them with `satisfies`.
- **Schemas:**
  - [`schemas/v1beta1/user.schema.json`](../../schemas/v1beta1/user.schema.json): `User`, a new `validate` kind, plus `UserId` (always with `.` or `_`), `Role`, `Identity` (GitHub with its numeric id), `Group`, `GroupBudgets`, `Directory`, `PublicUser` and `PublicDirectory`;
  - `Budgets.workflows` in `factory.schema.json`;
  - the example `examples/directory/directory.json` and the invalid fixture `factory-workflow-budget-empty`.
  - The directory's *event types* are P2-03's (ADR-0015 lists them).

## The engine lane: work that must be serialised

Several items edit the same few files. They go one at a time, one per wave, in this order:

| Wave | Task | Edits |
| --- | --- | --- |
| 1 | P2-02 the worker split (after P2-01a's core changes merge) | `scheduler.ts` (split into a dispatcher and a worker runner), new `worker*.ts` and `dispatch*.ts`, `BlobReferences` for runs |
| 2 | P2-24 preflight, `needs_connection`, and the decider's directory checks | `scheduler.ts` (preflight at attempt start), `decide.ts`/`state.ts` (the `needs_connection` block and its resume; `isSteerer`, `requireOverride` and escalation through `DirectoryView`, read in the command's transaction) |
| 3 | P2-37 `fanout`, `integrate`, selection | `compile.ts` (accept `fanout`), `decide.ts`, `state.ts`, `scheduler.ts` (a sandbox and branch per branch, `factory/<run>/b<n>`) |
| 4 | P2-40 `spawn`, team policy floors, budget admission at start, path-reservation conflicts, profile selection | `compile.ts` and `overlay.ts` (floors), `decide.ts`, `coordinator.ts` |

Other shared spots:

- **`packages/cli/src/up-agents.ts`:** see the kickoff decision. Each task writes its own `up-<task>.ts`; only P2-20 edits the root.
- **`schemas/v1beta1/events.schema.json`, the generated types and the Timeline sentences** (`apps/web/src/data/contract-map.ts`): at most one task per wave (Wave 1: P2-03, for the directory), otherwise the lead in the wave's contracts (Wave 2-0: node and context-record events).
- **`packages/sync/src/index.ts`** is P2-01b's. P2-02 imports its own worker modules by relative path; the lead adds their exports at integration.
- **`go/factory-net/go.mod` and `go.sum`:** P2-06 and P2-10 may both add modules. Each says so in its report, and the lead merges them; don't hand-merge.
- **`packages/agent-stage`:** P2-12 in Wave 1 (harness resolution only), P2-30 and P2-36 in Wave 3 on disjoint files (MCP config; skills), P2-42 in Wave 4 (the prompt).

## Roster

Models are chosen per task, as in Phase 1:

- Opus 5.5 or Fable 5.2 for engine and distributed-systems work;
- GPT-6.2 Astra for security-sensitive work;
- GPT-6.2 Sol for infrastructure and wiring;
- Sonnet 5.5 for UI and contained features;
- Gemini 4 Neon or Haiku 5.5 for contained, well-tested pieces.

Every task runs in its own worktree, branches from its base commit, and is merged by the lead through a pull request with signed-off commits.

### Wave 0 (this task)

| ID | Task | Deliverable |
| --- | --- | --- |
| P2-00 | Phase 2 plan, ADRs and the Wave 1 contracts | This file; ADRs 0013–0017; `packages/sync` with its contract; the additions to `workflow/src/contract.ts`, `api.ts` and the schemas; `packages/intake/src/contract.ts` |
| P2-R0 | Cross-vendor review of P2-00 (GPT-6.2 Astra) | [`docs/reviews/p2-r0-design.md`](../reviews/p2-r0-design.md): no-go, 12 high, 5 medium, 2 low |
| P2-00b | The revision that answers P2-R0 | ADR-0018; ADRs 0013–0017 revised; the contracts revised; this board, with P2-01 split |

### Wave 1: foundations

No two lanes overlap. "Not `contract.ts`" means the package's lead-owned contract file. **Base** says where each task branches from: `p2-00b` is this revision's merge; `P2-01a` is that task's merge. The four tasks marked *started* branched from `phase-2/p2-00` before the revision. Their lanes and briefs are unchanged, and the lead merges them onto the revised base.

| ID | Task | Base | Lane | Model | Deliverable | Test strategy |
| --- | --- | --- | --- | --- | --- | --- |
| P2-01a | Core recovery: commits, receipts, authority | p2-00b | `packages/core`, `packages/store` | Fable 5.2 | ADR-0013's core changes 1–8 and ADR-0018's core part: the commit journal with chains, receipts and queue changes; receipts before fences; the authority record and its gates; `authority`, `handoff`, `promote`, `resume` in one transaction each; commit ingest with dormant queues; the commit size limit; `clock-skew` with `retryAt` and `clock-ahead`; the legacy migration; `composeDomains` | Every existing core and store test unchanged. Crash injection at every step of promote and retire. Two engines in one process: a commit stream from one ingested by the other reproduces its projections, receipts and queue keys. Both runtimes, and the commit journal in the store's Postgres suite |
| P2-01b | Replication and transport | P2-01a | `packages/sync` (not `contract.ts`, not `src/worker*`, not `test/worker*`), `packages/net/src/client.ts` and `packages/net/src/transport.ts` (additive) | Fable 5.2 | `SourceLog`, `ReplicaLog`, `Replicator`, `ReplicaBlobs`; the hello, log, handoff and blob routes; the standby's eager blob fetch and readiness; `orphaned`, `fork` and `ahead` handling; candidate lists; the Unix and tailnet transports and authenticators, with key binding; `NetClient.fetch` gains a timeout and an abort signal that cancels the HTTP request | Two engines over a real Unix socket. A property test of replication under commits, restarts, page sizes, cursor loss and a handoff. Orphaned-tail and same-length-fork cases. WhoIs from factory-net's golden files; no tailnet |
| P2-02 | Coordinator and worker processes, effect guarantees | P2-01a | `packages/workflow` (not `contract.ts`), `packages/effectors`, `packages/sync/src/worker*`, `packages/sync/test/worker*` | Opus 5.5 | `WorkerService` on the coordinator, with claim ids, grant failure paths, the access lifecycle, upload receipts and report checks; the worker runner with its local outbox and both-clock deadline; the one-process path through the same interface; `lease.conflict_detected`, once; the promotion hold; `WORKER_ROUTES` and a `WorkerService` client over `PeerTransport`; `BlobReferences` for runs; effect guarantees, the ambiguity wait and `outcome_unknown` | Every existing workflow and effectors test unchanged. Workers over a JSON loopback transport with fake clocks; the scripted executor and fake harness; a fake git proxy recording pushes; a fake GitHub that commits late |
| P2-03 | Directory: users, roles and identity | p2-00b | `packages/directory` (new), `packages/approvals`, `schemas/v1beta1/events.schema.json` (the directory's events) and the generated types, `examples/events/directory.yaml`, the file count in `packages/cli/test/examples.test.ts`, the directory's sentences in `apps/web/src/data/contract-map.ts` | GPT-6.2 Astra | The directory domain and its rules, with every binding kept; `DirectoryView` for team and solo, with `aliases` and `samePerson`; the ADR-0015 permission table as data; `role:` references and `samePerson` comparisons in approvals; code owners without the approver role dropped with a note | Property tests for separation of duties over binding histories; the permission table checked against the ADR; Phase 1's approvals tests unchanged; a legacy `role:` policy fixture |
| P2-04 | Intake adapters for push sources | p2-00b | `packages/intake` (not `contract.ts`, not `test/contract.test.ts`) | GPT-6.2 Sol | Sentry, PagerDuty, Linear and Slack adapters (`verify`, `parse`); the shared matcher from observation to `WorkItemRequest`, per verified source, with requesters resolved through `DirectoryView` | Synthetic deliveries from each vendor's docs, marked synthetic. Signature, tamper, rotation, signed-time and maximum-age cases; a delivery replayed to another source; unsigned headers that contradict the body; deterministic, source-scoped delivery ids |
| P2-05 | Webhook relay | p2-00b | `packages/relay` (new) | GPT-6.2 Astra | ADR-0017: the relay server (Hono), storage (memory, SQLite), the coordinator client (register, pull, ack) with request signing, the nonce cache, `factory relay serve` as a library entry | A fake provider posting to an in-process relay; signature, timestamp-window, nonce-replay and tampered-`through` cases; retention and rate limits; deliveries out byte for byte |
| P2-06 | factory-net: system Tailscale, hosted enrollment, the relay and the data plane | p2-00b | `go/factory-net/cmd/factory-net`, `go/factory-net/internal/{api,node}`, new `go/factory-net/internal/{system,relay}`, `packages/net` (not `src/client.ts`, not `src/transport.ts`) | GPT-6.2 Sol | Detect a running `tailscaled` and serve it as a second backend behind the same socket API (ADR-0005's layer 2); enrollment with an OAuth client secret (tags required) for Tailscale's hosted control plane; `factory-net relay` on the worker host and the coordinator's data-plane listener, with the exact `DATA_PLANE` mapping | Go tests with `testcontrol` and a fake LocalAPI socket; streaming measured as chunk timing; a golden path table shared with the TS contract test; TS tests on golden files. No live Tailscale |
| P2-07 | Broker: durable vault, run registry, keys, lease-scoped tokens | p2-00b | `packages/broker` | GPT-6.2 Astra | A run registry on an injected store; an encrypted vault (AES-256-GCM, key from the OS keychain or a 0600 file); signing-key rotation with overlap and JWKS; separate keys for run tokens and admin commands (ADR-0006 question 3); run tokens scoped to a lease id, capped, and revoked with it | The existing broker suite unchanged; a broker restart mid-run; rotation windows; a leaked admin key can't mint run tokens; a revoked lease stops exchange |
| P2-08 | Budgets per workflow and group | p2-00b | `packages/budgets` | Haiku 5.5 | `BudgetPolicy.admit` (contract) over spend deltas and reservations; spend deltas from ledger entries and usage events | UTC day and month boundaries; a run that crosses midnight; two admissions where the second sees the first's reservation; release; the scope order; several groups; a property test that more spend never admits what less refused |
| P2-09 *(started)* | MCP gateway config, lint and supervisor | p2-00 | `packages/mcp-gateway` (new) | GPT-6.2 Sol | A config generated from profile `McpGrant`s and broker endpoints; a lint enforcing every ADR-0006 condition-2 rule; a supervisor for the pinned container behind an injected Docker runner | Golden configs; one mutation test per lint rule; a fake Docker. An optional Docker suite (`MCP_GATEWAY_SUITE=1`, containers `sf-p2-09-*`) reuses the spike's checks |
| P2-10 *(started)* | Default-deny egress with allowlists | p2-00 | `go/factory-net/internal/gateway`, `go/factory-net/cmd/egress-image`, `packages/sandbox/src/{gateway,docker}.ts` and their tests | GPT-6.2 Astra | Domain (exact and `*.suffix`) and CIDR allowlists for CONNECT passthrough, with private and link-local addresses refused after DNS resolution; the MCP gateway as a destination with the run token added outside the sandbox; the Docker provider accepts allowlists | Go unit tests, including DNS rebinding to a private address and IPv6 literals; the Docker suite in CI's sandbox job; the token never visible inside the container (environment, files, `/proc`) |
| P2-11 *(started)* | Findings report (self-improvement, step 1) | p2-00 | `packages/ledger/src/findings*.ts` and tests, `packages/cli/src/findings*.ts` and the `findings` case in the CLI's argument parsing | Sonnet 5.5 | `mineFindings(entries, window, thresholds)` over the §5.12 signals the ledger holds; Markdown and JSON output; `factory findings [--since 7d] [--json]` | Golden reports from `examples/ledger/ledger.jsonl` and generated ledgers; thresholds; deterministic order; no model |
| P2-12 *(started)* | OpenCode and Pi harnesses | p2-00 | `packages/harness`, `packages/agent-stage/src/harnesses.ts` | Gemini 4 Neon | Mappers, capability entries, an isolation recipe (a throwaway home and config), invocation, resume where supported, usage | The conformance testkit on synthetic fixtures from each tool's documented JSON output; unknown events kept raw, never a crash |

#### File ownership in Wave 1

The files more than one task touches, or once did, with their one owner. The contract files and their tests (`packages/sync/src/contract.ts`, `packages/sync/test/contract.test.ts`, `packages/workflow/src/contract.ts`, `packages/workflow/test/contract-phase2.test.ts`, `packages/intake/src/contract.ts`, `packages/intake/test/contract.test.ts`, `packages/contracts/src/api.ts`, `packages/contracts/test/directory.test.ts`, `schemas/v1beta1/user.schema.json`) are the lead's; no task edits them.

| File or test | Owner | Not |
| --- | --- | --- |
| `packages/core/**`, `packages/store/**` (sources and tests) | P2-01a | — |
| `packages/sync/src/index.ts`, `package.json`, `README.md`, every `src/` file but `contract.ts` and `worker*` | P2-01b | P2-02 asks in its report |
| `packages/sync/src/worker*`, `packages/sync/test/worker*` | P2-02 | P2-01b |
| `packages/sync/test/*` except `contract.test.ts` and `worker*` | P2-01b | — |
| `packages/net/src/client.ts`, `packages/net/src/transport.ts` and their tests | P2-01b | P2-06 |
| `packages/net/src/*` otherwise, `packages/net/src/index.ts` | P2-06 | P2-01b |
| `packages/effectors/**` | P2-02 | — |
| `packages/workflow/src/decide.ts` identity checks | P2-24 (Wave 2) | P2-02, P2-03 |
| `packages/approvals/**` | P2-03 | — |
| `packages/intake/**` except the contract and its test | P2-04 | — |
| `go/factory-net/internal/gitproxy` | nobody in Wave 1 (no change: the coordinator snapshots pushes) | — |

#### Ready to brief

- **Started** (from `phase-2/p2-00`; unchanged by the review): P2-09, P2-10, P2-11, P2-12.
- **Ready now,** from this revision's merge: P2-01a, P2-03, P2-04, P2-05, P2-06, P2-07, P2-08.
- **After P2-01a merges:** P2-01b and P2-02, in parallel.

#### Brief notes for Wave 1

**P2-01a, core recovery: commits, receipts, authority.**

- **Read first:**
  - ADR-0018, then ADR-0013's "Commits", "Resuming" and "What changes in core and the store";
  - the commit types in `packages/sync/src/contract.ts` and the authority types in `packages/workflow/src/contract.ts`;
  - `packages/core/src/{engine,leases,domain,clock,projections}.ts` and `packages/store/src/{types,index,migrate}.ts`.
- **Implements** ADR-0013's core changes 1–8 and ADR-0018's core part, with the engine members typed in ADR-0013. Core declares the commit shapes itself (it can't import `@agentrail/sync`); keep them field for field.
- **Acceptance tests:**
  1. A crash between any two writes of `promote`, `handoff` and `resume` leaves the old authority or the new one, never a mix (crash injection on the store).
  2. `handle`, `fireTimer`, `dispatch`, `leases.claim` and `renew` refuse (`not-authority`) outside the states ADR-0018's table allows.
  3. An identical command after its lease ended returns its receipt, and a different one under the key is `key-conflict`.
  4. Two engines: every commit of one, ingested by the other, gives equal projections, receipts and pending queue keys. A revert watch that found nothing settles its row on both.
  5. Chains: a commit with one changed byte fails `chain-mismatch`; a `seq` gap fails `sequence-gap`; a commit too large to write is refused before anything is written.
  6. A commit six minutes ahead fails `clock-skew` with `retryAt`; a coordinator whose HLC is six minutes ahead of its wall clock refuses local appends (`clock-ahead`).
  7. The legacy migration of a Phase 1 store gives one commit per event and one queue commit, and reproduces its pending rows.
  8. `composeDomains` keeps two domains' projections apart, and one domain's decider reads the other's global projection in the same transaction.
  9. Both runtimes, and the commit journal in the store's Postgres suite.

**P2-01b, replication and transport.**

- **Read first:**
  - ADR-0013 and ADR-0018;
  - `packages/sync/src/contract.ts`;
  - P2-01a's merged core API;
  - `packages/net/src/{client,transport}.ts` and ADR-0005;
  - `packages/server/src/core-source.ts`, for how the server reads history today.
- **Implements** every interface in the sync contract except `WORKER_ROUTES`, `UploadReceipt` and `LeaseBlobs`, plus `NetClient.fetch`'s timeout and abort signal.
- **Acceptance tests:**
  1. ADR-0013 condition 4's property test: the replica's `history()`, projections, receipts and dormant queues equal the coordinator's.
  2. Skew of six minutes: hello answers `clock_skew` and nothing is ingested.
  3. A tampered commit: `fork`, and the replica stops.
  4. Orphans: a replica holding `A:11` against a coordinator that adopted `A:10` quarantines, rebuilds and then equals the coordinator.
  5. A handoff between two engines over a Unix socket: the standby holds `final`, promotes, and a replica moves to it through the `retire` commit.
  6. Trust: a candidate at the same epoch as the followed coordinator stops the replica (`epoch_conflict`); a node outside the candidate list is never followed; a replica's `ahead` claim is refused and doesn't stop the coordinator.
  7. Standby blobs: every referenced blob is fetched and verified; a bad hash is refused and asked for again; readiness counts what is missing.
  8. Blob GETs: an unreferenced blob is a 404; a worker is refused here.
  9. The tailnet authenticator, on WhoIs golden files:
     - a tagged node with a worker grant is a worker, with the grant's pools and tags;
     - a tagged node without a grant is refused;
     - a person's node whose owner is a maintainer is a replica, and one whose owner is a viewer is refused;
     - a declared id that isn't the host name is refused;
     - a second stable key under a bound node id is refused.
  10. An aborted long-poll cancels its HTTP request through `NetClient.fetch`.
  11. Both runtimes.

**P2-02, coordinator and worker processes, effect guarantees.**

- **Read first:**
  - ADR-0014 and ADR-0018;
  - the Phase 2 section of `packages/workflow/src/contract.ts`;
  - `WORKER_ROUTES`, `UploadReceipt`, `LeaseBlobs` and `SyncRoutes` in the sync contract;
  - `scheduler.ts`, `engine.ts` and `decide.ts` in `packages/workflow/src`;
  - P2-01a's merged core API;
  - `packages/effectors/src/*`;
  - `packages/agent-stage/src/executor.ts`, for what an attempt needs: `GitProxy`, `BlobStore`, secret bindings;
  - `packages/cli/src/up-agents.ts`, read-only.
- **Implements:**
  - `WorkerService` on the coordinator;
  - the worker runner;
  - the one-process path through the same interface;
  - `WORKER_ROUTES` and a `WorkerService` client over `PeerTransport`;
  - `BlobReferences` for the run domain;
  - each effector's `guarantee`, the ambiguity wait and `outcome_unknown`.
- **Acceptance tests:**
  1. Two workers over a loopback transport that serializes to JSON: one gets the attempt, the other `null`. A claim retried with its `claimId` gets the same assignment.
  2. Abort a worker without a release: after the TTL (fake clock) the other worker re-runs the attempt, and there is exactly one `agent_outcome`. The first lease's session and token were revoked within one heartbeat of its expiry.
  3. A stale report after a reclaim is refused, and `lease.conflict_detected` names both leases, once.
  4. A report whose reply is lost, retried after the lease ended, gets `duplicate: true`; a different one is refused.
  5. Refused reports:
     - one naming a blob without an upload receipt under this lease (`blob_missing`);
     - one whose `git/change` differs from the coordinator's own tuple in any field: head, base ref, base SHA, ref or repo (`invalid_report`).
  6. A grant whose token mint fails revokes the session and releases the lease.
  7. The worker's deadline: a delayed first claim, failing renewals, a simulated sleep, a wall clock set back, and renewal replies out of order.
  8. After a generation bump, old fences are refused, and in-flight attempts wait one TTL before reclaim.
  9. Hello refusals: an identity without the pool's grant. Pool tags come from the grant, never from hello.
  10. Effects:
      - a fake GitHub that commits a comment 30 s late gets one comment when the redelivery waits `EffectAmbiguityMs`, and the test names the duplicate a later commit can still cause;
      - a merge redelivered after a promotion merges once;
      - an effector declared `lookup` with `requiresApproval` is refused at startup.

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
  - the directory domain and its refusals, with every binding kept in the projection. The domain's streams are `directory`, and its projection is global (not `perStream`), so `composeDomains` (P2-01a) lets the run decider read it in the same transaction;
  - `directoryView(snapshot)` and `soloDirectory(owner)`;
  - the permission table, exported as data for the server and the web app;
  - approvals built with a `DirectoryView`, comparing with `samePerson`.
- **Acceptance tests:**
  1. ADR-0015 condition 2's property test.
  2. A test generated from ADR-0015's table.
  3. Every `DirectoryRefusal`.
  4. Solo mode behaves as Phase 1: the approvals suite is unchanged, and a Phase 1 policy that names `role:approver` takes the same fallback as before.
  5. `role:approver` expands with implications in team mode and skips deactivated users.
  6. An identity recorded unbound, then bound, then moved to another user, excludes both users.
  7. A GitHub identity with a different numeric id under a bound login resolves to the identity principal, with no roles.

**P2-04, intake adapters for push sources.**

- **Read first:**
  - ADR-0016, `packages/intake/src/contract.ts` and its test;
  - `packages/intake/src/{sources,work,issues}.ts`;
  - `Admission` in `common.schema.json`;
  - `DirectoryView`.
- **Implements** the four adapters and the shared matcher.
- **Acceptance tests:**
  1. Per adapter:
     - a valid signature passes, and a flipped byte, a missing header, a signed time outside the window, or an event over its maximum age fails;
     - a rotated second secret passes;
     - comparisons use `timingSafeEqual`.
  2. A delivery verified for one source never matches another source's workflow, and its bytes posted to another source's route fail verification.
  3. An unsigned header that contradicts the signed body is `inconsistent` (Sentry's resource).
  4. Golden observations, and the same delivery id for a redelivery to the same source.
  5. Matcher configuration: an unknown filter key is a configuration error; a `connection` delivery for a webhook source is refused.
  6. Requesters:
     - a bound Linear user resolves to `user:<id>`, and an unbound one is rejected (`requester_not_admitted`);
     - alerts resolve to `system:<provider>`.
  7. A redelivery after a crash between `recordIntake` and `submitWorkItem` submits the work item once.

**P2-05, webhook relay.**

- **Read first:** ADR-0017, ADR-0016, `InboundDelivery`, and `packages/store`'s injected SQLite driver pattern (ADR-0007).
- **Implements** ADR-0017 as `packages/relay`. No HPKE.
- **Acceptance tests:**
  1. A pull or ack with a bad signature, a timestamp outside the window, or a reused nonce is refused.
  2. An ack whose `through` was changed after signing is refused.
  3. Ack deletes; retention counts `dropped`; the 1 MiB cap holds.
  4. End to end: a fake provider's delivery comes out of the client byte for byte, headers included, addressed to its endpoint's source.
  5. The client acks only through the last delivery its handler reported as committed, never past a gap.

**P2-06, factory-net: system Tailscale, hosted enrollment, the relay and the data plane.**

- **Read first:**
  - ADR-0005 (layers, findings, the hosted-control-plane table) and ADR-0014's relay section;
  - `DATA_PLANE` and its test in `packages/sync`;
  - `go/factory-net/internal/{api,node,gitproxy}` (gitproxy read-only);
  - `packages/net/src/{types,socket-api}.ts`.
- **Implements:**
  - detection of a running `tailscaled` and the second backend;
  - enrollment with an OAuth client secret, read from the environment or stdin, never from arguments;
  - `factory-net relay` on the worker host;
  - the coordinator's data-plane listener on its own tailnet port, answering only worker nodes;
  - their TS control types.
- **Acceptance tests:**
  1. Go tests with `testcontrol`.
  2. A fake LocalAPI socket for detection.
  3. The relay passes a streamed response chunk by chunk, not buffered.
  4. The relay and the data plane serve exactly the `DATA_PLANE` paths (a golden table, shared with the TS test); `/git/sessions…` and every other path is a 404 at both.
  5. The relay binds only loopback and the Docker bridge; the data plane refuses a node without a worker grant.

**P2-07, broker: durable vault, run registry, keys, lease-scoped tokens.**

- **Read first:**
  - ADR-0006 (conditions 3–5; questions 3 and 5);
  - `packages/broker/src/*`;
  - how `spikes/gateway` uses the broker;
  - ADR-0014 and ADR-0018 on lease-scoped access (`LeaseId`).
- **Implements** the four items in its row.
- **Acceptance tests:**
  1. A restart keeps runs and grants.
  2. A token minted before a rotation verifies until the overlap ends.
  3. The admin key can't mint run tokens.
  4. A revoked lease stops exchange at once, and a token past its cap is refused.
  5. The vault file is unreadable without the key.

**P2-08, budgets per workflow and group.**

- **Read first:**
  - `BudgetPolicy.admit`, `SpendDelta` and `BudgetReservation` in the workflow contract, and its test;
  - `Budgets.workflows` in `factory.schema.json` and `GroupBudgets` in `user.schema.json`;
  - `packages/budgets/src/policy.ts`.
- **Implements** `admit` and the spend helpers: deltas from usage events and ledger entries, each counted once by id.
- **Acceptance tests:** its row.

**P2-09 to P2-12** started from `phase-2/p2-00`. Their briefs are as they were sent; the review didn't touch them.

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

- **Merge and wire.** Merge Wave 1 onto the revised base, and run both suites. Compose the run and directory domains in one engine (`composeDomains`). Wire the replicator and the `WORKER_ROUTES` behind flags.
- **Contracts for Wave 2:**
  - `node.joined` and `node.retired` events, for device-key nodes;
  - a `ConnectionPreflight` interface for P2-24, over the broker's existing `preflight(actor, resources)` and `requiredConnections` (`packages/broker/src/{broker,admin}.ts`);
  - `Notifier` and `NotificationRoute` for P2-25;
  - the context-record event types for P2-28, with their Timeline sentences (P2-22 owns `apps/web` in Wave 2, so the lead adds them).
- **Housekeeping:** move `TEAM_API_ROUTES` into `API_ROUTES` once P2-21 and P2-22 both use them. Point `AGENTS.md` at this board, with Docker names `sf-p2-<task>-*`.

### Wave 2: 2a assembled, 2b and 2c building blocks

| ID | Task | Lane | Model | Deliverable |
| --- | --- | --- | --- | --- |
| P2-20 | 2a assembly | `packages/cli` (`up*`, `worker*`, `replica*`, `coordinator*`, `team*`, `login*`), `packages/model-proxy` | Opus 5.5 | `factory up --serve-workers`, `factory worker` and `factory replica [--standby]` with candidate lists, `factory coordinator promote [--recover --confirm … --allow-missing-blobs]`, `resume` and `orphans`, `factory team init/add/role/bind/group`, `factory login`; model-proxy tokens per lease, capped; the ADR-0014 and ADR-0018 cross-process tests on recorded data |
| P2-21 | Server: identity, roles, replica mode | `packages/server` | GPT-6.2 Astra | The owner socket and `factory login` sessions; the tailnet listener as a Unix socket behind `expose`, and `Factory-Net-Remote-Addr` ignored on loopback; WhoIs → directory user; a Host allowlist for tailnet names; every route checked against the permission table (`AccessError`); `me` with roles; `users` (`full` and `public`) and `nodes`; replica mode on loopback only (read-only, `ReplicaBlobs`, `HealthResponse.node`) |
| P2-22 | Web app: team, nodes, replica | `apps/web` | Sonnet 5.5 | The Team screen (users, roles, identities for those who may see them, groups), the node list, the replica and recovery banners, buttons by role (`MeResponse.can`), solo mode unchanged |
| P2-23 | HTTPS transport with device keys; joining a node | `packages/sync/src/https*`, `packages/cli/src/node*` | GPT-6.2 Astra | §5.9's baseline without a tailnet: Ed25519 device keys, signed requests with a replay window, join tokens, `factory node join`, `forget` and `retire` |
| P2-24 | Preflight, `needs_connection`, the decider's directory checks (engine lane 2) | `packages/workflow` (not `contract.ts`) | Fable 5.2 | A preflight at attempt start over `ConnectionPreflight`; `blocked: needs_connection` with the connection named; resume when connected; the Inbox item. The decider's `isSteerer`, `requireOverride` and escalation through `DirectoryView`, read in the command's transaction |
| P2-25 | Notifications and outbound webhooks | `packages/notify` (new) | GPT-6.2 Sol | Who to notify for each Inbox item; web push (VAPID, RFC 8291 encryption); outbound webhooks for every state change, signed, retried, with an idempotency key, declared `at_least_once` |
| P2-26 | Slack app | `packages/slack` (new) | Sonnet 5.5 (Astra reviews) | A Socket Mode client (ack within 3 s, after intake records; reconnects) that builds `VerifiedDelivery` with `auth: "connection"`; Block Kit approval cards for low tier (high tier links to the web); interactions resolved through `DirectoryView` and sent to `Coordinator.act(…, via: slack)`; slash commands as observations; `/factory link` |
| P2-27 | Linear app (`actor=app`) | `packages/linear` (new), its effector | GPT-6.2 Sol | Agent-session handling, comments and activity back, an effector that finds earlier comments (`lookup`), a polling fallback |
| P2-28 | Team context service v1 | `packages/context` (new) | Fable 5.2 | Records (Decision, Spec, Convention, Runbook, Note, RunSummary), relations, scopes, revision digests, point-in-time reads, bounded search, the pack assembler, path reservations as leases with heartbeats |
| P2-29 | Connections: CIMD and PKCE onboarding | `packages/broker/src/oauth*`, `packages/cli/src/connect*` | GPT-6.2 Astra | The client-metadata document, loopback redirects, device flow, a DCR fallback, `factory connect <server>`; tested against a fake authorization server |

**2a checkpoint (lead, needs the owner):** the seven checks in the milestones table, over the owner's tailnet.

### Wave 3: 2b and 2c assembled; `fanout`

| ID | Task | Lane | Model | Deliverable |
| --- | --- | --- | --- | --- |
| P2-30 | MCP in `factory up` | `packages/cli/src/up-mcp*`, `packages/agent-stage/src/{harnesses,sandbox-spec,secrets}.ts` | GPT-6.2 Sol | The broker, the supervised gateway, egress allowlists and preflight wired; run JWTs per lease; the harness's MCP config pointing at the gateway |
| P2-31 | People across channels | `packages/cli/src/up-people*`, `packages/approvals/src/github-review.ts` | GPT-6.2 Astra | Slack cards and the link flow in `factory up`; the review bridge through the directory; notifications wired; a separation-of-duties test across web, GitHub review and Slack, with a rebound identity |
| P2-32 | Factory MCP | `packages/factory-mcp` (new) | GPT-6.2 Astra | About nine tools (§5.8), session tokens hashed and expiring, a child never wider than its parent, leased claims, `submit` into the gates |
| P2-33 | Web app: connections, notifications, context | `apps/web` | Sonnet 5.5 | The Connect flow, the `needs_connection` Inbox item, notification settings with web push (a service worker), context records |
| P2-34 | Push intake wired | `packages/cli/src/up-intake*`, `packages/server/src/hooks*` | GPT-6.2 Sol | The webhook listener (`/hooks/v1/:source`), the relay client (acks after intake commits), Socket Mode, source secrets; every source end to end on recorded deliveries |
| P2-35 | Red team, Phase 2 | `packages/redteam` | Fable 5.2 | Injection tests for credentials in the sandbox and on the worker host, through MCP too; a Slack self-approval attempt; a forged `Factory-Net-Remote-Addr` on loopback; relay replay of a delivery, a pull and an ack; a delivery replayed to another source; a stale worker pushing after reclaim |
| P2-36 | ARR per task | `packages/resources` (new), `packages/agent-stage/src/skills.ts` | Sonnet 5.5 | `ResourceResolver` over the git catalog, the mirror and an optional ARR; the profile catalog and a classifier (a CEL `match`); fail-closed lock checks; text-skill search within policy |
| P2-37 | `fanout`, `integrate`, selection (engine lane 3) | `packages/workflow` (not `contract.ts`), `packages/ledger` (per-branch entries) | Opus 5.5 | Independent, blackboard and partitioned fanout; a sandbox and branch per branch; `integrate` with the gates re-run on the merge; `best_by`, judge and person selection; the `fanout.*` events |

**2b and 2c checkpoints (lead, needs the owner):** the live runs listed under "Needs the owner".

### Wave 4: 2d finished

| ID | Task | Lane | Model | Deliverable |
| --- | --- | --- | --- | --- |
| P2-40 | `spawn`, floors, admission, reservations, profiles (engine lane 4) | `packages/workflow` (not `contract.ts`), `packages/cli/src/checks/*` (floors in `validate`) | Opus 5.5 | The `spawn` stage; team policy floors (a `TeamPolicy` contract written in Wave 4-0) applied at compile and refused by `factory validate`; budget admission at run start, decided and reserved inside the transaction that starts the run; path reservations as `blocked: conflict`; profile selection from P2-36 |
| P2-41 | Previews and joining a session | `packages/sandbox`, `go/factory-net/internal/node` (expose) | GPT-6.2 Sol | A preview URL per run from its sandbox (`expose`) on the tailnet; joining a running session to steer it |
| P2-42 | Context in agent stages | `packages/agent-stage/src/prompt.ts` | Gemini 4 Neon | The context pack in the prompt within the profile's token budget; the intent briefing ("two other runs touch `billing/**`") |
| P2-43 | Web app for 2d | `apps/web` | Sonnet 5.5 | The fanout view, previews and joining, the findings report, group budgets, team policy |
| P2-44 | Findings on a schedule; Insights by group | `packages/cli/src/up-findings*`, `packages/ledger` | Haiku 5.5 | The weekly report as an Inbox item and a blob; Insights grouped by directory group |
| P2-R1 | Review of the Claude-written Phase 2 code | — | GPT-6.2 Astra | As Phase 1's reviews |
| P2-R2 | Review of the GPT- and Gemini-written code | — | Fable 5.2 | As Phase 1's reviews |
| P2-R3 | Review of the whole of Phase 2: every credential's path across machines; contracts against implementations; the "doesn't promise" list against the UI | — | Gemini 4 Neon | As Phase 1's reviews |

### Wave 5: exit

- **Fixes** from the reviews and the red team.
- **The team quickstart:** a Mac mini coordinator, laptops as workers and replicas, a tailnet, Slack. It includes the handoff and recovery runbooks.
- **Design partners on peers for four weeks** (the owner).

## Needs the owner

| What | Why | Blocks |
| --- | --- | --- |
| Phase 1's first live agent run (still open) | Phase 2 assumes 1b works live | Every Phase 2 live check |
| A tailnet: Tailscale with an OAuth client allowed to tag `tag:factory-worker` and `tag:factory-coordinator`, or a Headscale server with TLS. A grants policy with `agentrail.dev/cap/factory` | Multi-machine 2a; hosted enrollment is untested (ADR-0005) | P2-06's live check; the 2a checkpoint |
| Two or three machines: an always-on coordinator (Mac mini or small VM) and a laptop, with Docker; a third for the standby | 2a | The 2a checkpoint |
| Accepting the recovery semantics: a recovery promotion may lose the unreplicated tail and holds effects until resumed; no automatic failover in Phase 2 | ADR-0018 | The 2a checkpoint (7); the quickstart |
| A decision: Tailscale's HTTPS certificates for the coordinator's UI (the names land in public Certificate Transparency logs) | Web push needs a secure context; iOS push needs the app installed from an HTTPS page | Mobile push live (P2-33) |
| A Slack workspace and app: Socket Mode on, an app-level token, a bot token, the signing secret | Cards, commands, the link flow | P2-26 and P2-31 live |
| A Linear workspace and an OAuth app with `actor=app` | Assignment intake and agent sessions | P2-27 live |
| A Sentry organization and a PagerDuty account (free or developer tiers) with webhook integrations | Real deliveries to replace synthetic fixtures | P2-04 and P2-34 live |
| Hosting, a domain, a budget, an abuse policy and privacy terms for the relay, which reads what it carries; an HTTPS URL for the CIMD client-metadata document (a CIMD client id is a URL) | ADR-0017; MCP spec 2026-07-28 | Deploying P2-05; P2-29's live flow |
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
