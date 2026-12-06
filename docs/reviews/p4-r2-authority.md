# P4-R2 — Wave 2 authority review (credential, kill switch, restricted evidence)

| | |
|---|---|
| Reviewer | P4-R2, an independent reviewer from a different vendor than the implementers (Claude Opus 5.5) |
| Reviewed commit | `f26b68e85aff8c28e158e32450f01c548ef9f493` (`phase-4/wave-2`, which merges P4-07, P4-08, P4-09, P4-10a, P4-10b and P4-11 with the lead's Wave 2 wiring and PR #33) |
| Baseline | `main` at `8dd17985` |
| References | `docs/decisions/0026-phase-4-domains-and-autonomy.md`, `docs/phase-4/plan.md` §4 Wave 2 (P4-07..P4-11, P4-R2) |
| Branch | `phase-4/review-02-authority` (this report is the only change) |

## Verdict

**GO with conditions.** I found no Blocker or High defect. Every trust boundary in scope fails closed at this commit.

- The DevOps credential path checks authority twice: before it mints the 60 s grant and again after. It binds the saved binary, the derived JSON, the account/workspace/base/state/locks, the gate receipts, the calendar/override facts and two independent votes. A conditional, distinct Security vote is required for IAM changes.
- The autonomy fence compares the recorded snapshot with the live projection under the authority writer lock. When they differ, it produces `effect.fenced` with no effector call and reopens exactly one approval for the same hash.
- Restricted SRE inputs cannot reach a child run unless a `HandoffAuthority` is configured.

Four Medium findings are conditions. Each must be closed before the matching capability is switched on in a real composition:

- **M1** before any composition root wires `handoffs` (the SRE → dev fix child).
- **M2** before an SRE pack is installed for a team with non-restricted members.
- **M3** and **M4** before any composition root wires `submissionFence` (auto dispatch).

None of these surfaces is wired in a shipped composition root today (see L8). The Low findings can be fixed alongside Wave 3.

## Commands run and results

The toolchain was Bun 1.4.5 and Node v24.22.3 (`source ~/.nvm/nvm.sh && nvm use`), with Docker hidden.

| Command | Result |
|---|---|
| `bun install --frozen-lockfile` | ok, 732 packages, lockfile unchanged |
| `DOCKER_HOST=unix:///tmp/sf-no-docker.sock npx vitest run <targets>` (Node 24) | **24 files, 259 tests passed** |
| `DOCKER_HOST=unix:///tmp/sf-no-docker.sock bun test <targets>` (Bun 1.4.5) | **259 pass, 0 fail, 5622 expect() calls** |
| `bun run lint` | exit 0 (warnings and infos only; the diagnostics Biome displayed are all outside Wave 2 files) |
| `bun run workspace-imports:check` | exit 0, "all imports respect package boundaries" |
| `bun run typecheck` | exit 0 (all six tsconfig projects) |
| Pack manifests: recomputed SHA-256 of every `packs/{perf,sre,devops}` entry against `pack.yaml` | 22/22 match. The `examples/workflows/{perf.optimize,sre.investigate,devops.plan-apply}.yaml` copies are byte-identical to the pack copies |
| `opa test packs/devops/...` | **not run**: neither `opa` nor `conftest` is installed, and CI does not run them (see L7) |
| `DOCKER_HOST=unix:///tmp/sf-no-docker.sock bun run check` | see "Full check" at the end |

`<targets>`:
`packages/config/test/phase4-perf-pack.test.ts packages/effectors/test/phase4-sre-pack.test.ts packages/verifier/src/sre/citations.test.ts packages/effectors/test/phase4-devops-pack.test.ts packages/broker/test/phase4-apply-grant.test.ts packages/workflow/test/phase4-autonomy-dispatch.test.ts packages/server/test/phase4-autonomy-controls.test.ts packages/broker/test/phase4-autonomy-fence.test.ts packages/judge/test/phase4-calibration.test.ts packages/server/test/phase4-w2-integration.test.ts packages/notify/test/routing.test.ts packages/approvals/test packages/workflow/test/policy-binding.test.ts packages/workflow/test/guards.test.ts`

## Trace summary (what holds)

### 1. Credential mint-to-submission (P4-09 DevOps, P4-08 SRE runbook)

The DevOps chain, from mint to submission, works as follows:

- **Plan stage.** `prepareTerraformPlan` runs a read-only capture with no credential. `check()` derives `terraform show -json` from the saved binary and runs the TypeScript floor (`inspectPlanFloor`). OPA/conftest, Checkov and Infracost each run on the derived JSON. Each receipt binds `binaryHash` and `jsonHash` (`packages/effectors/src/devops/policy.ts:143-178`).
- **Approval.** `two_person_plus_security` binds `plan` and keeps the default exclusions (`effectiveExclusions` → all, `packages/approvals/src/policies.ts:125-128`). A `calendar.in_window` wait follows, with `timeout: 3d` and `on_timeout: expire` (`packs/devops/workflows/devops.plan-apply.yaml:55-60`).
- **Apply effector.** It loads the manifest by the approved digest, then loads the binary by the manifest's `binary_hash`. It re-runs `verifySavedPlan` against both hashes and re-checks target drift. Only then does it call `broker.submit` (`packages/effectors/src/devops/index.ts:73-137`).
- **Broker `authorize`** (`packages/broker/src/devops/index.ts:91-193`) checks, in order:
  - the channel is `terraform.apply` and the stage is `apply` (a plan-stage identity is denied);
  - the plan hashes equal the intent hashes, and every target field equals the live value;
  - all three gate receipts are bound to the same three hashes;
  - the sandbox is default-deny, the transport is `https:443`, and every host is in the administrator-owned provider API list;
  - the window scope binds run, stage, branch, iteration and `planHash`;
  - an out-of-window apply requires an authenticated user override bound to run, plan, stage and calendar version, inside its expiry, with the configured role, from an actor outside the requester/contributor set;
  - the override actor is always excluded from the quorum;
  - at least 2 distinct platform people vote after alias deduplication by `person.id`, and `touchesIam !== false` requires a Security person distinct from two platform voters.
- **Grant handling.** An exclusive fsynced reservation precedes minting. The grant is scoped to account, workspace, hosts, transport and binary hash, and expires at `at + 60000`. Authority is checked again on fresh evidence after issuance. The single-use override claim is written exclusively before dispatch. Execution runs only `["terraform","apply","saved.tfplan"]` with the verified bytes. Revocation happens in `finally`, and a lost acknowledgement is resolved only by positive `confirmed()` (`:203-315`).

The SRE runbook chain refuses when any of these fail:

- `previewRunbook` hashes only the allowlisted plan fields and the observed `state_hash`/`current_replicas`. It enforces `1 ≤ replicas ≤ maxReplicas` and the pinned revision (`packages/effectors/src/sre/runbook.ts:40-75`).
- The effector refuses requests that carry an `authority` snapshot, so runbooks are always human-approved. Inside the broker callback it refuses unless the approval is still active and comes from an on-call user on the `web` channel who is independent and is not the requester, and the recomputed preview hash must equal the approved binding (`:120-156`).

### 2. Kill switch and approval revocation (P4-10a, P4-10b, lead bridge)

- **Snapshot journaling.** `open_approval` carries a schema-validated `DecisionAuthoritySnapshot`, which is journaled on both `approval.requested` and `approval.auto_approved` (`packages/workflow/src/decide/approvals.ts:237-243,309-350`). Auto approval requires:
  - `autonomy.mode === "auto"` and `snapshot.mode === "auto"`;
  - a clean shadow prediction after the local vetoes (`neverAuto`, advisory findings, policy, dispatch availability);
  - a durable `auditSample`.

  `neverAuto` rejects high-risk and unclassified work (`:74-75`). `effectStarted` reopens legacy auto approvals that lack `authority`, as well as auto approvals on high-risk work (`packages/workflow/src/decide/effects.ts:138-147`).
- **Blinding.** `approverRunEvent` / `approverApprovalPayload` drop `authority` and the legacy `wouldAutoApprove` from approver-visible run events and SSE (`packages/contracts/src/domain.ts:74-94`, used at `packages/server/src/app.ts:627,685` and `sse.ts:179`). The `run.status_changed.detail` "Autonomy would have approved…" hint is gone (`approvals.ts:358-361`).
- **Audit draw.** The draw is the first 64 bits of `HMAC-SHA256(key, canonical([1, tenant, team, lineage]))`. The writer retains the first durable draw per lineage. The threshold is `rate × 2^64`, computed exactly with BigInt from the decimal string, and compared unsigned (`packages/workflow/src/audit-sampling.ts:26-50`). `rate = 1` selects every draw.
- **Fence.**
  - `createAutonomySubmissionAuthority` re-reads the journaled `approval.auto_approved` / `effect.requested` by id under `underAuthority`, checks the authority-node lineage, deep-compares bindings and authority, and resolves live risk (`packages/server/src/autonomy/submission.ts:56-148`).
  - `readScope` refuses a projection that lags any writer head (`domain.ts:147-150`).
  - The broker fence requires `live.eligible`, both switches clear, `authority` deep-equal to `live.fence`, a clean shadow prediction, an action and risk tier that still match, and an exact binding set. Otherwise it returns `effect.fenced` before `accept` (`packages/broker/src/autonomy/index.ts:126-152`).
  - `effectResult` accepts a fenced fallback only for the outstanding satisfied auto grant, the same `artifactHash`, and a fresh `humanApprovalId`. It emits `effect.fenced` and restarts the approval stage once (`effects.ts:225-262`).
  - `openApproval` reopens with the revoked policy and its exact `bindsTo`, under the deterministic `humanApprovalId` and with no snapshot, so the reopened approval cannot auto-approve (`approvals.ts:208-243`).
  - The end-to-end test fires the switch after auto approval and before submission. It shows 0 effector calls, 1 `effect.fenced`, and 1 same-hash human approval, which leads to exactly 1 execution after a human approves (`packages/server/test/phase4-w2-integration.test.ts:406-749`).
- **Switch separation.** Team (workflow) switches require `admin` with the operator's `tenantId`/`teamId` equal to the target's. Global switches require `admin` plus a separate `factoryOperator` grant, which defaults to `false` in team mode (`packages/server/src/autonomy/controls.ts:34-46`, `packages/server/src/app.ts:980-1026`). The operator is re-resolved from the live directory (active user, current roles, valid owner session). Every switch change runs `demote()` in the ledger projection, which starts a new epoch at `approve` (`packages/ledger/src/autonomy.ts:37-58`), so clearing a switch requires requalification as ADR-0026 §4 says.
- **Serialization.** The `accept` capability is single-use, closed when the writer callback exits, and its promise is awaited in `finally`, so the writer lock cannot be released before acceptance settles (`submission.ts:117-147`). `settleOnce` serializes outcomes per key in an independent broker store and reconciles every non-original ticket (`packages/broker/src/autonomy/journal.ts:18-46`).

### 3. Restricted evidence and child handoff (P4-08, lead server/notify)

- `sre.investigate` marks `hypotheses`, `mitigation_plan` and `reproduction` as restricted. The `sanitize` stage has the hard-mandatory `secret_scan`, which re-hashes the bytes and runs gitleaks on them (`packages/verifier/src/sre/scan.ts`). `release` requires a `team:sre` human with default exclusions. `buildDevHandoff` requires a sanitization approval, the expected source hash and `restricted` classification (`packages/effectors/src/sre/handoff.ts:21-41`). The engine refuses any restricted spawn without typed handoffs, and `authorizeSpawnInputs` fails closed without a `HandoffAuthority` (`packages/workflow/src/decide/spawn.ts:148-150`, `packages/workflow/src/spawn-inputs.ts:157-164`). Every artifact a restricted child produces inherits `restricted` (`spawnOutputSensitivity`).
- `citations_resolve` requires every claim to cite recorded read-only calls from the allowlisted tools, in the same tenant, team and incident, under a current retained grant (`packages/verifier/src/sre/index.ts:84-124`). A revoked role, a missing citation or a cross-team citation each fail.
- Notifications carry ids only. The on-call reference is a digest with no incident fields (`packages/effectors/src/sre/monitor.ts:32-41`, `packages/notify/src/routing.ts:61-89`).

### 4. Perf pack isolation (P4-07)

The pack bounds the search loop at 6 iterations × width 6 and keeps 3. The yardstick binds both `bench_spec` and `yardstick_change`, and A/A noise is checked on the yardstick. `protected_paths` covers `bench/**` and `tests/oracle/**`. The `bench` runner has no egress, is exclusive, pins CPUs and isolates in a VM. Search gates read `inputs: public`. The confirm stage runs `differential_test_holdout` and `bench_compare` with `inputs: holdout` and `fresh_measurements: true` on `candidate`, with `on_fail: no_op` (`packs/perf/workflows/perf.optimize.yaml`). The config test covers a winner, a selection-only false winner, a no-op, and competing confirms on one holdout version.

### 5. Judge calibration (P4-11), light pass

`recordCalibration` refuses mixed series. It binds the cohort digest to the series, the cohort and the sorted canonical cases. It returns `undefined_denominator` instead of a number for empty denominators, and computes kappa in BigInt (`packages/judge/src/calibration/*.ts`). Calibration is outside this review's authority scope, and I found nothing there.

## Findings

Severity scale: **Blocker** means authority can be bypassed now. **High** means a reachable authority or confidentiality break in the integrated branch. **Medium** means a defect that becomes reachable when a planned composition is wired, or a durable-state or availability break on the authority path. **Low** means hardening, observability or consistency.

### Blocker

None.

### High

None.

### Medium

#### M1. The restricted-child output rule is not enforced at any output sink

- **Where:** `packages/effectors/src/sre/handoff.ts:54-107` (`childOutputClassification`, `authorizeChildOutput`) is called only from `packages/effectors/test/phase4-sre-pack.test.ts`. The one effect sink, `packages/workflow/src/scheduler.ts:379` (`effector.apply`), and the forge effectors (`packages/effectors/src/pulls.ts`, `github.ts`, …) never check artifact or run classification. `packs/sre/workflows/web.issue-to-pr.v1.yaml` only `extends: dev.issue-to-pr@1`, so the child inherits the normal branch push, PR open and merge path.
- **Scenario:** Suppose a composition root passes `handoffs` to `workflowEngine`, which an SRE pack needs before it can do anything useful. Then the parent spawns `web.issue-to-pr@1` with the approved sanitized reproduction. The child agent reads it, writes code, a PR title/body and commit messages derived from restricted incident data, and the forge effectors publish them to the repository audience. No human declassification bound to those bytes and that destination is ever required. ADR-0026 says: "Children and all outputs, including forge-visible PR text, inherit source classification. Publication to a broader audience requires explicit declassification." The child's artifacts are correctly classified `restricted` in the journal, but nothing reads that classification at publication.
- **Why Medium, not High:** no shipped composition root passes `handoffs` (L8), and without it `authorizeSpawnInputs` refuses every restricted handoff (`spawn-inputs.ts:157-164`, `engine.ts:688`). The leak is latent.
- **Fix:**
  - Enforce the rule in the engine instead of relying on each adapter. In `effectStarted` and the scheduler's `apply`, refuse any externally visible effect (forge push, PR open/comment, merge, Slack) when the run has restricted inputs (`spawnOutputSensitivity(m.s.inputs) === "restricted"`) or the effect's input artifact is restricted. Allow it only with a journaled `ReleaseDecision` whose `outputHash` covers every published byte (diff, PR title/body, commit messages) and whose `destination` names the sink.
  - Route the forge effectors through `authorizeChildOutput`.
  - Add an integration test: spawn a restricted child, show the PR open is refused, then show it succeeds after a source-authorized human declassifies those exact bytes for that exact destination.

#### M2. Restricted gating is per-surface; the inbox filter can be bypassed and does not cover every item kind

- **Where:** `packages/server/src/app.ts:696-725` (inbox), `app.ts:604-611` (`GET /api/v0/runs`, no viewer filtering), `app.ts:612-686` (`GET /api/v0/runs/:id`: artifacts and events are filtered, but `workItem`, `detail` and `approvals` in the body are not).
- **Scenarios:**
  1. A team member without `read_restricted` cannot see `sre.investigate` cards in the inbox. The same member calls `GET /api/v0/runs` and sees every `sre.*` run with its `workItem` (the PagerDuty or Sentry incident title and link), its status `detail` (for example "Waiting for oncall_fast on mitigation_plan."), its risk tier and its approval stages. The inbox redaction the lead added exists to hide exactly these cards, and ADR-0026's SRE row says "Keep … derived sensitive context role-gated, including inbox cards."
  2. For restricted child runs (`web.issue-to-pr`, whose name does not start with `sre.`), only `approval` and `stale_approval` items are checked. `question` (agent-written question text), `blocked`, `returned`, `inconclusive` and `override_request` items pass through unfiltered. In those children the agent text is derived from the restricted reproduction.
  3. The `sre.` workflow-name prefix is a naming convention, not a classification. A team that installs the pack under another template name loses the whole-card filter.
- **Fix:** Gate on classification instead of names. Mark a run restricted when it has restricted inputs or any restricted artifact. Make the restricted check `restrictedRun(runId)` and apply it consistently to `GET /runs`, `GET /runs/:id` (body fields as well as events and artifacts), the inbox (every item kind) and SSE. For non-restricted viewers either drop the row or replace its title and detail with an opaque placeholder. Extend `phase4-w2-integration.test.ts` to cover the runs list, run detail and `question` items for a restricted child.

#### M3. The automatic submission path turns ambiguous outcomes into definitive failures and never falls back to a person

- **Where:** `packages/workflow/src/scheduler.ts:369-386`, `packages/server/src/autonomy/submission.ts:229-250`, `packages/broker/src/autonomy/index.ts:159-163`, `packages/broker/src/autonomy/journal.ts:24-45`, `packages/workflow/src/decide/effects.ts:395-412`.
- **Scenario A (ambiguous acceptance):**
  1. `accept()` reaches the provider, and the response is lost (network reset, process crash inside `withAuthority`).
  2. The broker deliberately rethrows (`attempted === true`) and leaves the journal row at `pending:<attempt>`, waiting for reconciliation.
  3. The scheduler's `catch` records `{ ok:false, code:"effector_threw", retryable:false }`.
  4. `unsettled()` treats this as settled: the code is not `OUTCOME_UNKNOWN`, it is not retryable, and it is the first try. The run records a definitive `effect.failed`.

  A human who then re-runs the work item, which creates a new run with a new idempotency key, can apply a mutation that already landed a second time. The broker's pending row is never reconciled. This contradicts ADR-0026 §5: "Work already accepted externally … requires reconciliation and an audit record of the external outcome."
- **Scenario B (missing binding):** The bridge or broker returns `human_required` / `missing_authority_or_binding`, for example because the journaled approval or effect could not be found. The scheduler turns it into a non-retryable failure (`:376`) instead of the fenced same-hash human fallback. The result is safe, since nothing is mutated, but the run fails where ADR-0026 asks it to reopen a human approval.
- **Fix:**
  - In the auto branch, map a throw after acceptance to `{ ok:false, error:{ code: OUTCOME_UNKNOWN }, retryable:true }` so that `unsettled()` schedules reconciliation through `settleOnce`, which reconciles every non-original ticket.
  - Map `human_required` to a `FencedHumanFallback` (`reason: "missing_authority_or_binding"`) so the same-hash human approval opens.
  - Add tests for a lost response after `accept` and for a missing approval event.

#### M4. Effect acceptance runs inside the coordinator writer lock with no deadline, and blocks the kill switch itself

- **Where:** `packages/server/src/autonomy/submission.ts:63,117-147` (`controls.withScope` → `writer.underAuthority` = `engine.retentionTransaction`, with `accept` awaited before the lock is released). The lead's integration wiring invokes the real effector inside `accept` with `new AbortController().signal`, which never aborts (`packages/server/test/phase4-w2-integration.test.ts:575-589`). The port's contract asks only that "the adapter accepts the pinned inputs before this transaction returns".
- **Scenario:** An auto-approved effect's provider call hangs or is slow (a GitHub or cloud API stall). Every coordinator write waits behind the store lock: approvals, worker heartbeats, gate results, and `setSwitch`, which goes through `writer.handle`. An operator who sees the incident cannot record the kill switch until the hung call returns. Other queued automatic submissions are fenced correctly once the switch finally lands, but the factory is unavailable in the meantime.
- **Fix:**
  - State in the port contract that `accept` must be a bounded, durable handoff (record the pinned request in the effector's own intake or outbox and return its receipt). It must not perform the external call.
  - Enforce the bound in `createAutonomySubmissionAuthority` with a deadline, for example `AbortSignal.timeout`, passed to `current.accept`. On timeout, treat the outcome as `OUTCOME_UNKNOWN` (see M3).
  - Change the integration test to perform the external call after the authority transaction, and add a test with a hanging `accept` that shows `setSwitch` still completes.

### Low

#### L1. The bridge derives the "primary input" from the artifact hash, so the broker's primary-binding check can never fail

`createBrokerSubmissionFence` sets `inputName` to the name of whichever binding has `hash === request.artifactHash` (`packages/server/src/autonomy/submission.ts:202-220`). The broker then looks up `primary` by that name and checks `effect.artifactHash === primary.hash` (`packages/broker/src/autonomy/index.ts:86,126`), which is true by construction. `AutoEffect.inputName` is documented as "the primary effect input as compiled". Other checks still cover this: `accept` requires exact `bindsTo` equality and requires `e.artifactHash` to be in it (`submission.ts:130-136`). Still, an effect whose `artifactHash` matches a secondary binding would not show up as `binding_changed`. **Fix:** take `inputName` from the compiled effect stage's `input` (on the journaled `effect.requested` or the pinned config).

#### L2. The bridge scans the whole journal on every automatic submission

`ports.store.transaction((tx) => tx.history())` reads every event and then filters by stream (`submission.ts:178-180`). Cost grows with total journal size on the hot path, and the read happens outside the authority lock. That is safe, because `withAuthority` re-reads by id, but it is wasteful. **Fix:** record `approvalEventId` and `effectEventId` on the run view (or index them by stream) and read them by id.

#### L3. The inbox restricted checks fail open when the classifier port is absent, and the restricted branch skips the post-check

`source.restrictedBlob?.(hash)` gives `undefined` when the port is absent, and `undefined` is treated as not restricted (`app.ts:705,712-713`). The blob route uses `?? true`, which fails closed (`app.ts:931`). The non-restricted branch re-checks only that the caller is still authenticated (`app.ts:720-721`). The restricted branch has no post-read check of `restricted` at all, unlike the run detail and blob routes. **Fix:** use `?? true`, and re-check `viewerRights(...).restricted` after the read on both branches.

#### L4. The 10-minute SRE escalation helpers have no caller, and the opaque reference can be linked to a run

- `onCallEscalation` (`packages/effectors/src/sre/monitor.ts:7`) and `routeOnCallEscalation` (`packages/notify/src/routing.ts:61`) have no production caller. Today escalation relies only on the generic approval `escalate_after: 10m` timer.
- `routeOnCallEscalation` puts `requestRef` in `Notification.runId` (`routing.ts:84`), which breaks run-based deep links and dedupe downstream.
- `requestRef` is an unkeyed SHA-256 of `[const, tenant, team, runId, approvalId]` (`monitor.ts:34-40`). `approvalId` is predictable from `runId`, so anyone who can list run ids (see M2) can link a notification to an incident run.

**Fix:** derive `requestRef` with an HMAC under a coordinator key (or as a random id stored server-side), give `Notification` a separate `ref` field, and wire both helpers into the approval timer and the notify transaction, with a revoked-role test.

#### L5. Operator demotion is attributed to the system, not the person who asked for it

`demote` journals `autonomy.demoted` with actor `{ kind: "system", component: "autonomy" }`. The human operator's id appears only inside the `evidenceId` JSON string (`packages/server/src/autonomy/controls.ts:62-65`, `domain.ts:81-105`). ADR-0026 §4 requires that stop/demote commands "record actor and reason". Switch changes do record the user actor correctly. **Fix:** record the authenticated user as an actor (or as a structured `operator` field in the payload) and keep `system` only for automatic demotions.

#### L6. The person who requested a Perf run can approve its yardstick

The `yardstick` approval excludes only `agent` (`packs/perf/workflows/perf.optimize.yaml:130-136`). `effectiveExclusions` adds only `agent` and `contributor` (`packages/approvals/src/policies.ts:125-128`). A requester who is also a codeowner can therefore approve the benchmark that every later speedup claim depends on. **Fix:** exclude `requester`, `run_initiator` and `last_pusher`, as the `one` policy already does.

#### L7. The DevOps OPA floor is never executed in this repo

`packs/devops/skills/devops/floor.rego` and `packs/devops/test/floor_test.rego` are run by nothing: `bun run check` doesn't, CI (`scripts/ci`, `.github`) doesn't, and neither tool is installed here. The live gate runs conftest on this rego, while the TypeScript `inspectPlanFloor` mirrors it only approximately:

- the TypeScript side checks `provider_config_key`, which the rego does not;
- the TypeScript side keeps trailing whitespace in `version_constraint` (`policy.ts:24`), while the rego trims it (`floor.rego:36`).

Because `check()` requires both to pass, the effective policy is their intersection. Still, nothing tests the rego half. **Fix:** add a pinned `opa test packs/devops` step to CI, or evaluate the rego in a test through an OPA Wasm build.

#### L8. The autonomy and handoff compositions are not wired in any production composition root

`createAutonomyControls`, `createBrokerSubmissionFence`, `auditAdmission`, `authoritySnapshot`, `autonomyProjections`, `handoffs`, `createApplyGrantBroker`, `createRunbookEffector` and `createTerraformApplyEffector` appear only in tests. `AppOptions.autonomy` is never supplied. So at this commit:

- automatic approval cannot activate, because `auditSample` is absent and the snapshot is absent;
- the kill-switch routes are not mounted;
- restricted spawns are refused.

All of this fails closed. ADR-0026's condition "Enable auto … only after … a witnessed in-flight kill-switch drill" still applies when they are wired. Close M1-M4 before that.

## What I could not verify

- **Live cloud, Kubernetes or forge execution.** I did not test real `terraform apply`, provider-enforced grant scoping, TTL, revocation or `confirmed()` reconciliation semantics. The `ApplyGrantOptions` (`observe`, `issue`, `revoke`, `confirmed`) and `RunbookBroker.withSubmission` (durable request-key reconciliation, the scoped grant, the version-pinned scale) are ports with fixture implementations only.
- **Sandbox egress enforcement** (provider-only hosts, `https:443`) and the `infra-tools` and `bench` runner isolation (VM, CPU pinning, no egress). Only the declared configuration was checked.
- **OPA, Checkov, Infracost and gitleaks binaries.** I did not run them. `floor_test.rego` was not executed (L7).
- **Real notification delivery** (mobile/Slack) and timing of the 10-minute escalation.
- **Physical performance results** (A/A noise, holdout speedups). Only fixture distributions were exercised.
- **Coordinator failover with a real second writer and a real independent broker store** for `settleOnce`. The tests use in-process stores.
- **The trust properties of the production `observe()` evidence** (that approvals are current authenticated decisions, that `people` aliases come from the directory, and that `touchesIam` comes from site policy). The broker trusts this port by design.

## Required before enabling (conditions on GO)

1. **M1** before any composition passes `handoffs` (the SRE dev-fix child).
2. **M2** before the SRE pack is installed for a team with any member who lacks `read_restricted`.
3. **M3** and **M4** before any composition passes `submissionFence` (automatic dispatch).
4. Run ADR-0026's witnessed in-flight kill-switch drill after M4 is fixed.

## Full check

`DOCKER_HOST=unix:///tmp/sf-no-docker.sock bun run check` at `f26b68e8` (Node v24.22.3 and Bun 1.4.5) exited 0:

- lint, workspace-imports, typecheck and `ui:check` passed.
- **Vitest (Node):** 612 files passed and 14 skipped; 6050 tests passed and 177 skipped.
- **`bun test`:** 6056 pass, 182 skip, **0 fail**, across 626 files.

The skips come from Docker being hidden and from the `factory-net` Go binary not being built.

---

## Recheck Addendum (`P4-R2r`, `claude-opus-5-5`, commit `da69c3f0`)

- **Verdict:** **GO** for Phase 4 Wave 2.
- **Closed:** `M2` (server restricted classification across spawn inputs, artifacts, SRE runs, and all inbox kinds), `M3` (scoped audit/submission enforcement), `M4` (bounded lock/submission deadline), `L3`, `L5` (`AutonomyDemotedEvent` allows `user` actor), and `L6`.
- **Tracked for Wave 3 (`P4-16` / Lead gate in `docs/phase-4/plan.md`):** `M1` residual (agent-stage `pushRef`, fanout `BranchIntegrator` pushes, and deny-by-default non-internal effector matching) must land before any production composition wires `handoffs`; `L4` further tightened in `fc01e38b`.
- **Checks:** Targeted 19 suites passed 334/334 on Node 24.22.3 and 334/334 on Bun 1.4.5.
