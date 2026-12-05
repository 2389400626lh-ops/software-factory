# P4-R0 Design Review — ADR-0026 & Phase 4 Plan

- **Reviewer:** `claude-opus-5-5` (cross-vendor design & security review)
- **Reviewed Commit:** `f08447969700f902bd7f57f5c3f3f8ec832c0fc8` (`phase-4/pr-00-adr-and-plan`)

**Verdict: REVISE.** The fixes are scoped to the ADR text, with no redesign. They have to land before P4-01, because P4-01 freezes the contracts these findings change.

Reviewed: commit `f0844796`, which changes only `docs/decisions/0026-phase-4-domains-and-autonomy.md` (ADR, 105 lines) and `docs/phase-4/plan.md` (plan, 131 lines). Checked against `compile.ts`, `decide/approvals.ts`, `spawn.ts`, `fanout.ts`, `replay.ts`, the v1beta1 stage, workflow-template, team-policy and events schemas, `examples/workflows/*.yaml`, the package manifests and the root scripts.

## Findings

### Blocker

**B1. Repository-written thresholds can grant `auto` with no ongoing human oversight.** ADR L60–61; `workflow-template.schema.json` AutonomyFields; `team-policy.schema.json` floors.
- The schema accepts `min_runs: 1` and `human_agreement: ">0"` (the pattern allows `>0` and `>=0`). It accepts any `reverts_14d` and `audit_sample: 0`. ADR L61 makes rate 0 legitimate ("Rates 0 and 1 select none and all").
- Team policy has floors for autonomy scope and `never_auto`, but none for `promote_when` or `audit_sample`. The overlay spec can also set `autonomy`.
- So a repository author whose team has shadow enabled can earn `auto` after one agreeing pair and then run with zero sampled audits. "Incomplete thresholds keep human approval" (L60) covers missing values only, not weak ones.
- **Fix:** add team-policy floors for:
  - `min_runs` (raised, never lowered)
  - the `human_agreement` comparator and value
  - a minimum `reverts_14d` bound
  - `audit_sample > 0` while in `auto`, with a minimum rate
  - mandatory `demote_on`
  
  Raise or refuse at compile, as ADR-0019 does, and check again where earned state is evaluated. Weak or missing values keep the scope at approve. P4-01 must put these in the contract.

### High

**H1. A fanout inside a loop reuses git refs across iterations.** ADR L35; `fanout.ts:41` (`factory/${runId}/${branch}`); `compile.ts:613–628`; `perf.optimize.yaml` (`search` loop around `generate` fanout).
- Branch refs, the reserved `b<n>` ids, the "one fanout per workflow" rule and the run-scoped blackboard carry no iteration number.
- Iteration 2 would push to the same `factory/<run>/b1` as iteration 1. That is either a non-fast-forward failure or an orphaned commit. Meanwhile `parents` and `search.best` may still bind to iteration 1's commit.
- L87 ("iteration identity survive through every keyed worker path") is too vague for P4-01 to freeze.
- **Fix:** name the identity explicitly: `gitBranch = factory/<run>/<loopId>/i<k>/b<n>`. Apply the same identity to sandbox and lease names, path reservations, blackboard scope (choose per-run or per-iteration and write it down), and kept-branch retention until `loop.completed`. Change the one-fanout rule to one fanout per loop body.

**H2. Earned authority reaches the decider as unrecorded state.** ADR L59–63; `decide/approvals.ts:223–300`.
- Today the decider reads `m.config.definition.spec.autonomy`, which is pinned config. The ADR replaces this with a cross-run projection but never says how the value enters a single run's journal.
- Without that, recovery or a re-decide can reach a different auto/human result than the original, and an audit cannot show which transition authorized an `approval.auto_approved`.
- **Fix:** pass an authority snapshot into the decision command the way `cmd.resolver` is passed today. It should carry: scope key, epoch, transition id and sequence, both switch generations, policy digest, mode, the shadow prediction and its vetoes. Journal it on `approval.requested` and `approval.auto_approved`. The effect boundary compares the live fence against that recorded snapshot.

**H3. Authority earned on one model or profile carries over after `meta.improve` changes it.** ADR L57 (scope unit) and L71.
- The scope key uses the template digest. `TemplatePin` hashes only the effective definition. Agents, profiles and per-stage models sit elsewhere in `RunConfig`.
- So an approved `meta.improve` model swap keeps `auto` that was earned on the old model.
- **Fix:** key authority on the behavioral config digest: template, agents, profiles, model and harness per stage, plus the gate and rubric versions the action reads. As a fallback, any applied config change to an auto-scoped workflow moves that scope to shadow under a new epoch. Context-only changes can be exempt if the ADR says so explicitly.

**H4. Change-window bypass through an issue label.** ADR L39, L51; `devops.plan-apply.yaml:36–39`, owned by P4-09.
- The shipped spec says `until: "run.in_change_window || work.labels.exists(l, l == 'emergency')"`.
- Anyone who can label issues, including the requester, can bypass the calendar this way. `run.in_change_window` also reads a live clock.
- **Fix:**
  - The ADR states that labels, work-item fields and agent outputs can never satisfy a calendar wait.
  - A bypass exists only as the authenticated override fact. It is scoped to (run, stage instance, plan hash, effect) and is not reusable.
  - The bypass actor must be independent of the requester and contributors, and a bypass never counts toward the approval quorum.
  - Window membership is computed from a recorded calendar version and a recorded time.
  - P4-09's acceptance tests must cover the label case.

**H5. DevOps apply can run code written by the agent while holding apply credentials.** ADR L51; plan P4-09 (L99).
- Releasing the credential after approval does not seal it. Terraform `local-exec` and `remote-exec` provisioners, `external` data sources, and unpinned providers or modules all run under apply credentials.
- **Fix:**
  - A mandatory policy floor (OPA) denies provisioners, `external`, and unpinned providers or modules.
  - Apply runs only the saved plan binary (`apply <planfile>`, never a re-plan). The policy gates must have evaluated JSON derived from that same binary, with both hashes bound.
  - Provider and module lock digests are checked again before the credential is released.
  - The credential is scoped to the plan's target account or workspace.
  - The effector sandbox has egress only to the provider APIs.

**H6. Pack tests in `packages/workflow/test` create a dependency cycle.** Plan L98–99, L109–111.
- The P4-08, P4-09, P4-12, P4-13 and P4-14 tests live under `packages/workflow/test/` and exercise `packages/effectors/src/<pack>`.
- `@agentrail/effectors` already depends on `@agentrail/workflow`. Making workflow depend on effectors creates a cycle. Reaching into `packs/` by relative path breaks the AGENTS.md import rule.
- **Fix:** move pack integration tests to a package that can depend on both, such as `packages/effectors/test/` or `packages/cli/test/`. Alternatively, load packs only as data through `@agentrail/config`.

### Medium

1. **Approvals fenced by a revocation have no defined next state** (ADR L62–63). Specify that the run reopens a human approval bound to the same hash. It should not fail or hang. P4-10 tests this.
2. **The audit backlog is unbounded** (L61–62). If nobody reviews sampled runs, `auto` continues indefinitely. Add a policy rule: unreviewed samples older than X, or a backlog above N, pause the scope at approve.
3. **Agreement alone ignores base rates** (L60). A predictor that always says approve scores about 95% agreement. Add a floor on "predicted approve, human declined" in the cohort (zero, or ≤k), next to the zero-high-findings floor.
4. **The audit sample can be ground** (L61). If run ids are predictable or can be resubmitted until unsampled, a requester can dodge audit. Use an HMAC with a coordinator-held key, record the key id and result, and dedupe on work-item lineage. Also state that one draw covers every auto action in the run.
5. **Wait timing is underspecified** (L39). Recorded times must be monotonic per run across failover (clamp to the last event's time). An `until` wait must re-evaluate only on journaled observation events or check timers. Eligibility is decided by journal order alone.
6. **Sanitized SRE children cross a classification boundary** (L41, L50). Name the approver of a derivative: a human who can read the source, bound to the derivative's hash. Child outputs, including forge-visible PR text, inherit the source's classification unless that approval declassifies them. Every handoff must pass the `secret_scan` gate; "secret-free" is not enforceable as written.
7. **`meta.improve` can leak data and widen tools** (L71).
   - The findings miner can feed restricted SRE evidence into broadly shared context records. Exclude restricted sources, or carry their classification forward.
   - "Profile resources" can add tools, which §5.12 counts as loosening. No-loosening must cover tool and egress allowlists and model-provider or residency changes.
   - Enforce a hard path allowlist as well as the semantic diff. Touching CODEOWNERS, team policy, approvals, gates, autonomy or eval paths fails closed. The `meta.improve` template's own autonomy block is refused at compile.
8. **Benchmark statistics may differ across runtimes** (L43, L49). Node uses V8 and Bun uses JavaScriptCore, and transcendental math can differ between them. Pin an in-repo PRNG, a fixed summation order and log-free comparisons, or record intervals and verify them under a stated rule. P4-04 should test on both runtimes, as P4-06 does.
9. **P4-02 and P4-10 are too large** (plan L86, L100). P4-02 bundles loop, fanout-in-loop, reservations, waits, overrides, spawn inputs and CEL, all in one lane. Split it by file (`decide/loop.ts`, `decide/wait.ts`, `spawn.ts`), with the lead owning `compile.ts` registration, or run serial sub-PRs. Split P4-10 into the decision path (workflow/approvals) and the broker fence plus server switches (disjoint directories).
10. **`--frozen-lockfile` blocks new packages** (plan L68, L90). P4-06 creates `packages/evals`, so its install fails. Have the lead scaffold `packages/evals/package.json` and regenerate the lock before Wave 1 starts. Also allow non-frozen installs on a builder branch when it declares new dependencies.
11. **Bench dispatch wiring has no owner** (plan L87). Exclusive-lease placement for `runner: bench` gate stages goes through workflow placement and dispatch, which is in P4-02's lane. Assign it to P4-02 against the P4-01 interface, or to lead integration.

### Low

- **Loop defaults** (L35, L37):
  - A missing `max_iterations` silently means one iteration. Refuse it at compile instead.
  - After a completed body, evaluate `until` before budget exhaustion, so that a successful last iteration is not reported as `stoppedBy: budget`.
  - Say that reservation overruns are hard-capped by the model proxy.
- **Shadow predictions** (L59): hide `wouldAutoApprove` from every approver surface (web, mobile, API) so human decisions aren't anchored. It isn't projected today; keep it that way.
- **ADR L26:** the unescaped `|` inside a code span breaks the GFM table. Escape it as `\|`, as later rows do.
- **Plan L21:** ADR-0027 is referenced but does not exist. Remove the reference or define it.
- **Escalation and inbox lanes:** the 10-minute SRE escalation and role-gated inbox cards touch `packages/notify` and the server projections, which no lane owns. Declare them in the builder handoff.
- **`no_loosening` gate:** it doesn't exist yet. State that it lives in `packages/evals/src/meta/` as a pack evaluator registered by the lead.
- **Holdout reuse:** add rotation, or a confirm-attempt budget per holdout version, to limit adaptive overfitting across Perf runs.

### Passes

- Spawn-input caps, the full-list check before any child exists, rebuilding the exact request on retry, and "a digest confers no read permission" all match `spawn.ts`'s `plannedRequest` model.
- The broker-mediated fence at the effect boundary, with "loss of connectivity denies auto", is the right structure.
- `meta.improve` cannot self-merge: CODEOWNERS approval bound to the diff and eval digest, the merge effector only, and factory configuration changes always need a human. This holds once Medium 7 and H3 are fixed.
- Calibration math and undefined-denominator reporting are sound.
- Waves 1–3 lanes are disjoint at the `src` level, apart from H6 and Medium 11.
- There are no `fable-5-2` references. Models are limited to `gpt-6.2-astra/sol` and `claude-opus/sonnet-5-5`.
- The `sf-p4-<task>-*` naming, sign-off and no-push rules follow AGENTS.md.

## Wave 1 kickoff notes

- **P4-01 (contracts) is serial and goes first.** It must include, from the fixes above:
  - the B1 floors
  - the H2 authority snapshot fields
  - the H1 iteration-aware branch and key identity
  - H4's override and bypass facts and calendar evidence
  - the extended `demote_on` (failed audit, policy tightening, audit backlog)
  - the fenced-approval fallback state (Medium 1)
- **After P4-01 merges, these can launch in parallel:**
  - **P4-05** (ledger autonomy state): disjoint, ready.
  - **P4-04** (Perf gates): ready. Add the cross-runtime determinism test (Medium 8). Route any CEL changes through P4-02.
  - **P4-03** (bench runner): ready once placement wiring is assigned (Medium 11).
  - **P4-06** (replay): ready once the lead scaffolds `packages/evals` and regenerates the lock (Medium 10).
  - **P4-02** (control stages): launch as one lane only if the split in Medium 9 is accepted. Otherwise run it as serial sub-PRs 02a loop/fanout, 02b wait/override, 02c spawn inputs.
- **Before Wave 2 is admitted,** move the pack test paths out of `packages/workflow/test` (H6) and rewrite the DevOps example and its acceptance tests (H4, H5).

---

## P4-R0r Recheck (`06bd5d57`)

- **Reviewer:** `claude-opus-5-5`
- **Verdict:** **GO**
- All P4-R0 findings (B1, H1–H6, M1–M11, and all Lows) verified resolved with zero blockers, zero contradictions, and zero prohibited model references.
- Non-blocking Wave 1 brief additions folded into `docs/phase-4/plan.md`:
  - **N1 (Medium):** Team-policy floor mapping calendar-protected effect classes to required calendars, enforced at compile and dispatch.
  - **N2 (Low):** Redact `shadowPrediction.wouldAutoApprove` on approver-readable raw event streams as well as approval cards.
  - **N3 (Low):** Crash-after-iteration replay in `P4-02a` and crash-after-wake replay in `P4-02b`.
  - **Nit:** Missing `max_iterations` refused at compile (keeping v1beta1 schema additive per ADR-0009).
