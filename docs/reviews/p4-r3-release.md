# P4-R3 — Phase 4 release review (cross-pack trust boundaries, recovery, exit evidence)

| | |
|---|---|
| Reviewer | P4-R3, an independent reviewer from a different vendor than the implementers (Claude Opus 5.5) |
| Reviewed commit | `3946551f198c155798c34d7221a8af9081cdcce9` (`phases-4-5/wave-next`: P4-12, P4-13, P4-14, P4-16, the lead's Wave 2 residual closures and the PM packaging fix) |
| Baseline | `main` (diff `main..3946551f`, 161 files) |
| References | `docs/decisions/0026-phase-4-domains-and-autonomy.md`, `docs/phase-4/plan.md` §4 (P4-R3), §5 and "Integration notes (lead)", `docs/phase-4/exit.md` |
| Branch | `phase-4/review-03-release` (this report is the only change) |
| Out of scope | Phase 5 P5-I2 code in the same range (hosted Jira, Teams, ID-JAG, native runners, model withdrawal, H3 deprovision) belongs to the Phase 5 reviews. The P4-15 operator surfaces belong to P4-R3C. I read them only where they touch Phase 4 authority. |

## Verdicts

### Engineering exit: **CONDITIONAL GO** to admit Wave 3 to `main`. Phase 4 engineering exit stays **open** until H1 closes.

I found no Blocker. Every Wave 3 effect path in scope fails closed at this commit:

- **PM:** the tracker effector refuses unless the bytes match, the product and engineering approvers are distinct and independent, and there is no earned-auto grant.
- **Design:** publication refuses unless the designer approval is current and the revision has not moved.
- **Restricted outputs:** under deny-by-default, every non-internal effector needs a human declassification bound to the exact output bytes and destination.
- **`meta.improve`:** the workflow stops at `mine` with zero effects.

Merging adds no unsafe live behaviour, because no production composition root wires the PM, Design or Meta adapters, the `handoffs` authority or `liveVerifiers` yet.

`meta.improve` is not yet executable as installed (**H1**). That fails the P4-14 exit criterion, and two of its authority invariants rest on the wrong mechanism (**M1**, **M2**). Conditions for the merge:

1. Ship `meta.improve` as **disabled / not operational**. Release notes and the exit report must not claim an installed self-improvement loop until H1 closes.
2. Close **M1** and **M2** before any composition registers meta adapters or enables `meta.improve` intake.
3. Close **M3** before any composition root wires `handoffs` (unchanged from the P4-R2 M1 condition).
4. Phase 4 **engineering exit** is declared only after H1 closes, `docs/phase-4/exit.md` is refreshed to the reviewed head (L10), P4-R3C closes on the same revision, and the serial check runs with the Docker services up.

### Production pilot exit: **OPEN**

None of the following has been observed. All P4-16 evidence comes from local fixtures (recorded adapters, injected clocks, SQLite):

- live hardware benchmark attestation;
- a live escalation delivered to an eligible on-call recipient, with role-checked resolution;
- brokered submission, fencing and reconciliation in an authorized disposable cloud or Kubernetes environment;
- one non-code workflow operating at three or more teams;
- a design partner's task class promoted to auto, with its qualifying cohort, pinned policy digest, approval and effect hashes, sampled human review, and a witnessed live in-flight switch drill.

The owner decisions in plan §6 are also still open: pilot teams, first auto-eligible action, audit owners, benchmark host, holdout custodian, and pinned thresholds and tolerances. The pilot stays open until each observation is recorded with consented, redacted references.

## Commands run and results

Toolchain: Node v24.22.3 (`source ~/.nvm/nvm.sh && nvm use`), Bun 1.4.5. No live network, model or forge calls.

| Command | Result |
|---|---|
| `bun install --frozen-lockfile` | ok, 734 packages, lockfile unchanged |
| `npx vitest run packages/cli/test/phase4-e2e packages/effectors/test/phase4-pm-pack.test.ts packages/effectors/test/phase4-design-pack.test.ts packages/effectors/test/phase4-meta-improve.test.ts packages/verifier/src/pm/gates.test.ts packages/verifier/src/design/design.test.ts` | **15 files, 40 tests passed** |
| `bun test ./packages/cli/test/phase4-e2e ./packages/effectors/test/phase4-{pm-pack,design-pack,meta-improve}.test.ts ./packages/verifier/src/pm/gates.test.ts ./packages/verifier/src/design/design.test.ts` | **40 pass, 0 fail, 275 expect() calls, 15 files** |
| `bun run lint` | exit 0 (258 warnings, 419 infos; no errors) |
| `bun run workspace-imports:check` | exit 0, "all imports respect package boundaries" |
| `bun run typecheck` | exit 0 (all six tsconfig projects) |
| PM packaging fix: `npx vitest run apps/hosted/test/phase5-foundations.test.ts` / `bun test ./apps/hosted/test/phase5-foundations.test.ts` | **29/29 Node, 29/29 Bun**, including the isolated solo-CLI startup that failed in the exit report |
| Embedded PM schemas vs `packs/pm/skills/pm/schemas/*.json` (JSON equality) | spec, issue-set and dev-input are all identical |
| `grep` for `packs/pm` or `../../../../packs` imports in `packages/*/src`, `apps/*/src` | none |
| Pack manifests: recomputed SHA-256 of every `packs/{pm,design,meta}` entry against `pack.yaml` | **19/19 match**. `examples/workflows/meta.improve.yaml` is byte-identical to the pack copy |
| `VITEST_MAX_WORKERS=8 DOCKER_HOST=unix:///tmp/sf-no-docker.sock bun run check` **exit 0**. Node: **640 files passed, 14 skipped; 6,244 tests passed, 177 skipped, 0 failed**. Bun: **6,250 pass, 182 skip, 0 fail, 479,259 expect() calls, 6,432 tests across 654 files** |
| Compile probe (throwaway test, deleted, not committed): installed workspace plus a renamed copy of `meta.improve` and a template `extends: meta.improve@1`, each with `autonomy: { mode: auto }` | **both compiled OK**, keeping all seven meta stages including `github.merge_pull_request` (evidence for M1) |

With Docker hidden, the full repository check passes on both runtimes with zero failures. The isolated-CLI failure recorded in `docs/phase-4/exit.md` is gone.

**PM packaging blocker (exit.md item 2) is CLOSED** at `3946551f`. The verifier and effector embed the three schemas (`packages/verifier/src/pm/schemas.ts`, `packages/effectors/src/pm/dev-input-schema.ts`), with no cross-root imports, and the isolated CLI startup passes on both runtimes. L9 asks for a drift guard.

## Findings

Severity: Blocker > High > Medium > Low. Owners are suggestions for the lead.

### H1 — The installed `meta.improve` cannot run past `mine`, and its approval can never bind `eval_report` (owner: workflow engine + integration lead)

- `packs/meta/workflows/meta.improve.yaml:24` declares `mine` as a gate stage with no `input` and `outputs: [findings]`. `packages/workflow/src/decide/stages.ts:127-136` blocks any gate stage that has no input and no current change: `policy_denied`, "Gate stage mine has no change to check.".
- Gate stages also do not persist declared outputs. So `evaluate` (`meta.improve.yaml:35-40`, `outputs: [eval_report]`) never yields the `eval_report` slot that `factory_owners` must bind (`binds_to: [proposal, eval_report]`, `meta.improve.yaml:83`). `createMetaStageEvaluator` (`packages/evals/src/meta/stage-gates.ts:9-10`) assumes "the coordinator publishes the returned hash as the stage's declared output", and no such coordinator path exists.
- `packages/cli/test/phase4-e2e/meta.test.ts:17-55` pins the blocked state. The "executable adapter suite" (`packages/evals/src/meta/test/acceptance.ts`, run by `meta.test.ts:9-15`) calls mining, `no_loosening`, sealed replay, merge and rollout functions directly. It never goes through the scheduler, approval engine or effect dispatch.
- Impact: fails closed (zero effects), but the P4-14 deliverable is not operational and its integrated invariants (M1, M2) are untested end to end.
- Close: support inputless deterministic gate stages and persist their declared outputs (`findings`, `eval_report`) as typed artifacts. Then replace the blocker assertion with an installed run through propose → `no_loosening` → sealed replay → CODEOWNERS approval bound to `[proposal, eval_report]` → merge → monitored rollout → revert proposal.

### M1 — The "no autonomy on `meta.improve`" refusal is name-only, and the merge-effector earned-auto check is unreachable (owner: workflow compiler / P4-14)

- `packages/workflow/src/compile.ts:1188-1197` refuses `spec.autonomy` only when `effectiveDefinition.metadata.name === "meta.improve"`. `packages/evals/src/meta/autonomy.ts:1-4` applies the same name-only test.
- The probe above shows that a renamed copy (`meta.copy`) and a derived template (`extends: meta.improve@1`, `domain: meta`) both compile with `autonomy: { mode: auto }`. They keep the `github.merge_pull_request` apply stage.
- `createMetaMergeEffector` rejects `review.kind !== "human"` (`packages/evals/src/meta/promotion.ts:251`). But on an auto approval the scheduler never calls `effector.apply`: `packages/workflow/src/scheduler.ts:386-410` routes `approval.auto` to `submissionFence.submit`. The exit report says "the merge effector rejected … earned-auto … attempts", but that holds only for direct adapter calls.
- ADR-0026 §meta: "Refuse any autonomy block on the effective `meta.improve` template… Neither a proposer nor an earned-auto grant can self-merge." Today that invariant holds only while nobody adds a renamed or derived copy. Adding one requires a CODEOWNERS-reviewed `.factory/` change and later operator promotion, so this is Medium, not High.
- Close: refuse autonomy on any template whose effective definition has `domain: meta`, inherits from `meta.improve`, or uses `builtin.ledger_mine`, `builtin.replay_eval` or `builtin.no_loosening`. Also make the autonomy and promotion path refuse scopes that cover these. Add the probe cases as regression tests.

### M2 — The meta merge wrapper has no per-workflow registration path (owner: P4-14 / lead composition)

- `packages/evals/src/meta/promotion.ts:209-218` says "Register on the meta.improve merge dispatch only", and the wrapper takes the name `github.merge_pull_request`. But the scheduler resolves effectors globally by name (`packages/workflow/src/scheduler.ts:309`, `options.effectors.find((e) => e.name === fx.effect)`).
- That leaves a composition two choices:
  - register the wrapper globally, which refuses every ordinary dev merge (`meta_approval_required`);
  - leave it out, which lets `meta.improve`'s `apply` stage merge through the plain merge effector, without the diff/eval-digest binding, the base-CODEOWNERS owner check or the proposer/excluded-actor check in `promotion.ts:236-260`.
- Close: give the meta apply stage its own effector name (for example `meta.merge_factory_change`) that wraps the approved merge effector, or add per-workflow effector routing. Test it through the scheduler once H1 lands.

### M3 — P4-R2 M1 is only partly closed: restricted git pushes are ungated and release decisions are not recorded (owner: lead)

- Closed: deny-by-default for non-internal effectors (`packages/workflow/src/restricted-publication.ts:40,53`). `bitbucket.*`, `linear.*`, `jira.*` and `design.publish` now need a human declassification bound to output bytes and destination. The P4-16 publication test shows zero submissions to Bitbucket, Linear and GitHub (`packages/cli/test/phase4-e2e/publication.test.ts`).
- Open (a): agent-stage `pushRef` and fanout `BranchIntegrator` pushes still ignore classification. There is no `restricted`, `classification` or `sensitivity` handling in `packages/agent-stage/src/executor-git.ts`, `packages/agent-stage/src/git.ts` or `packages/verify/src/branch-integrator.ts`. A restricted child's branch reaches the forge without a release. `exit.md` blocker 3 acknowledges this.
- Open (b): audit recording of the authorizing `ReleaseDecision` is only an optional hook. `onRelease?` (`restricted-publication.ts:35-39`) is called at `:103`, but no implementation exists anywhere in `packages/` or `apps/`. No journal event records who released what.
- Condition (unchanged from P4-R2): do not wire `handoffs` in any production composition root until (a) and (b) close.

### Low

- **L1 — The deny-by-default exemption matches prefixes.** `INTERNAL_NON_PUBLICATION_EFFECT = /^(sre|runbook|internal|workflow|approval|noop)\./` (`restricted-publication.ts:40`). Today it only covers `runbook.exec`, `approval.wait` and `approval.decided`. A future outward effector named `sre.*` or `workflow.*` (a status page or notify bridge, say) would skip the release check silently. Use an exact-name allowlist.
- **L2 — `liveVerifiers` prefers the gate name over the spec kind, and only tests wire it.** `packages/cli/src/up-reviews.ts:507` looks up `liveVerifiers[request.gate] ?? liveVerifiers[spec.kind]`. A `required_checks` or `external_check` gate that happens to be named `slo_recovered` would go to the SLO verifier and skip the forge check runs. Key on `spec.kind` only and check the subject type. Only `packages/cli/test/phase4-e2e/sre.test.ts:258` passes `liveVerifiers`; `factory up` does not. So P4-R2C H2 is closed only in the test composition (consistent with `exit.md` blocker 3).
- **L3 — `runArtifact` gives file-based gates an empty change.** `packages/verify/src/gate-runner.ts:221-236` builds `files: []` and zero SHAs. `builtin.protected_paths` and `builtin.diff_limits` iterate `change.files` and pass trivially if a template binds them to a non-git gate subject. The compiler should reject file-based gate kinds on non-git subjects, or `runArtifact` should return `error` for them. The fallback reader (`gate-runner.ts:242-251`) also returns the subject blob for any binding whose hash matches, whatever its name, type or schema digest.
- **L4 — Live SSE classification is retroactive for non-SRE work items.** SRE, PagerDuty and Opsgenie work items are classified on `work_item.created` (`packages/server/src/projection.ts:979-984`), and intake events by workflow and source (`:892-900`). That closes P4-R2Cr2 R1. Any other work item becomes restricted only when a later `run.created`, `spawn.planned` or restricted-artifact event is folded (`:925-958`). A `work_item.created` already pushed to a live SSE subscriber without `read_restricted` cannot be recalled. Replay filtering is correct. Consider classifying at intake from the declared template inputs.
- **L5 — Design invalidation leaves out the axe-baseline and token-registry digests.** The publication effector watches the Figma revision, Storybook head and visual baseline (`packages/effectors/src/design/index.ts:182-187`). The verifier pins `axe_baseline_digest` and `token_registry_digest` (`packages/verifier/src/design/index.ts:50-53`), but moving them after approval does not invalidate it. ADR-0026 names only the baseline and revisions, so this is defense in depth.
- **L6 — The Design baseline pin is written by the agent.** `prepare` (an agent) outputs `revision`, including `baseline_digest` and `renderer_pin_hash` (`packs/design/workflows/design.update.yaml:33-37`). The visual gate accepts whatever baseline the evidence source returns, provided it matches that digest (`verifier/src/design/index.ts:117-125`). The only trust anchor is the designer's review of the revision. The production evidence source should resolve the baseline from a trusted registry (such as the base branch), not from the revision. Note also that the P4-16 design e2e uses `candidate: baseline` (`packages/cli/test/phase4-e2e/design.test.ts:33`). Non-zero diffs are covered only by the verifier unit test (`design.test.ts:121`).
- **L7 — `meta.improve` can propose a model change for its own proposer.** `proposalKind` (`packages/evals/src/meta/proposal.ts:18`) accepts `.factory/workflows/meta.improve.yaml`, so a stage-model proposal can retarget `propose`'s model (same provider and residency). Consider excluding `meta.*` workflows from targets, in line with "the loop does not grade its own homework".
- **L8 — PM tracker issue text is not secret-scanned at the effector.** LLM-authored `title` and `body` go to the tracker (`packages/effectors/src/pm/index.ts:168-177`). Only the child handoff passes through `dispatcher.publish` ("validate, scan", `handoff.ts:40-42`). Its bytes hold only hashes and IDs (`handoff.ts:76-87`), which meets ADR-0026's handoff rule. A scan of outward issue text would add defense in depth.
- **L9 — The embedded PM schemas have no drift guard.** They match the pack files today. Add a test that `digestOf(embedded)` equals each `packs/pm/skills/pm/schemas/*.json` digest and the workflow's `schema_digest` pins.
- **L10 — The exit report is stale against the reviewed head.** `docs/phase-4/exit.md` gives suite revision `2d1c5fb3`. Its verification table still reports the isolated-CLI failure (6,225 passed, 1 failed), while blocker 2 is marked closed. Refresh it with `3946551f` (or the merge SHA) and its counts, and qualify "The compiler refused an autonomy block on the installed template" per M1.

## Area-by-area assessment

**PM (P4-12): sound.**
- EARS grammar, clarification markers, duplicate IDs, orphaned requirements, unknown links, self and unknown dependencies, and cycles all fail (`packages/verifier/src/pm/artifacts.ts:140-189`).
- Artifacts must be canonical JSON whose hash matches the binding (`:126-136`). The issue set must bind the current spec hash, which comes from trusted state (`pm/index.ts:57`).
- The effector requires one `issue_set` binding equal to `artifactHash`, no `authority` (so no earned auto), and distinct, independent, active product and engineering decisions on the same hash, excluding the requester (`effectors/src/pm/index.ts:95-142`).
- Exactly-once recovery: `findIssue` comes before `createIssueOnce`, under `digestOf(runId, issueSetHash, issueKey)` keys. Dependency keys are deterministic, and child run IDs come from `pmChildKey`. The P4-16 test shows a lost reply plus a SQLite reopen ending in one receipt with both tracker IDs.
- The child input carries only lineage and opaque IDs and is bounded to 16 KiB (`handoff.ts:76-88`). Classification is inherited, and the binding is rechecked via `authorizeSpawnInputs`.
- Open: the production dispatcher still has to enforce dependency holds and scoped reads (`exit.md` blocker 3).

**Design (P4-13): sound.**
- Renderer drift (viewport, browser, fonts, fixtures), substituted baseline pixels, story coverage and the exact basis-point threshold are verified. Unreviewed diffs over the threshold fail.
- Axe compares `[story, rule, target]` keys, so new nodes under an existing rule fail while existing findings are reported.
- Token lint requires registered `var(--token)` values of the right category.
- Publication rereads the revision bytes and checks them against the hash. It then requires a live, independent, web-channel designer decision on that hash with matching `verifiedRevisionHash`. Movement detected by `observe`, `changedSinceReview` (including moves back) or `publishIfCurrent` returns `drifted`. Any of these revokes the approval durably and publishes nothing. Reconcile comes before submit.
- Because the design artifacts are `restricted`, every publication also needs a declassification release (M3 deny-by-default). The e2e shows this works, but production has no release adapter, so design publication fails closed until one is wired.

**`meta.improve` (P4-14): components sound, integration not delivered (H1, M1, M2).**
- Restricted-ancestry exclusion is transitive and fails closed on unknown ancestry and cycles (`mine.ts:11-27`). Proposal batches are capped at 3 with a cooldown.
- The path allowlist is a strict ASCII regex with a keyword deny-list (`proposal.ts:8-21`). `no_loosening` refuses renames outright, so both sides of a rename are covered (`no-loosening.ts:133-141`).
- The snapshot reader requires every path component to be a tree (`040000`) and the leaf to be `100644` or absent, which refuses symlinks (`:189-213`).
- `permitted` compares effective configs. It allows only a context body change with zero effective delta, a strictly lower `budget_tokens`, or a same-provider, same-residency stage model, and requires exactly one source leaf and one effective leaf.
- Sealed replay reserves the confirmation corpus before opening either set, rejects identity overlap and needs every guard and metric to hold on both (`promotion.ts:126-174`).
- Rollout freezes the baseline and opens a CODEOWNERS revert on any regression (`rollout.ts`).
- The approval policy excludes requester, run initiator, contributor, agent and last pusher, and binds the diff and eval report.

**Lead residual closures**
- **R1 (global SSE filtering):** closed (`projection.ts:877-901, 979-984`), and the restricted set persists in snapshots. The e2e shows an approver gets the public watermark but no incident title. Residual: L4.
- **M1 (P4-R2, deny-by-default):** partly closed (M3, L1).
- **`runArtifact` (P4-R2C M1/N2):** implemented. It records gate events under the pass ID, applies waivers and resolutions, and supports `fresh` and `benchLease` (`gate-runner.ts:207-307`). Residual: L3.
- **Domain JSON outputs:** `agent-stage/src/outputs.ts:123-130` admits `sre|perf|devops|pm|design|meta/*` JSON outputs, with schema validation downstream at artifact recording.
- **H2 (non-git `verify_live`):** the hook is closed. It is not wired in `factory up` (L2).

**Mixed history, crash recovery and the switch drill:**
- `recovery.test.ts`: the coordinator exits after the provider accepts. A new coordinator on the same SQLite and blob store retries with the original key and hash and recovers one receipt.
- `autonomy.test.ts`: in-flight switch at the broker submission boundary. Exactly one `effect.fenced`, zero downstream mutations, and one reopened human request with matching change and triage hashes. Folding the final journal from scratch reproduces the projections.
- I reran these as part of the 40/40. They are fixture-level evidence and say nothing about live behaviour.

## What I could not verify

- Any live behaviour: hardware bench, real PagerDuty or Opsgenie delivery, cloud or K8s submission, the Figma, Storybook or tracker APIs, forge merges. Per AGENTS.md rule 6, nothing was called live.
- The Docker-backed suites (Postgres and others). Docker was hidden for the repository check. The plan requires a serial run with Docker services before engineering exit.
- Production composition (`factory up`) wiring for the PM, Design and Meta adapters, `restrictedPublication`, `handoffs` and `liveVerifiers`. None exists at this commit, so I reviewed those ports as contracts.
- P4-15 operator web and CLI, and the stop-workflow receipts (P4-R3C scope).
- Phase 5 code in the same diff range.
