# Phase 4: Beyond code & earned autonomy

**Status:** Waves 0–2 merged into `main` (PR #32, PR #33, PR #34). Wave 3 (`P4-12`–`P4-16`) integrated and reviewed (`P4-R3` CONDITIONAL GO, `P4-R3C` GO at fixture level; `M1`/`M2` fixed). Engineering exit stays open on `meta.improve` inputless `mine` stage and `factory up` production wiring; production pilot exit remains OPEN per §5 and `docs/phase-4/exit.md`.

**Target:** Ten weeks. Ship five installable domain packs, evidence-based autonomy and a human-approved configuration improvement workflow.

**Prerequisite:** Phase 3 restricted artifact/context role checks, team-scoped storage, brokered effects, durable approval channels and the populated ledger review-time field. Verify these through their normal entry points before a pilot. [Architecture §§4 and 9](../architecture-plan.md) · [ADR-0026](../decisions/0026-phase-4-domains-and-autonomy.md) · [Phase 3 board](../phase-3/plan.md) · [Mobile board](../mobile/plan.md)

## 1. Scope & architectural guardrails

| Current seam | Phase 4 acceptance condition | Owner |
| --- | --- | --- |
| Compiler rejects loop, wait and spawn inputs. Stage schemas already describe their shapes. | Compile the worked Perf and incident workflows, recover after every boundary, enforce caps and role checks on restart. | 01, 02 |
| Gate and verifier contracts currently center on a change, evidence sink and isolated checkout. VerifyPullRequest is a public entry point. | Existing PR callers still pass. Domain gates can read a scoped typed artifact. Fresh benchmark proofs bypass all result caches. | 01, 03, 04 |
| Template mode reaches approval decisions today and the sample bit is constant. | Old and new templates use authoritative earned state. Both switches fence in-flight work, and high-risk actions always go to humans. | 05, 10 |
| Ledger already stores humanReviewMs. Judge dispositions and human approvals exist. | Match independent outcomes to the reviewed hash. Offline reports include missing data, review time and cohort coverage. | 06, 11, 14 |
| Examples for Perf, SRE, DevOps and meta are specifications. | Install packs through the config installer and dispatch via the coordinator. Exercise a normal failure, restart and authorized outcome in integration. | 07–09, 12–16 |

## 2. Subagent assignment & vendor split

Each numbered builder PR runs in its own worktree from the latest accepted dependency. Table keys below denote the **exact** assignments. Each reviewer receives the combined wave diff plus unresolved findings. The lead coordinates, registers shared integrations, regenerates the lock, runs serial integration, and controls merges. Task agents sign off commits and report SHAs without pushing or merging.

| Key | Provider / model | Effort | PRs |
| --- | --- | --- | --- |
| A | `codex` / `gpt-6.2-astra` | high | D26, 01–06, 08–10, 14, 16 |
| S | `codex` / `gpt-6.2-sol` | high | 07, 11–13, 15 |
| O | `claudeAgent` / `claude-opus-5-5` | high | R0 design, R1 primitives/security, R2 authority, R3 release |
| C | `claudeAgent` / `claude-sonnet-5-5` | high | R2C domain evidence/calibration, R3C operator UX |

Use only the assigned models. If unavailable, report the affected gate to the lead. Builders resolve findings in their own lane. A fresh reviewer from the assigned vendor rechecks the corrected diff. Release a wave only after blocking findings close and its integrated verification passes.

## 3. PR dependency graph & wave schedule

Arrows are merge prerequisites. Each review reads the integrated heads of its incoming PRs. The contract checkpoint precedes all parallel Wave 1 builds. Wave 2 and Wave 3 each have two independent review lanes. Phase 5 Wave 1 runs in parallel with Phase 4 Wave 1. Phase 5 Wave 2 follows Phase 4 Wave 2 and reuses P4-01’s fence/generation and kill-switch interfaces. See [ADR-0027, Phase 5 Scale & Enterprise](../decisions/0027-phase-5-scale-and-enterprise.md).

```mermaid
flowchart TD
    D26["D26 · ADR and plan"] --> R0["R0 · design review"]
    R0 --> C01["01 · shared contracts"]
    C01 --> P02a["02a · loop and dispatch"] --> P02b["02b · wait and calendar"] --> P02c["02c · spawn and CEL"]
    C01 --> P03["03 · bench runner"]
    C01 --> P04["04 · Perf gates"]
    C01 --> P05["05 · autonomy state"]
    C01 --> P06["06 · replay core"]
    P02c & P03 & P04 & P05 & P06 --> R1["R1 · foundations"]
    R1 --> P07["07 · Perf"]
    R1 --> P08["08 · SRE"]
    R1 --> P09["09 · DevOps"]
    R1 --> P10a["10a · approval decision"]
    R1 --> P10b["10b · broker and switches"]
    R1 --> P11["11 · calibration"]
    P07 & P08 & P09 & P10a & P10b & P11 --> R2["R2 · authority review"]
    P07 & P08 & P09 & P10a & P10b & P11 --> R2C["R2C · evidence review"]
    R2 & R2C --> W3["Wave 3 admission"]
    W3 --> P12["12 · PM"]
    W3 --> P13["13 · Design"]
    W3 --> P14["14 · meta.improve"]
    W3 --> P15["15 · web and CLI"]
    P12 & P13 & P14 & P15 --> P16["16 · cross-pack E2E"]
    P16 --> R3["R3 · release review"]
    P16 --> R3C["R3C · operator review"]
```

## 4. Detailed PR breakdown

**Verification convention.** From repo root use Bun ≥1.4.5. In each shell run the following setup. Define `pair` exactly as below. Each table entry is an executable command in that shell, including paths to acceptance tests the corresponding PR must deliver. A passing pair requires test discovery and success on both runtimes. Every build also runs `DOCKER_HOST=unix:///tmp/sf-no-docker.sock bun run check`. The lead repeats `bun run check` with Docker available, one integrated wave at a time. Use recorded providers, test credentials and ephemeral ports. Keep task Docker resources under `sf-p4-<task>-*` and tear them down.

```sh
source ~/.nvm/nvm.sh && nvm use && bun install --frozen-lockfile
pair() { bun run test "$@" && bun test "$@"; }
```

**File ownership.** Paths below are repository-relative. A test named in a verify command belongs to that row. Pack directories contain installer manifests, pinned workflows, profiles, gates and versioned artifact schemas. Runtime directories contain pack-specific implementations. For every wave, only the lead edits root config, lockfile and shared registration/composition roots outside the listed lanes, including CLI bootstrap, pack/evaluator registries and package exports. Wire them on the integrated head **before** review and run the wave checks there. Declare required exports, dependencies and registrars in the builder handoff. PR 01 alone owns shared contracts and generated mirrors. Later discoveries return to that owner in a serial amendment before dependent work continues. Never hand-merge the lock.

Before Wave 1 starts, the lead scaffolds `packages/evals/package.json`, updates `action/runner/Dockerfile.agent.dockerignore` to include the manifest in the dependency layer, regenerates `bun.lock` and verifies a frozen install. Builders declaring new dependencies may run a non-frozen install locally. The lead regenerates the integrated lock.

The lead owns `packages/workflow/src/compile.ts` wiring for the serial 02a–02c compiler contributions, enforcement of the P4-01 floors after overlay resolution, and the compile-time refusal of autonomy on `meta.improve`. Integrate each compiler contribution before its successor starts. Pack builders use public workspace exports from tests in the consuming package. Keep workflow independent of effectors.

### Wave 0 — Architecture decision & design review (week 1)

| PR / branch | Owner and exclusive files | Deliverable and gate | Verify |
| --- | --- | --- | --- |
| P4-D26 · `phase-4/pr-00-adr-and-plan-r1` | A · this board and `docs/decisions/0026-phase-4-domains-and-autonomy.md` | Decide execution semantics, pack trust boundaries, authority revocation and rollout. | `bun run lint && bun run workspace-imports:check` |
| P4-R0 · `phase-4/review-00-design` | O · `docs/reviews/p4-r0-design.md` | Check schema inventory, legacy auto behavior, kill-after-queue race, evidence eligibility and disjoint lanes. Record finding, owner, resolution and go/no-go. | `test -s docs/reviews/p4-r0-design.md && bun run lint && bun run workspace-imports:check` |

### Wave 1 — Contracts, engine primitives & evidence (weeks 2–4)

| PR / branch | Owner and exclusive files | Deliverable and acceptance test | Verify |
| --- | --- | --- | --- |
| P4-01 · `phase-4/pr-01-contracts` | A · `schemas/v1beta1/`, generated editor schema copies, `packages/contracts/`, shared `packages/{workflow,gates,verify}/src/contract.ts`, schema event examples and contract fixtures | Freeze required loop iteration bound (compile-only refusal of missing `max_iterations` per ADR-0009) and the loop branch tuple for refs, sandbox, lease, reservation and blackboard, authenticated single-use override and version/time calendar evidence, team-policy calendar-protection floor mapping protected effect classes to required calendars (refusing templates missing the matching wait and enforcing dispatch recheck), redaction metadata for `shadowPrediction.wouldAutoApprove` on approver-readable event streams, typed child bindings, optional loop budget overrides, domain gate access, environment proof, audit/incident/switch/calibration events and operator API. Freeze the ADR’s full behavioral scope key, decision snapshot on both approval events, same-hash human fallback, broker fence, both switch generations and bench placement interface. Add ADR-0019 team floors to schemas and fixtures for `min_runs` (raise only), `human_agreement` comparator/value, maximum `reverts_14d`, zero false positives/high findings, positive minimum auto `audit_sample`, backlog age/count limits and mandatory `demote_on` (revert, incident, failed audit, policy tightening, audit backlog). Specify raise-or-refuse on compile after overlay and recheck in the earned-state reducer. Weak or missing effective settings keep `approve`. Generate types, validate legacy histories, new facts and unknown capability refusal. | `(cd packages/contracts && bun run gen:check) && pair packages/contracts/test` |
| P4-02a · `phase-4/pr-02a-loop` | A · `packages/workflow/src/` loop, fanout, placement, dispatch and reservation modules | Implement bounded loops, one fanout per loop body, per-iteration identity and retained refs. Route `runner: bench` gate dispatch through P4-01 exclusive-lease placement. Test two iterations, crash-after-iteration replay comparing binding hashes and effect keys, retries, proxy cap, missing bound, last-budget success and concurrent bench claims. | `pair packages/workflow/test/phase4-loop.test.ts` |
| P4-02b · `phase-4/pr-02b-wait` | A · `packages/workflow/src/` wait, timers, calendar and override handlers | Implement journal-ordered waits, failover clock clamp, check timers and single-use independent override. Bind read-only `calendar.in_window` to the journaled calendar version and time. Test crash-after-wake replay comparing binding hashes and effect keys, late delivery, clock regression, duplicate and wrong-effect override. | `pair packages/workflow/test/phase4-wait.test.ts` |
| P4-02c · `phase-4/pr-02c-spawn` | A · `packages/workflow/src/` spawn, typed input bindings and `packages/cel/` | Validate the whole list before creating children. Recover identical requests after restart. Reject invalid CEL, missing grants, unscanned and oversized handoffs. | `pair packages/workflow/test/phase4-spawn.test.ts` |
| P4-03 · `phase-4/pr-03-bench-runner` | A · `packages/verifier/src/bench/`, `packages/sandbox/src/bench/`, `examples/runners/bench.yaml` | Supply bench verifier provider with exclusive lease, observed CPU settings, idle release, canonical signed manifest. Fake two simultaneous workers and affinity drift. Stale evidence and expired leases fail. | `pair packages/verifier/test/phase4-bench-runner.test.ts` |
| P4-04 · `phase-4/pr-04-perf-gates` | A · `packages/verifier/src/perf/`, `packages/gates/src/` except shared contract | Implement differential oracle, A/A, paired bootstrap comparison and guard metrics against PR 01 interface. Fake provider suffices pre-integration. Compare golden PRNG vectors, interval endpoints and threshold decisions under both Node 24 and Bun using the ADR’s fixed-order rational statistics. Check reproducible intervals, oracle mismatch, noisy A/A, missing reps, holdout isolation and fresh-measurement override of cache reads/writes. | `pair packages/verifier/test/phase4-perf-gates.test.ts packages/gates/test/phase4-fresh.test.ts` |
| P4-05 · `phase-4/pr-05-autonomy-state` | A · `packages/ledger/src/` (Wave 1) | Build transactional scope/epoch projection and pure eligibility reducer. Recheck all team floors and use the full behavioral config digest. Test weak overlays, always-approve false positives, overdue and excess audit backlog, model/profile changes, agreement threshold boundaries, 14-day maturity, revert, audit, tightening, incident and high findings. Mixed-history replay and incremental fold must agree. Unknown or duplicated outcomes cannot earn credit. | `pair packages/ledger/test/phase4-autonomy.test.ts` |
| P4-06 · `phase-4/pr-06-replay` | A · `packages/evals/` | Implement pinned case manifests, exact-key candidate cassettes, replay and paired scores. Exercise missing candidate cassette, leakage, absent review duration and deterministic digest on a second runtime. | `pair packages/evals/test/phase4-replay.test.ts` |
| P4-R1 · `phase-4/review-01-foundations` | O · `docs/reviews/p4-r1-foundations.md` | On integrated head invoke installed gates with bench provider and compile/replay legacy and Phase 4 workflows. Close budget, timer, custody and unsupported-reader findings. | `test -s docs/reviews/p4-r1-foundations.md && bun run check` |

### Wave 2 — Operational packs, enforcement & judge calibration (weeks 5–7)

| PR / branch | Owner and exclusive files | Deliverable and acceptance test | Verify |
| --- | --- | --- | --- |
| P4-07 · `phase-4/pr-07-perf-pack` | S · `packs/perf/`, `examples/workflows/perf.optimize.yaml` | Install approved yardstick → A/A → capped search → fresh confirm → review → verify_live. Test a genuine winner, selection-only false winner, no-op and competing confirm attempts on the same holdout version. Compare raw distributions and guard metrics on evidence card. | `pair packages/config/test/phase4-perf-pack.test.ts` |
| P4-08 · `phase-4/pr-08-sre-pack` | A · `packs/sre/`, `packages/effectors/src/sre/`, `packages/verifier/src/sre/`, `examples/workflows/sre.investigate.yaml` | Read-only investigation, citations_resolve, restricted evidence, dry-run and hash-bound runbook with 10m on-call escalation, SLO recovery and sanitized dev child. Test derivative hash approval by a source-authorized human, mandatory `secret_scan` and classification on child outputs including PR text. Missing/cross-team calls, revoked role and stale approval block. | `pair packages/effectors/test/phase4-sre-pack.test.ts` |
| P4-09 · `phase-4/pr-09-devops-pack` | A · `packs/devops/`, `packages/effectors/src/devops/`, `packages/broker/src/devops/`, `examples/workflows/devops.plan-apply.yaml` | Set the YAML window predicate to `until: "calendar.in_window"` from P4-02b. Handle an authenticated override as a separate fact. Keep the three-day timeout with expiry. Acceptance tests attach an emergency label, edit work-item fields and submit an agent claim outside the recorded window. Each must leave apply blocked. Test override scope, independence, quorum exclusion, expiry, alias collisions and reuse. Require two independent approvals for every apply. Run OPA, Checkov and Infracost on JSON derived from the saved binary. Bind both hashes. Test OPA denial of provisioners, external data and unpinned dependencies, hash substitution, lock/base drift, denied credential requests from the plan stage, account/workspace scope, provider-only egress and duplicate apply. Run only the saved plan. | `pair packages/effectors/test/phase4-devops-pack.test.ts packages/broker/test/phase4-apply-grant.test.ts` |
| P4-10a · `phase-4/pr-10a-autonomy-decisions` | A · `packages/workflow/src/` except shared contract (Wave 2), `packages/approvals/src/` | Supply the P4-01 decision snapshot, journal it on both approval events and replay without live projection reads. Persist the coordinator HMAC draw per lineage and enqueue sampled actions. Test hidden shadow predictions, legacy high risk and a revoked auto decision reopening one same-hash human request after restart. | `pair packages/workflow/test/phase4-autonomy-dispatch.test.ts` |
| P4-10b · `phase-4/pr-10b-autonomy-fence` | A · `packages/server/src/autonomy/`, `packages/broker/src/autonomy/` | Implement authenticated switches and compare the live fence to the recorded snapshot at serialized submission. Return a durable fenced outcome for 10a. Exercise kill after approval/lease, stale worker, policy change and failover. Lead tests same-hash fallback end to end with both PRs integrated. | `pair packages/server/test/phase4-autonomy-controls.test.ts packages/broker/test/phase4-autonomy-fence.test.ts` |
| P4-11 · `phase-4/pr-11-calibration` | S · `packages/judge/src/calibration/` | Join scoped judge scores to independent labels by artifact/rubric version. Queue ordinary samples and disputed cases, publish confusion counts, precision, recall, kappa and coverage. Exercise abstentions, single-class labels and missing denominator. | `pair packages/judge/test/phase4-calibration.test.ts` |
| P4-R2 · `phase-4/review-02-authority` | O · `docs/reviews/p4-r2-authority.md` | Trace credential mint to actual submission, in-flight switch/approval revocation and restricted evidence through all pack adapters. | `test -s docs/reviews/p4-r2-authority.md && bun run check` |
| P4-R2C · `phase-4/review-02-evidence` | C · `docs/reviews/p4-r2c-evidence.md` | Reproduce one Perf interval, one incident citation and one judge matrix from stored evidence. Verify role redaction on escalation. | `test -s docs/reviews/p4-r2c-evidence.md && pair packages/verifier/test/phase4-perf-gates.test.ts packages/effectors/test/phase4-sre-pack.test.ts packages/judge/test/phase4-calibration.test.ts` |

### Wave 3 — PM, Design, self-improvement, operator UI & exit (weeks 8–10)

| PR / branch | Owner and exclusive files | Deliverable and acceptance test | Verify |
| --- | --- | --- | --- |
| P4-12 · `phase-4/pr-12-pm-pack` | S · `packs/pm/`, `packages/effectors/src/pm/`, `packages/verifier/src/pm/` | Spec-to-issue-set gates, product + engineering approval, tracker issue creation and dev child linkage. Recover a partially created set exactly once, reject cycles and orphan requirements. | `pair packages/effectors/test/phase4-pm-pack.test.ts` |
| P4-13 · `phase-4/pr-13-design-pack` | S · `packs/design/`, `packages/effectors/src/design/`, `packages/verifier/src/design/` | Pin Figma branch, Storybook revision, visual baseline and renderer. Test changed pixels, new vs existing axe findings, token violations and baseline movement after review. | `pair packages/effectors/test/phase4-design-pack.test.ts` |
| P4-14 · `phase-4/pr-14-meta-improve` | A · `packs/meta/`, `packages/evals/src/meta/`, `examples/workflows/meta.improve.yaml` | Implement the `no_loosening` evaluator in `packages/evals/src/meta/` for lead registration. Test restricted-source exclusion, hard path allowlist, tool/egress widening and provider/residency changes. Ship all three proposal types, sealed fresh replay, mandatory factory CODEOWNERS decision, monitored rollout and revert proposal. Attempt to modify the eval set, skip a gate or self-merge with a promoted template. All must fail. | `pair packages/effectors/test/phase4-meta-improve.test.ts` |
| P4-15 · `phase-4/pr-15-operator-ui` | S · `apps/web/src/`, `packages/cli/src/phase4/`, `packages/sdk/src/phase4/`, `packages/server/src/phase4-views/` | Web and CLI expose workflow evidence, shadow counts, audit inbox, judge calibration, replay comparison, promotion eligibility, demotion and both kill switches. Use server authorization, show active generation and applied receipt. Test stale policy, cross-team access, expired authority and missing data via normal commands/routes. | `pair apps/web/test/phase4-operator.test.ts packages/cli/test/phase4-commands.test.ts && bun run web:build` |
| P4-16 · `phase-4/pr-16-cross-pack-e2e` | A · `packages/cli/test/phase4-e2e/`, `docs/phase-4/exit.md` | Start factory with recorded adapters, install all packs through CLI, submit through intake, drive approvals via API. Link PM/SRE to dev children, exercise DevOps JIT, Perf fresh confirm, Design publication, meta proposal and rejected auto-merge. Restart mid-wait and mid-effect, kill active auto runs, replay final journal and compare bindings, effects and audit queue. Record pilot evidence separately. | `pair packages/cli/test/phase4-e2e` |
| P4-R3 · `phase-4/review-03-release` | O · `docs/reviews/p4-r3-release.md` | Review integrated cross-pack trust boundaries, mixed history, recovery, rollback and live exit evidence. Give separate engineering and pilot decisions. | `test -s docs/reviews/p4-r3-release.md && pair packages/cli/test/phase4-e2e && bun run check` |
| P4-R3C · `phase-4/review-03-operator` | C · `docs/reviews/p4-r3c-operator.md` | Reproduce an operator stopping an active workflow, verify receipts and least-privilege evidence from CLI and web. | `test -s docs/reviews/p4-r3c-operator.md && pair apps/web/test/phase4-operator.test.ts packages/cli/test/phase4-commands.test.ts && bun run web:build` |

## 5. Milestones & Phase 4 exit criteria

- **Week 1:** R0 closes design blockers and accepts the contract inventory. Record design revisions in D26.
- **Week 4:** R1 accepts mixed-history replay, bounded control flow, verifier isolation and deterministic scoring. The lead records integration SHA, commands, runtimes and results.
- **Week 7:** Both Wave 2 reviews close on one integrated SHA. With owner authorization, test real hardware attestation, escalation delivery and brokered submission against a disposable environment before admitting operational pilot effects.
- **Week 10 engineering:** Both Wave 3 reviews close. Run full serial verification and document failures, open risks and the kill/rollback drill in the exit report.
- **Production exit:** Show one non-code workflow operating at three or more teams. Show one design partner's task class promoted to auto, with qualifying cohort, policy digest, approval/effect hashes, sampled-review evidence and a witnessed switch drill. Record only consented, redacted references. Keep pilot exit open until those observations exist.

## 6. Open owner decisions

Select the pilot teams, first auto-eligible action, audit owners, benchmark host and protected holdout custodian. Pin promotion thresholds, audit rate and replay coverage/tolerances before collecting qualification evidence. These decisions gate live enablement. Fixture implementation can proceed after R0.

## Integration notes (lead)

P4-08 hands the lead the escalation trigger, opaque payload and evidence access rules. In Wave 2 the lead wires 10-minute SRE escalation in `packages/notify` and role-gated inbox cards in server projections, with revoked-role and redaction tests before R2. P4-15 consumes these projections. P4-14 hands the lead the `no_loosening` registrar for integrated replay and pack tests before R3.

### Wave 2 review deferrals and Wave 3 ownership gates (`P4-R2`, `P4-R2C`, `P4-R2Cr2`)

- **Wave 2 exit status:** `P4-R2r` (**GO** at `da69c3f0`, `claude-opus-5-5`) and `P4-R2Cr2` (**GO** at `fc01e38b`, `claude-sonnet-5-5`).
- **P4-16 (Cross-pack E2E & production composition root) + Lead before enabling live packs:**
  - **`P4-R2C M1` & `N2` (Production typed-artifact runner & pack composition):** Implement `runArtifact` on `createGatePassRunner` (`packages/verify/src/gate-runner.ts`), enable `sre/*_v1` JSON outputs in `packages/agent-stage/src/outputs.ts`, build dynamic per-pass `PerfPlan` instances from approved `bench_spec` artifacts, and wire `buildEvaluators({ domains })`, `benchPlacement`, `gatePassInputs`, and `createRunbookEffector` / `createTerraformApplyEffector` into `packages/cli` (`factory up`). Until wired, all unconfigured paths fail closed.
  - **`P4-R2C H2` (Production `verify_live` observer for non-git effects):** Extend `packages/cli/src/up-reviews.ts` to route non-git `verify_live` subjects (`slo_recovered`) to `sloRecoveryCheck` rather than GitHub commit check-runs.
  - **`P4-R2 M1` (Restricted-child branch & integrator pushes, deny-by-default effectors):** Do NOT wire `handoffs` in any production composition root until restricted runs also gate agent-stage `pushRef` and fanout `BranchIntegrator` pushes, and `packages/workflow/src/restricted-publication.ts` switches from prefix-matching to deny-by-default for non-internal effectors (covering `bitbucket.*`, `linear.*`, etc.) plus audit-event recording of the authorizing `ReleaseDecision`.
  - **`P4-R2Cr2 R1` (Global event stream filtering for restricted work items):** Extend `restrictedEvent` (`packages/server/src/projection.ts`) so `work_item.created` (and intake/work-item events) for SRE or restricted-run work items are filtered from `GET /api/v0/events` for viewers without `read_restricted`, with a dual-runtime regression test before enabling live SRE intake.
  - **`P4-R2Cr2 R2` (10-minute on-call escalation trigger):** Wire `onCallEscalation` and `routeOnCallEscalation` into the production notification/outbox loop before enabling live SRE intake.
- **P4-15 (Operator UI & CLI):** Wire `AppOptions.autonomy`, `createAutonomyControls`, `createBrokerSubmissionFence`, and `auditAdmission` into `factory up`, expose a role-checked HTTP/CLI/UI path backed by `resolveOpaqueRef` (`P4-R2Cr2 R2`) so recipients of opaque restricted notifications can open the underlying request, and execute ADR-0026's witnessed in-flight kill-switch drill before live auto-approval enablement.

Append actual wave SHA, resolved review references, exact checks, remaining owner gates and exit observations as each wave lands.
