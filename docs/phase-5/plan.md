# Phase 5 Plan — Scale & Enterprise

**Status:** Waves 0–2 merged into `main` (PR #32, PR #33, PR #35). Wave 3 (`P5-P2`, `P5-11`, `P5-12`, `P5-I3`, `P5-13`) reviewed (`P5-R3` CONDITIONAL GO to merge into `main` on `1f50557c`; `H1`/`H2` fixed on branch; `H3` and `M1`–`M3` tracked in §6). All 14 enterprise capabilities remain opt-in and disabled by default (`NO-GO` for live enablement until provisioned-environment qualification passes per §5 and `spikes/enterprise/scripts/qualify.ts`).

**Target release:** Opt-in enterprise capabilities, qualified by deployment cell, provider and runner OS.

**Primary workflow:** Route a work item to its tenant's cell, claim it on an eligible worker, collect independent approval and apply exactly the reviewed artifact across one or more repositories.

---

## 1. Scope & architectural guardrails

The [architecture plan](../architecture-plan.md) (§§5.3, 5.6, 5.9, 6 and 9) defines scope. [ADR-0027](../decisions/0027-phase-5-scale-and-enterprise.md) specifies the conditions for enabling each adapter. Use the [Phase 3 board](../phase-3/plan.md) for inherited dependencies and the [mobile board](../mobile/plan.md) for channel and device-session behavior.

1. Preserve one fenced writer per team, durable receipts and exact-artifact approval. Every new dispatch path must survive duplicate delivery and coordinator restart.
2. Bind tenant, team and cell before data access. Place storage, encryption, queues, logs and compute together. An unavailable home cell suspends work.
3. Keep the solo SQLite interpreter and direct peer HTTPS entry points operational with all enterprise integrations absent.
4. Run fixture tests under Node 24 and Bun. Native and live qualification is additional evidence. Use only synthetic credentials, recorded payloads and local dependencies in task branches.
5. Preserve existing public contracts until the lead lands a reviewed additive change. Preserve stable event bytes and replay of older histories.

## 2. Subagent assignment & vendor split

One worktree per build. Each review examines the integrated candidate at a recorded SHA. Reviewers record findings, the assigned Codex builder fixes them, and the reviewer rechecks the revised SHA before the next wave starts.

| Assignment key | Provider / model | Settings and ownership |
| --- | --- | --- |
| Astra | `codex` / `gpt-6.2-astra` | High reasoning. Design, isolation, authority, coordination and conformance builds below |
| Sol | `codex` / `gpt-6.2-sol` | High reasoning. Forge, collaboration and native adapter builds below |
| Opus | `claudeAgent` / `claude-opus-5-5` | High effort. Independent design, security and final release review |
| Sonnet | `claudeAgent` / `claude-sonnet-5-5` | High effort. Independent protocol/adapter and failure-path review |
| Lead | Coordinator | Serial integration, shared interfaces, registration, generated contracts, dependency resolution, live qualification and merge decisions |

## 3. PR dependency graph & wave schedule

```mermaid
flowchart TD
    D["P5-D27 · ADR and plan"] --> R0["P5-R0 · design review"]
    R0 --> P1["P5-P1 · Lead prerequisites"]
    P1 --> N["01 · JetStream"] & K["02 · Kubernetes"] & F["03a · Azure DevOps"] & B["03b · Forgejo"] & S["04 · SCIM"] & C["05 · regional cells"]
    N & K & F & B & S & C --> I1["I1 · register cell-bound adapters"]
    I1 --> R1["R1 · foundations review"]
    R1 & P4["Phase 4 Wave 2 merged"] --> J["06 · Jira"] & M["07 · Teams"] & A["08 · ID-JAG"] & O["09 · native runners"] & X["10 · model withdrawal"]
    J & M & A & O & X --> I2["I2 · wire enterprise entry points"]
    I2 --> R2["R2 · identity and execution review"]
    R2 --> P2["P5-P2 · neutral Orchestrator port"] --> T["11 · Temporal"]
    R2 --> G["12 · multi-repo"]
    T & G --> I3["I3 · wire backend and change groups"]
    I3 --> E["13 · conformance and chaos"]
    E --> R3["R3 · release audit"]
```

Phase 5 Wave 1 (P5-01, P5-02, P5-03a, P5-03b, P5-04 and P5-05) touches zero files in `packages/workflow/src/` and runs in parallel with Phase 4 Wave 1 once P5-P1 lands. Sequence shared `packages/contracts/` additions after P4-01. Phase 5 Wave 2 starts only after Phase 4 Wave 2 merges. This gate also applies to later work, including P5-12. P5-10 and P5-12 must reuse P4-01’s per-effect fence/generation and kill-switch interfaces.

**Lane isolation.** A directory lane includes its package manifest, fixtures and tests. A filename lane includes only the named files. For P5-03a, P5-03b, P5-06 and P5-07, the package subdirectories in the tables contain provider code and tests only. Lead owns all unlisted shared manifests, barrel exports, factory registration, application entry points, CI workflow files, schemas and root configuration. Lead regenerates `bun.lock` on integration. Where an adapter needs a shared type (e.g. ForgeKind or the neutral Orchestrator port), agree its shape at the preceding review, then have Lead land that prerequisite on the wave base **before** parallel builders branch. I1–I3 complete normal-entry-point wiring on the combined candidate. Qualify each feature disabled as well as enabled.

## 4. Detailed PR breakdown

Run from the repo root. In each new shell use `source ~/.nvm/nvm.sh && nvm use && bun install --frozen-lockfile` on the integrated lockfile. The commands below name test files or directories each build PR must deliver. In addition to its row command, **every build and integration PR** runs `DOCKER_HOST=unix:///tmp/sf-no-docker.sock bun run check`. Lead runs `bun run check` with Docker enabled serially on the wave candidate. Use `sf-p5-<task>-*` resources, loopback and ephemeral ports, and tear down fixtures. For Windows native qualification run the Bun command on a Windows host with Node 24 and Bun installed. Review rows run against the candidate and produce the named report with blockers and residuals.

### Wave 0 — Architecture decision and cross-vendor review

| PR | Branch | Subagent | Lane (owned paths) | Depends on | Verification command |
| --- | --- | --- | --- | --- | --- |
| P5-D27 | `phase-5/pr-00-adr-and-plan-r1` | Astra, design | `docs/decisions/0027-phase-5-scale-and-enterprise.md`, `docs/phase-5/plan.md` | Phase 3 hosted seams | `bun run lint && bun run workspace-imports:check` |
| P5-R0 | Review only | Opus | `docs/reviews/p5-r0-design.md` | D27 | `git diff --check && bun run workspace-imports:check` |
| P5-P1 | `phase-5/prerequisites-1` | Lead | Shared forge, intake and directory types, `packages/residency/src/contract.ts`, new workspace manifests, `action/runner/Dockerfile.agent.dockerignore`, `bun.lock` | R0 recheck, P4-01 for shared contracts | `bun install --frozen-lockfile && bun run check` |

P5-P1 extends `ForgeKind` and intake source kinds for `azure_devops` and `forgejo`, adds SCIM directory fact types (including tombstone and revocation generation), and stubs the residency contract with `CellId`, `CellPlacement`, `PlacementGeneration` and `PlacementFence`. The workflow pool type is already named `Placement`. Scaffold new workspace package manifests, update the agent Docker build context for those manifests and regenerate the lockfile before builders branch.

**Exit.** Opus traces tenant scope, authority, deprovision and ambiguity across every proposed boundary. Record approval or required revisions before implementation briefs go out. Lead adds ADR-0027 to the decisions index on merge, coordinating numbering with ADR-0026.

### Wave 1 — Transport, isolation, forges and governance foundations

| PR | Branch | Subagent | Lane (owned paths) | Depends on | Verification command |
| --- | --- | --- | --- | --- | --- |
| P5-01 | `phase-5/pr-01-jetstream` | Astra | `packages/transport-nats/**` | P5-P1 | `bun test packages/transport-nats/test` |
| P5-02 | `phase-5/pr-02-k8s-warm-pool` | Astra | `packages/sandbox-kubernetes/**` | P5-P1 | `bun test packages/sandbox-kubernetes/test` |
| P5-03a | `phase-5/pr-03a-azure-devops` | Sol | `packages/{forges,intake,effectors}/{src,test}/azure-devops/**` | P5-P1 | `bun test packages/{forges,intake,effectors}/test/azure-devops` |
| P5-03b | `phase-5/pr-03b-forgejo` | Sol | `packages/{forges,intake,effectors}/{src,test}/forgejo/**` | P5-P1 | `bun test packages/{forges,intake,effectors}/test/forgejo` |
| P5-04 | `phase-5/pr-04-scim` | Astra | `packages/directory/{src,test}/scim/**` | P5-P1 | `bun test packages/directory/test/scim` |
| P5-05 | `phase-5/pr-05-residency` | Astra | `packages/residency/**` except Lead-owned `src/contract.ts` | P5-P1 | `bun test packages/residency/test` |
| P5-I1 | `phase-5/integrate-1` | Lead | Shared integration lane, `apps/hosted/test/phase5-foundations.test.ts` | 01, 02, 03a, 03b, 04, 05 | `bun test apps/hosted/test/phase5-foundations.test.ts && bun run check` |
| P5-R1 | Review only | Sonnet | `docs/reviews/p5-r1-foundations.md` | I1 | `bun test apps/hosted/test/phase5-foundations.test.ts` |

- **01** adds the optional JetStream notifier behind the existing outbox and scoped notice consumers. Duplicate and drop wake-ups, lose an ACK, and exhaust a `discard: new` stream. Verify `Nats-Msg-Id` dedup and rejection of cross-cell sources/mirrors for tenant accounts. Stop the broker, commit work and prove a healthy worker discovers and claims it by HTTPS polling within one configured polling interval plus the fixture’s bounded HTTPS request budget. Reject bus commands, including approval, decision and withdrawal.
- **02** implements KubernetesSandboxProvider with template claims and CoW forks. Run the shared sandbox kit, then test deny-by-default egress, direct ClusterIP access only to the out-of-pod relay, TCP/UDP port 53 denial, RuntimeClass admission rejection, exclusive allocation and orphan reaping. Require per-cell tenant-neutral stock and test stale claim rejection. Seed a mandatory synthetic canary credential in the external relay and prove it is unreachable from workload files, environment, `/proc` and loopback ports, including with a credential-free same-pod forwarder.
- **03a/03b** each deliver the full webhook → read/review → exact-head status → effect/reconcile path for their assigned forge. Test Azure DevOps subscription-secret rejection and canonical re-read in 03a, and raw-body Forgejo HMAC rejection in 03b. Exercise the outbound SSRF guard and the private-instance BYO relay route in both suites. Drop a successful merge response, advance the head, and refuse a second mutation without proof.
- **04** delivers Users and Groups CRUD, atomic PATCH, stable IDs, membership projection and revocation hooks. Test repeated provision, stale version, group removal, account disable and session/push denial.
- **05** implements server-derived, generation-fenced cell placement. For every sink and link in ADR-0027’s Regional cells inventory, inject missing, stale or foreign placement and assert zero outbound attempts. Cover colliding team names and stale worker affinity.
- **I1/R1** connect the adapters through sync, hosted pool registration, intake, scoped Postgres/blob/KMS routing and hosted SCIM routes. Demonstrate tenant denial and session/device revocation through public entry points.

I1 runs a separate deprovision-at-use test for each enforcement point below. Issue credentials before tombstoning the owner, then exercise the normal entry point before asynchronous cleanup.

| I1 enforcement point | Required observation after deprovisioning |
| --- | --- |
| Browser session | An authenticated browser request loses access. |
| `apps/hosted/src/mobile-auth.ts` | Existing access and refresh tokens both fail. |
| `apps/hosted/src/push.ts` | Queued push produces zero provider deliveries. |
| `apps/hosted/src/live-session.ts` | An open session closes before further protected events. |
| `packages/notify/src/device-tokens.ts` | A registered token is ineligible for delivery. |
| Broker grants | A previously issued delegated grant cannot authorize a tool call. |
| Peer device keys | A previously enrolled key cannot authenticate a peer request. |
| Worker-node enrollments | A node enrolled under the owner cannot claim work. |
| Owner MCP worker holds | The scheduler releases the exclusive hold and denies new claims using the revoked owner session. |
| Apply | Deprovision the approver after recording approval. Block the write until fresh eligible approval. |
| Run ownership | Fence and cancel the owner’s queued and active runs. Reject late reports and reconcile dispatched effects. |

I1 adds an import-graph check from `packages/cli` and `packages/core`. Fail on any transitive import of `nats`, `@nats-io/*`, `@kubernetes/client-node`, `@temporalio/*`, `@agentrail/transport-nats`, `@agentrail/sandbox-kubernetes` or `@agentrail/orchestrator-temporal`. Run the check again at subsequent integrations.

### Wave 2 — Collaboration, delegated identity, native workers and withdrawal

| PR | Branch | Subagent | Lane (owned paths) | Depends on | Verification command |
| --- | --- | --- | --- | --- | --- |
| P5-06 | `phase-5/pr-06-jira` | Sol | `packages/intake/{src,test}/jira/**` | R1, Phase 4 Wave 2 merged | `bun test packages/intake/test/jira` |
| P5-07 | `phase-5/pr-07-teams` | Sol | `packages/teams/**`, `packages/notify/{src,test}/teams/**` | R1, Phase 4 Wave 2 merged | `bun test packages/teams/test packages/notify/test/teams` |
| P5-08 | `phase-5/pr-08-id-jag` | Astra | `packages/broker/{src,test}/id-jag/**` | R1, Phase 4 Wave 2 merged | `bun test packages/broker/test/id-jag` |
| P5-09 | `phase-5/pr-09-native-runners` | Sol | `packages/runner-native/**`, `go/runner-native/**` (Go helpers) | R1, Phase 4 Wave 2 merged | `bun test packages/runner-native/test` |
| P5-10 | `phase-5/pr-10-model-withdrawal` | Astra | `packages/workflow/{src,test}/withdrawal/**`, `packages/model-proxy/{src,test}/withdrawal/**` | R1, Phase 4 Wave 2 merged | `bun test packages/{workflow,model-proxy}/test/withdrawal` |
| P5-I2 | `phase-5/integrate-2` | Lead | Shared integration lane, `apps/hosted/test/phase5-governance.test.ts` | 06–10 | `bun test apps/hosted/test/phase5-governance.test.ts && bun run check` |
| P5-R2 | Review only | Opus | `docs/reviews/p5-r2-governance.md` | I2 | `bun test apps/hosted/test/phase5-governance.test.ts` |

- **06/07** trace Jira intake through a retryable status transition and Teams card delivery through authenticated, single-use approval. Keep only Adaptive Card delivery in `packages/notify/src/teams/**`. The new `packages/teams/**` owns callback verification, principal resolution and the atomic nonce-plus-decision transaction. `ApprovalChannel` already includes `"teams"`. Test Jira HMAC and Connect JWT request binding, Teams JWT audience and issuer, service URL substitution and same-email actors in different tenants. Test status loops, ambiguous replies, stale cards, forged channel fields and self-approval.
- **08** implements the two exchanges behind the MCP broker. Test audience/resource substitution, reduced scope, replay and user disable between exchanges.
- **09** delivers both native adapters and a common path/environment/teardown suite. Lead owns real-host Windows qualification. Qualify the ADR’s gateway-only guest paths and WSL2 host-account exclusivity and shutdown. Require per-UID egress denial for dedicated-account macOS and reject this tier for hosted multi-tenant jobs. On each matching OS run `bun run packages/runner-native/scripts/qualify.ts` with its real VM backend. The script must fail on missing isolation and report host/backend versions, canary results and cleanup.
- **10** commits durable withdrawal, invalidates data-plane grants and aborts streams and worker processes. Race withdrawal with claim, proxy retry and restart. Check terminal budget settlement exactly once.
- **I2/R2** register the four external entry points (Jira webhook, Teams callback, MCP authorization, withdrawal command) and both worker providers. Exercise a canceled user/run through existing hosted and worker routes, including a partition during revocation. I2 wires P4-01’s switch and generation into `packages/workflow/src/{coordinator,scheduler,worker}.ts`, `packages/net/src/data-plane.ts` and relay stream close. P5-R2 traces withdrawal at each point, including stale reports, disconnection of a hosted proxy and lifting withdrawal without reviving cancelled attempts.

### Wave 3 — Durable orchestration, coordinated changes and enterprise qualification

| PR | Branch | Subagent | Lane (owned paths) | Depends on | Verification command |
| --- | --- | --- | --- | --- | --- |
| P5-P2 | `phase-5/prerequisites-orchestrator` | Lead | Neutral workflow `Orchestrator` port, local interpreter adapter and parity fixture | R2 | `bunx vitest run packages/workflow/test/orchestrator-parity.test.ts && bun test packages/workflow/test/orchestrator-parity.test.ts` |
| P5-11 | `phase-5/pr-11-temporal` | Astra | `packages/orchestrator-temporal/**` | P5-P2 | `bun test packages/orchestrator-temporal/test` |
| P5-12 | `phase-5/pr-12-change-groups` | Astra | `packages/change-groups/**` | R2 | `bun test packages/change-groups/test` |
| P5-I3 | `phase-5/integrate-3` | Lead | Shared integration lane, `apps/hosted/test/phase5-coordination.test.ts` | 11–12 | `bun test apps/hosted/test/phase5-coordination.test.ts && bun run check` |
| P5-13 | `phase-5/pr-13-conformance-chaos` | Astra | `spikes/enterprise/**` | I3 | `bunx vitest run spikes/enterprise/test && bun test spikes/enterprise/test` |
| P5-R3 | Review only | Opus | `docs/reviews/p5-r3-release.md` | 13 | `bun run check && bun test spikes/enterprise/test` |

- **11** compares interpreter and Temporal histories through the same port. Keep client and port neutral on Bun and Node 24. Exercise the supervised worker behind typed RPC in Node-only live tests. Race redelivery of a coordinator-owned deadline and reject activities carrying a stale coordinator epoch. Replay old workflow versions, duplicate signals and a crash after an external effect commits. The default CLI must start with the Temporal service absent.
- **12** binds multi-repo approval to a versioned manifest, dependency order and exact revisions. Exercise atomic-mode refusal, a human stop-or-compensate decision, rejection of bot or stale-head revert approvals, second-member conflict, lost reply, restart and independently approved reverse-order compensation.
- **I3** registers per-run backend selection, version pins, change-group submission, reservation, approval and recovery in hosted/CLI entry points. Replay pre-Phase-5 history on the local interpreter.
- **13/R3** deliver and audit the enterprise matrix below. Run local NATS, Temporal and Postgres fixtures serially. Lead runs `bun run spikes/enterprise/scripts/qualify.ts` on the release candidate against provisioned cells and approved test tenants. It must record each enabled capability's versions, observations, skips, cleanup and pass/fail separately. A skipped live gate leaves that capability disabled.

## 5. Phase 5 exit criteria & release milestones

| Gate | Evidence required on the reviewed candidate |
| --- | --- |
| Foundations | Duplicate notices and HTTPS retries produce one committed effect. Cross-tenant subscribe/SCIM operations are denied. CNI denies external egress and forked disks diverge. Foreign-region store, key, queue and worker receive zero calls during a home-cell outage. |
| Collaboration and identity | Both forges recover an ambiguous write. Jira converges after retry. Forwarded Teams cards cannot approve. Deprovisioning closes sessions, suppresses push delivery and invalidates delegated MCP access. |
| Execution | macOS and Windows qualification passes on real hosts. Withdraw a model during a stream, measure time to deny new calls and close active streams, then recover a partitioned worker with no accepted stale report. |
| Coordination | Local/Temporal parity and replay pass across the supported version boundary. Crash the coordinator after the first repo lands and before receipt delivery. Recover the landed SHA and stop or compensate the group with an auditable outcome. |
| Release | Independent review records dispositions, candidate SHA and residuals. Lead runs both runtimes and serial live tests, restores a cell backup under the same residency constraints, and runs solo and peer smoke tests with enterprise services absent. |

## 6. Open owner decisions & integration notes

Lead releases the six Wave 1 briefs (01, 02, 03a, 03b, 04, 05) on the merged P5-P1 base. Land shared `packages/contracts/` additions after P4-01 and keep `packages/workflow/src/` outside every Wave 1 lane so Phase 4 Wave 1 can proceed concurrently. Hold all Phase 5 Wave 2 and later briefs until Phase 4 Wave 2 merges. Check P5-10 and P5-12 against the merged P4-01 fence/generation and kill-switch interfaces and reject duplicate interfaces.

Confirm the supported jurisdictions, enterprise test tenants, native host images, Kubernetes CNI/CSI/runtime combinations and outage/withdrawal targets before enabling the corresponding capability. Record those choices and the qualification evidence in the release review. Lead owns shared contract edits, ADR index registration, wave integration and all live provider calls. Every commit is DCO signed (`git commit -s`).

### Tracked Wave 2 & Wave 3 enablement residuals (`P5-R2r` / `P5-R3`)

Each capability stays disabled by default until its tracked residual closes and live qualification passes:

- **N1 (Closed in `P5-I3`):** `createAutonomySubmissionAuthority` now accepts `assertEffect` and propagates `AbortSignal` from `createBrokerSubmissionFence.submit`.
- **N2 / P5-R3 M2 (Hosted restart settlement after landed change — Lead / live enablement gate):** `settleWithdrawal` records `change.resolved` from durable `applied/<runId>` receipts; add a dedicated restart regression test and reconcile `outcome_unknown` via the executor before enabling live hosted model withdrawal.
- **M3 (Jira uncertain-return lock — Lead / live enablement gate):** Add operator reconciliation/override and explicit lock semantics for ambiguous Jira return writes before enabling live Jira return transitions.
- **M4 (Native host VM driver — Lead / Execution gate):** Provide a concrete macOS Virtualization.framework / Windows Hyper-V+WSL2 backend driver and pass `bun run packages/runner-native/scripts/qualify.ts` on real macOS and Windows hosts before enabling native worker pools.
- **P5-R3 H1 & H2 (Closed on `phase-5/wave-3`):** Hosted coordination derives `coordinatorEpoch` strictly server-side, local `Orchestrator` rejects forged future epochs and `deliverSignal(..., { kind: "timer" })`, and human HTTP callers are refused (`403`) on coordinator-only signals (`timer`, `approval`, `effect_receipt`), timer firing, and run completion.
- **P5-R3 H3 (Real Temporal SDK worker & live cluster parity — Lead / Coordination gate):** Connect a real `@temporalio/*` supervised Node worker behind the `TemporalTransport` port and prove parity & replay against a live Temporal server before enabling `backend: "temporal"`.
- **P5-R3 M1 (Workflow engine & pre-Phase-5 journal wiring — Lead / Coordination gate):** Compose `Orchestrator` into `workflowEngine` / hosted run lifecycle and replay a genuine pre-Phase-5 workflow journal before enabling hosted coordination.
- **P5-R3 M3 (Live qualification driver attestation — Lead / Release gate):** Record driver module digests and raw probe evidence in `spikes/enterprise/scripts/qualify.ts` alongside Lead-run cell-backup restore, serial live tests, and solo/peer smoke tests before enabling any live enterprise capability.
