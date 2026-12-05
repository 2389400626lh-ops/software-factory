# Phase 5 Plan — Scale & Enterprise

**Status:** Proposed. P5-D27 is the design PR. P5-R0 is the first review gate.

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
    R0 --> N["01 · JetStream"] & K["02 · Kubernetes"] & F["03 · Azure DevOps and Forgejo"] & S["04 · SCIM"] & C["05 · regional cells"]
    N & K & F & S & C --> I1["I1 · register cell-bound adapters"]
    I1 --> R1["R1 · foundations review"]
    R1 --> J["06 · Jira"] & M["07 · Teams"] & A["08 · ID-JAG"] & O["09 · native runners"] & X["10 · model withdrawal"]
    J & M & A & O & X --> I2["I2 · wire enterprise entry points"]
    I2 --> R2["R2 · identity and execution review"]
    R2 --> T["11 · Temporal"] & G["12 · multi-repo"]
    T & G --> I3["I3 · wire backend and change groups"]
    I3 --> E["13 · conformance and chaos"]
    E --> R3["R3 · release audit"]
```

**Lane isolation.** A directory lane includes its package manifest, fixtures and tests. A filename lane includes only the named files. For P5-03, P5-06 and P5-07, the package subdirectories in the tables contain provider code and tests only. Lead owns all unlisted shared manifests, barrel exports, factory registration, application entry points, CI workflow files, schemas and root configuration. Lead regenerates `bun.lock` on integration. Where an adapter needs a shared type (e.g. ForgeKind or the neutral Orchestrator port), agree its shape at the preceding review, then have Lead land that prerequisite on the wave base **before** parallel builders branch. I1–I3 complete normal-entry-point wiring on the combined candidate. Qualify each feature disabled as well as enabled.

## 4. Detailed PR breakdown

Run from the repo root. In each new shell use `source ~/.nvm/nvm.sh && nvm use && bun install --frozen-lockfile` on the integrated lockfile. The commands below name test files or directories each build PR must deliver. In addition to its row command, **every build and integration PR** runs `DOCKER_HOST=unix:///tmp/sf-no-docker.sock bun run check`. Lead runs `bun run check` with Docker enabled serially on the wave candidate. Use `sf-p5-<task>-*` resources, loopback and ephemeral ports, and tear down fixtures. For Windows native qualification run the Bun command on a Windows host with Node 24 and Bun installed. Review rows run against the candidate and produce the named report with blockers and residuals.

### Wave 0 — Architecture decision and cross-vendor review

| PR | Branch | Subagent | Lane (owned paths) | Depends on | Verification command |
| --- | --- | --- | --- | --- | --- |
| P5-D27 | `phase-5/pr-00-adr-and-plan` | Astra, design | `docs/decisions/0027-phase-5-scale-and-enterprise.md`, `docs/phase-5/plan.md` | Phase 3 hosted seams | `bun run lint && bun run workspace-imports:check` |
| P5-R0 | Review only | Opus | `docs/reviews/p5-r0-design.md` | D27 | `git diff --check && bun run workspace-imports:check` |

**Exit.** Opus traces tenant scope, authority, deprovision and ambiguity across every proposed boundary. Record approval or required revisions before implementation briefs go out. Lead adds ADR-0027 to the decisions index on merge, coordinating numbering with ADR-0026.

### Wave 1 — Transport, isolation, forges and governance foundations

| PR | Branch | Subagent | Lane (owned paths) | Depends on | Verification command |
| --- | --- | --- | --- | --- | --- |
| P5-01 | `phase-5/pr-01-jetstream` | Astra | `packages/transport-nats/**` | R0 | `bun test packages/transport-nats/test` |
| P5-02 | `phase-5/pr-02-k8s-warm-pool` | Astra | `packages/sandbox-kubernetes/**` | R0 | `bun test packages/sandbox-kubernetes/test` |
| P5-03 | `phase-5/pr-03-enterprise-forges` | Sol | `packages/{forges,intake,effectors}/{src,test}/{azure-devops,forgejo}/**` | R0 | `bun test packages/{forges,intake,effectors}/test/{azure-devops,forgejo}` |
| P5-04 | `phase-5/pr-04-scim` | Astra | `packages/directory/{src,test}/scim/**` | R0 | `bun test packages/directory/test/scim` |
| P5-05 | `phase-5/pr-05-residency` | Astra | `packages/residency/**` | R0 | `bun test packages/residency/test` |
| P5-I1 | `phase-5/integrate-1` | Lead | Shared integration lane, `apps/hosted/test/phase5-foundations.test.ts` | 01–05 | `bun test apps/hosted/test/phase5-foundations.test.ts && bun run check` |
| P5-R1 | Review only | Sonnet | `docs/reviews/p5-r1-foundations.md` | I1 | `bun test apps/hosted/test/phase5-foundations.test.ts` |

- **01** delivers a JetStream outbox and scoped consumers. Lose an ACK, duplicate a command across HTTPS and NATS, exhaust pending limits and resume from a verified log cursor.
- **02** implements KubernetesSandboxProvider with template claims and CoW forks. Run the shared sandbox kit, then test deny-by-default egress, sidecar-only authorization, exclusive allocation and orphan reaping.
- **03** delivers the full webhook → read/review → exact-head status → effect/reconcile path for *each* forge. Drop a successful merge response, advance the head, and refuse a second mutation without proof.
- **04** delivers Users and Groups CRUD, atomic PATCH, stable IDs, membership projection and revocation hooks. Test repeated provision, stale version, group removal, account disable and session/push denial.
- **05** implements server-derived, generation-fenced cell placement. Test two tenants with colliding team names, missing region, foreign endpoint and stale worker affinity.
- **I1/R1** connect the adapters through sync, hosted pool registration, intake, scoped Postgres/blob/KMS routing and hosted SCIM routes. Demonstrate tenant denial and session/device revocation through public entry points.

### Wave 2 — Collaboration, delegated identity, native workers and withdrawal

| PR | Branch | Subagent | Lane (owned paths) | Depends on | Verification command |
| --- | --- | --- | --- | --- | --- |
| P5-06 | `phase-5/pr-06-jira` | Sol | `packages/intake/{src,test}/jira/**` | R1 | `bun test packages/intake/test/jira` |
| P5-07 | `phase-5/pr-07-teams` | Sol | `packages/notify/{src,test}/teams/**` | R1 | `bun test packages/notify/test/teams` |
| P5-08 | `phase-5/pr-08-id-jag` | Astra | `packages/broker/{src,test}/id-jag/**` | R1 | `bun test packages/broker/test/id-jag` |
| P5-09 | `phase-5/pr-09-native-runners` | Sol | `packages/runner-native/**`, `native/phase-5/{macos,windows}/**` | R1 | `bun test packages/runner-native/test` |
| P5-10 | `phase-5/pr-10-model-withdrawal` | Astra | `packages/workflow/{src,test}/withdrawal/**`, `packages/model-proxy/{src,test}/withdrawal/**` | R1 | `bun test packages/{workflow,model-proxy}/test/withdrawal` |
| P5-I2 | `phase-5/integrate-2` | Lead | Shared integration lane, `apps/hosted/test/phase5-governance.test.ts` | 06–10 | `bun test apps/hosted/test/phase5-governance.test.ts && bun run check` |
| P5-R2 | Review only | Opus | `docs/reviews/p5-r2-governance.md` | I2 | `bun test apps/hosted/test/phase5-governance.test.ts` |

- **06/07** trace Jira intake through a retryable status transition and Teams card delivery through authenticated, single-use approval. Test status loops, ambiguous replies, stale cards, forged channel fields and self-approval.
- **08** implements the two exchanges behind the MCP broker. Test audience/resource substitution, reduced scope, replay and user disable between exchanges.
- **09** delivers both native adapters and a common path/environment/teardown suite. On each matching OS run `bun run packages/runner-native/scripts/qualify.ts` with its real VM backend. The script must fail on missing isolation and report host/backend versions, canary results and cleanup.
- **10** commits durable withdrawal, invalidates data-plane grants and aborts streams and worker processes. Race withdrawal with claim, proxy retry and restart. Check terminal budget settlement exactly once.
- **I2/R2** register the four external entry points (Jira webhook, Teams callback, MCP authorization, withdrawal command) and both worker providers. Exercise a canceled user/run through existing hosted and worker routes, including a partition during revocation.

### Wave 3 — Durable orchestration, coordinated changes and enterprise qualification

| PR | Branch | Subagent | Lane (owned paths) | Depends on | Verification command |
| --- | --- | --- | --- | --- | --- |
| P5-11 | `phase-5/pr-11-temporal` | Astra | `packages/orchestrator-temporal/**` | R2, lead's neutral port | `bun test packages/orchestrator-temporal/test` |
| P5-12 | `phase-5/pr-12-change-groups` | Astra | `packages/change-groups/**` | R2 | `bun test packages/change-groups/test` |
| P5-I3 | `phase-5/integrate-3` | Lead | Shared integration lane, `apps/hosted/test/phase5-coordination.test.ts` | 11–12 | `bun test apps/hosted/test/phase5-coordination.test.ts && bun run check` |
| P5-13 | `phase-5/pr-13-conformance-chaos` | Astra | `spikes/enterprise/**` | I3 | `bunx vitest run spikes/enterprise/test && bun test spikes/enterprise/test` |
| P5-R3 | Review only | Opus | `docs/reviews/p5-r3-release.md` | 13 | `bun run check && bun test spikes/enterprise/test` |

- **11** compares interpreter and Temporal histories through the same port. Replay old workflow versions, duplicate signals and a crash after an external effect commits. The default CLI must start with the Temporal service absent.
- **12** binds multi-repo approval to a versioned manifest, dependency order and exact revisions. Exercise atomic-mode refusal, second-member conflict, lost reply, restart and independently approved reverse-order compensation.
- **I3** registers per-run backend selection, version pins, change-group submission, reservation, approval and recovery in hosted/CLI entry points. Replay pre-Phase-5 history on the local interpreter.
- **13/R3** deliver and audit the enterprise matrix below. Run local NATS, Temporal and Postgres fixtures serially. Lead runs `bun run spikes/enterprise/scripts/qualify.ts` on the release candidate against provisioned cells and approved test tenants. It must record each enabled capability's versions, observations, skips, cleanup and pass/fail separately. A skipped live gate leaves that capability disabled.

## 5. Phase 5 exit criteria & release milestones

| Gate | Evidence required on the reviewed candidate |
| --- | --- |
| Foundations | Duplicate delivery across transports yields one receipt. Cross-tenant subscribe/SCIM operations are denied. CNI denies external egress and forked disks diverge. Foreign-region store, key, queue and worker receive zero calls during a home-cell outage. |
| Collaboration and identity | Both forges recover an ambiguous write. Jira converges after retry. Forwarded Teams cards cannot approve. Deprovisioning closes sessions, suppresses push delivery and invalidates delegated MCP access. |
| Execution | macOS and Windows qualification passes on real hosts. Withdraw a model during a stream, measure time to deny new calls and close active streams, then recover a partitioned worker with no accepted stale report. |
| Coordination | Local/Temporal parity and replay pass across the supported version boundary. Crash the coordinator after the first repo lands and before receipt delivery. Recover the landed SHA and stop or compensate the group with an auditable outcome. |
| Release | Independent review records dispositions, candidate SHA and residuals. Lead runs both runtimes and serial live tests, restores a cell backup under the same residency constraints, and runs solo and peer smoke tests with enterprise services absent. |

## 6. Open owner decisions & integration notes

Confirm the supported jurisdictions, enterprise test tenants, native host images, Kubernetes CNI/CSI/runtime combinations and outage/withdrawal targets before enabling the corresponding capability. Record those choices and the qualification evidence in the release review. Lead owns shared contract edits, ADR index registration, wave integration and all live provider calls. Every commit is DCO signed (`git commit -s`).
