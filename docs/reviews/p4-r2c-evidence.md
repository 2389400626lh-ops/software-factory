# P4-R2C: Wave 2 evidence and reproducibility review

- **Reviewed SHA:** `f26b68e85aff8c28e158e32450f01c548ef9f493` (`phase-4/wave-2`, P4-07..P4-11 plus lead integration)
- **Branch:** `phase-4/review-02-evidence`
- **Reviewer:** P4-R2C, `claudeAgent` / Claude Sonnet 5.5
- **Against:** [ADR-0026](../decisions/0026-phase-4-domains-and-autonomy.md), [Phase 4 board §4](../phase-4/plan.md)
- **Runtimes:** Node v24.22.3, Bun 1.4.5, macOS arm64
- **Verdict: NO-GO**

The three requested computations reproduce exactly on both runtimes. The NO-GO comes from running the two
packs through the workflow engine, which the pack tests don't do. The SRE pack's mandatory gates never run,
and the Perf pack cannot get past its first search generation.

## 1. Verification commands

```sh
source ~/.nvm/nvm.sh && nvm use
bun install --frozen-lockfile
export DOCKER_HOST=unix:///tmp/sf-no-docker.sock
F=(packages/verifier/test/phase4-perf-gates.test.ts packages/config/test/phase4-perf-pack.test.ts
   packages/effectors/test/phase4-sre-pack.test.ts packages/verifier/src/sre/citations.test.ts
   packages/judge/test/phase4-calibration.test.ts packages/notify/test/routing.test.ts
   packages/server/test/phase4-w2-integration.test.ts)
bun run test $F && bun test $F
bun run test packages/gates/test/phase4-fresh.test.ts && bun test packages/gates/test/phase4-fresh.test.ts
bun run check
```

| Command | Node 24 (Vitest) | Bun 1.4.5 |
| --- | --- | --- |
| Seven focused files | 7 files, 52 tests passed | 52 passed, 0 failed |
| `phase4-fresh.test.ts` | 2 passed | 2 passed |
| `bun run check` (Docker hidden), exit 0 | 612 files passed, 14 skipped; 6050 tests passed, 177 skipped | 6056 passed, 182 skipped, 0 failed (626 files) |

## 2. Reproductions from stored evidence

The repository holds no recorded benchmark, incident-call or calibration evidence. I generated the evidence
once, wrote it to files, and had separate processes on each runtime read those files. The Perf blobs came out
of a real `runGatePass` using the pack test's fixtures. The SRE and judge files are fixtures I wrote
(appendix A). The Node and Bun verifier outputs were **byte-identical** (both
`sha256:cfc1926eb532f91c4f94ae298e2c52a468b1ed9060db78ad5d1492f319d533e9`). A separate Python
implementation that imports no product code matched every number below.

### 2.1 Perf bootstrap interval and threshold decision

For each pass, on both runtimes: the blob's SHA-256 equals the evidence hash on the card, the bytes are
canonical JSON, the Ed25519 signature over the manifest verifies, the proof and the blob validate (blob
against `packs/perf/.../bench-evidence.schema.json`), and the recorded measurement order equals
`interleavedOrder(seed, reps)`.

| Pass | Reps | 95% lower | 95% upper | Decision (min effect 3/100) | Node = Bun = Python |
| --- | --- | --- | --- | --- | --- |
| A/A | 50 | `5100/5100` | `5095/5095` | pass, "Stable A/A" | yes |
| Selection | 10 | `1029/779` | `1011/761` | pass, speedup 1.3247 | yes |
| Fresh confirm | 50 | `5120/4120` | `5081/4081` | pass, speedup 1.2439 | yes |

- Confirm guards: `peak_rss` +3.904% (limit 10%), `suite_time` +0.953% (limit 2%).
- The golden vector in `phase4-perf-gates.test.ts` also matches in Python: `702/633`, `783/622`.
- Confirm blob hash for this generation: `sha256:889c5906017af2fa…`. Blob hashes change between generations
  (fresh key and lease). The endpoints don't.
- The A/A fixture has identical arms, so its interval is exactly 1. It exercises no noise. The unit test
  covers the noisy case.

**Review card.** `differential_test_holdout`, `bench_compare` and `guard_metrics` each pass and link the same
`metrics` blob, which holds the plan, signed proof, both raw timing distributions and every raw guard value.
See L1 for what the card itself shows.

**Holdout isolation (evaluator level).** Overlapping selection and holdout inputs fail before measurement.
Two competing confirm workers produce one pass and one "Holdout version already consumed" with zero
measurements. The attempt is spent even when the proof expires mid-measurement. `fresh_measurements` bypasses
both cache reads and writes. See L2 for the gap in the claim key.

**Fresh confirm on the final selected hash: fails in the engine.** See B2 and H1.

### 2.2 SRE incident citation

Stored report with two claims over two recorded read-only calls (`datadog.query_metrics`,
`kubernetes.get_events`). Report digest `sha256:dc1d6be6a1609429…`, recomputed in Python.

| Case | Node 24 | Bun 1.4.5 |
| --- | --- | --- |
| Recorded evidence | pass | pass |
| Missing call record | fail | fail |
| Cross-team record / cross-team grant / cross-incident | fail | fail |
| Revoked role on a call / on the report | fail | fail |
| Deleted (`retained: false`) | fail | fail |
| Wrong result hash / write permission / edited report / reader throws | fail | fail |

Every failure returned the constant "Incident citations could not be verified". No outcome contained report
text. The pack's three pinned schema digests match the canonical digests of the installed schema files. The
pack installs through `addPack` and passes `verifyPacks` when the effectors it names are declared.

**The evaluator is correct in isolation. The engine never calls it:** see B1.

### 2.3 Judge calibration matrix

27 stored judgments, 24 matching labels, and four decoy labels that each differ from an unlabeled case in one
of `tenantId`, `teamId`, `artifactHash` or `rubricVersion`.

| Measure | Value (Node = Bun = Python) |
| --- | --- |
| TP / FP / TN / FN | 7 / 3 / 11 / 2 |
| Cases / abstained / unlabeled | 27 / 2 / 3 |
| Coverage | 23/27 = 0.851852 |
| Class prevalence | 10/24 = 0.416667 |
| Precision / recall | 0.7 / 0.777778 |
| Cohen's kappa | 142/257 = 0.552529 |
| Cohort digest | `sha256:8d52546dabaf22fc6bd03c344b26f5b7bfec294a1f0d7ad4f73116602f0c6875` |

- No decoy joined. Reversing input order gave the same digest.
- A conflicting label on a matched key returned `conflicting_labels`.
- With a 0.25 sample rate, the queue held 13 entries, including all 5 disagreements and 2 abstentions.
- Single-class kappa and every ratio of an empty cohort returned `null` with `undefined_denominator`.
- The payload validates against `JudgeCalibrationRecordedPayload`.

See M3 and M4.

### 2.4 SRE role redaction and escalation payload

- `GET /api/v0/inbox`: a viewer without `read_restricted` got 0 items for a run produced from the SRE pack. An
  admin got the approval. The integration test also covers revocation and deactivation (401).
- Other routes are not redacted: see M2.
- `onCallEscalation` returns nothing at 599,999 ms and exactly `{ kind, requestRef }` at 600,000 ms.
  `routeOnCallEscalation` emits only `userId`, `itemId`, `runId`, `kind`, with both ids equal to the opaque
  reference. Neither function is connected to anything: see H3.

## 3. Findings

### Blocker

**B1. Mandatory gates on typed (non-git) agent outputs never run, and the run continues.**
`packages/workflow/src/decide/agent-outcome.ts:137` enters `verifying` only when the stage produced a
`git/change`; otherwise it advances. `packages/workflow/src/scheduler.ts:695` also refuses to start a pass
without a git change. All three SRE evidence gates sit on such stages:
`packs/sre/workflows/sre.investigate.yaml:35` (`citations_resolve`), `:44` (`dry_run`), `:74`
(`secret_scan`). All are `hard_mandatory`. Compile accepts the workflow without complaint.

- Minimal reproduction on the unmodified tree with the stock scripted harness (appendix B): every gate is
  scripted to fail, yet the result is `status succeeded | gate.pass_started 0 | gate.result_recorded 0 |
  approval.requested 1` on both runtimes.
- With the installed SRE pack (harness adapted only to emit JSON incident artifacts and to record
  `runbook.exec`): zero gate events, `mitigation_plan` sent for approval, then `effect.requested
  runbook.exec`. Same on both runtimes.
- Effect: an unresolved citation does not block (ADR-0026, SRE row). A runbook can be approved with no dry-run
  gate, and a derivative can reach release with no secret scan.
- Current exposure: the CLI doesn't register `runbook.exec` or these evaluators (M1), so a normal install
  can't execute this today. Registering them would not fix B1. `createRunbookEffector` rechecks the preview
  hash at submission, which partly covers the dry run. Nothing else covers citations.
- This engine behavior predates Wave 2 (`agent-outcome.ts` is unchanged since `8dd17985`). P4-08 depends on
  it. Fix: dispatch passes over typed artifacts with the scoped `DomainArtifactReader`, or refuse at compile
  any gate that can never run. Add an engine test where `citations_resolve` fails.

**B2. `perf.optimize` cannot complete its first search generation.**
`packages/workflow/src/decide/artifacts.ts:268-275` (`inputHashes`) concatenates the loop's input hashes with
the body stage's declared inputs without deduplicating. `packs/perf/workflows/perf.optimize.yaml:52` declares
`inputs: [bench_spec]`, which already exists when the loop starts. `artifact.recorded.derivedFrom` then holds
the same hash twice, violates `uniqueItems`, and the engine throws `Domain emitted invalid event`. The lease
expires and is granted again. The run stays `running` with no selection and no candidate recorded.

- Reproduced with the installed pack (only `runner: bench` removed, since the simulator has no placement) and
  minimally on the unmodified tree (appendix C). Without `inputs`: `succeeded`, 3 candidate artifacts. With
  `inputs: [yardstick]`: `running`, 0 candidates. Same on both runtimes.
- Introduced with the Wave 1 loop; any loop body that declares an input produced before the loop hits it. Fix:
  return a deduplicated list, and add a loop test with a pre-loop input.

### High

**H1. Confirm, publish, review and merge use the last generation's winner, not the best candidate.**
`perf.optimize.yaml:62,68,76,141` bind `candidate`. A fanout selection rebinds that name to the current
iteration's first kept branch (`packages/workflow/src/state.ts:1534-1536`), while the best across iterations
is only in `loop.best`. The loop stops on `search.generations_without_gain >= 2` (`:39`), so when it stops
that way the latest generations are by definition not improvements.

- Unmodified tree (appendix D), both runtimes: iteration 1 winner 1.5x `addb960d2ea0`; iteration 3 winner
  1.07x `6759dd56fa3a`; `loop.completed … best addb960d2ea0`; `confirm gate checks 6759dd56fa3a`.
- Installed Perf pack, in a scratch copy with only B2 patched: `loop.best addb960d2ea0`, while confirm,
  publish, review and merge all carried `4f446b403439` (generation 3).
- Confirm, review and merge agree on one hash, so nothing unconfirmed merges. The wrong candidate spends the
  sealed holdout, and the real winner is discarded.
- `packages/config/test/phase4-perf-pack.test.ts:403` can't catch this: the test computes both hashes from the
  same fixed `headSha` and never runs the loop.
- Fix: bind the loop's best (`search.best`) in confirm, publish, approval and merge. I confirmed that gate
  stage inputs resolve `.best` in code (`decide/stages.ts:172`), not that approval `binds_to` accepts it. Add
  an engine test where an earlier generation wins. In the scratch copy, a failed confirm did end `no_op`
  with no publish.

**H2. The SRE workflow cannot finish after the runbook runs.**
`sre.investigate.yaml:59-64` uses `verify_live` for `slo_recovered`. After `runbook.exec` the run blocks with
"Stage confirm watches a merged change, and nothing merged." SLO recovery, `sanitize`, `release` and the dev
child spawn are unreachable. Same on both runtimes, with the harness described in B1. `sloRecoveryCheck`
(`packages/effectors/src/sre/monitor.ts`) is tested only as a function. The SRE pack test reads the YAML as
text (`phase4-sre-pack.test.ts`) and never installs or dispatches it.

**H3. Real SRE approval notifications are not opaque; the opaque path is unwired.**
`routeOnCallEscalation` (`packages/notify/src/routing.ts:61`) and `onCallEscalation`
(`packages/effectors/src/sre/monitor.ts:7`) have no production caller. SRE approvals therefore take the
generic route, and `approvalCard` (`packages/slack/src/cards.ts:149`) puts the item title and `why` into the
message. Rendering the card for the SRE inbox item from the pack run includes the incident title, on both
runtimes. ADR-0026 requires opaque identifiers, and the board assigns this wiring to the lead before R2.
Wiring also needs: a resolver for `requestRef` (the notification sets `runId` to the digest, which names no
run), a durable once-only enqueue (dedupe is an optional in-memory `Set`), and a decision about what happens to
the generic card for restricted items.

### Medium

**M1. Neither pack is reachable through the normal entry points.** No production code registers
`createPerfEvaluator`, `citationsResolveEvaluator`, `runbookDryRunEvaluator`, `handoffSecretScanEvaluator` or
`createRunbookEffector` (`packages/verify/src/evaluators.ts` `buildEvaluators` omits them). The CLI passes
neither `benchPlacement` nor `gatePassInputs` to the scheduler. No adapter builds a `PerfPlan` from the
approved `bench_spec`, and nothing emits `judge.calibration_recorded`. These paths fail closed. The board
requires lead registration before review.

**M2. Restricted SRE metadata is visible outside the inbox.** Only `/api/v0/inbox`
(`packages/server/src/app.ts:688-724`) hides SRE cards. As a viewer without `read_restricted`,
`GET /api/v0/runs` (`app.ts:604`) and `GET /api/v0/runs/:id` (`app.ts:613`) returned the incident title, and
run detail also returned the hidden approval (policy `oncall_fast`, `mitigation_plan` hash). Artifact content
was not returned. `/api/v0/ledger` showed neither the title nor the workflow name. `/api/v0/work-items`
returned 501 on my in-memory source and is unchecked. The inbox filter also depends on the `sre.` name prefix
or on classified bound hashes, so child-run cards need their own test once B1 and H2 let a child exist.

**M3. The calibration event omits published measures that can't be rebuilt.** The payload
(`packages/judge/src/calibration/index.ts:55-69`) has the four cells, `missing` and `abstained`. A case can be
both, so case count, and therefore coverage and class prevalence, can't be derived: here
7+11+3+2+3+2 = 28 for 27 cases. ADR-0026 asks to publish case count, prevalence and undefined denominators.
Needs a schema change owned by the contracts lane.

**M4. Calibration trusts its inputs more than the join does.**
`evidence.ts:67` counts a repeated judgment row twice (TP 7 → 8, no error). `index.ts:33` checks only the
judgment's series, so `recordCalibration` accepts a case whose label belongs to another tenant. Reject
duplicate `(4-tuple, evidenceRef)` rows and recheck the label's key.

### Low

- **L1.** `packages/verifier/src/perf/gates.ts:153-158` spreads the guard outcome over `bench_compare`, so a
  passing comparison reads "All guards meet their tolerances". The row's `detail` has the interval but not the
  target. Raw distributions and guard values are only in the linked blob. Whether the web UI renders them for
  comparison is P4-15's to show.
- **L2.** `gates.ts:167` and `holdout.ts` key the claim on the version string alone. The same corpus under a
  new label can be claimed again. Bind the dataset digest too.
- **L3.** `gates.ts:97` passes vacuously when `plan.guards` is empty. The evidence schema requires at least one
  guard; the evaluator doesn't.
- **L4.** `packages/verifier/src/sre/index.ts:84-122` stores no receipt on a pass, so replaying a citation
  check later depends on the live catalog. The evaluator trusts the reader for call and result digests.
- **L5.** The bench signature covers the manifest, not the measured pairs. Integrity of stored samples rests on
  the content address recorded in the event log.

## 4. Verdict

**NO-GO** for admitting Wave 3 on this SHA.

Required before re-review: B1, B2, H1, H2 and H3 closed, each with a test that drives the installed pack
through the engine, and M1 wired or explicitly deferred by the lead. M2 should close with H3. M3, M4 and the
Lows can follow with an owner.

Reproducibility itself is **GO**: Perf intervals and decisions, SRE citation outcomes and the calibration
matrix and digest are deterministic across Node 24 and Bun 1.4.5.

## 5. Not verified

- Physical CPU pinning, governor control, exclusive hosts and a real attestation. All bench evidence is fixture
  data with a throwaway key.
- Real Datadog, Sentry or Kubernetes calls, a real incident call store, live directory-backed grants, and real
  runbook submission or SLO observation.
- Delivery of Slack, web push or mobile notifications. Only payload and card construction were exercised.
- Restricted-recorder (`artifact.recorded` v2) behavior for SRE artifacts; my engine runs used the in-memory
  store without it. Restart and failover during these pack runs.
- The dev child's inherited classification and output sinks, because the run never reaches the spawn (H2).
- Whether fixing B1, B2 and H1 exposes further defects later in either workflow. H1's installed-pack run used a
  local patch for B2 in a scratch copy.
- DevOps (P4-09) and autonomy (P4-10) behavior, which belong to P4-R2. Real judge scores or independent human
  labels. No model, forge or network service was called.

## Appendix A: stored SRE and judge fixtures

Canonical JSON is key-sorted, compact JSON; `d(v)` is `sha256:` + SHA-256 of it.

- **SRE.** Scope `acme/sre/incident-42`, principal `investigator`. Call *i* in {0, 1}:
  `callHash = d({tool, args: {q: i}})`, `resultHash = d({result: i})`, `permission: "read_only"`, grant equal to
  the scope plus the principal with `retained` and `canReadRestricted` true. Report: `confidence: "high"`,
  `needs_code_fix: false`, claims "RESTRICTED p99 rose after deploy" (call 0) and "RESTRICTED pods restarted"
  (calls 0 and 1).
- **Judge.** Series `tenant-a`, `team-a`, `dev.issue-to-pr`, `rubric-v7`, `test/judge-v1`, threshold 0.7.
  Case *i* has artifact hash *i*+1 in 64 hex digits, `evidenceRef` `judge-NN`, label `evidenceRef`
  `human-NN`, source `human`. Rows as (judge, label, score), in order: 7 × (fail, fail, .91),
  3 × (fail, pass, .74), 2 × (pass, fail, .33), 11 × (pass, pass, .1), (abstain, fail, null),
  (abstain, none, null), (pass, none, .2), (fail, none, .8). Cohort `routine`; queue seed `r2c-seed`.

## Appendix B: B1 reproduction

Save outside the tree, replace `$R` with the repository path, run with `node` and `bun`.

```ts
import { simulate } from "$R/packages/workflow/src/simulate.ts";
import { compileWith } from "$R/packages/workflow/test/fixture.ts";
const f = await compileWith([{ file: ".factory/workflows/s.yaml", data: {
  apiVersion: "factory/v1beta1", kind: "WorkflowTemplate", metadata: { name: "sre.min", version: 1 }, spec: {
    artifacts: { hypotheses: { type: "sre/incident_v1" } },
    gates: { citations_resolve: { kind: "builtin.citations_resolve", enforcement: "hard_mandatory" } },
    approvals: { oncall: { approvers: { static: ["user:reviewer"] }, binds_to: "hypotheses" } },
    stages: [
      { id: "investigate", kind: "agent", agent: "implement", permissions: "read_only",
        outputs: ["hypotheses"], gates: ["citations_resolve"] },
      { id: "approve", kind: "approval", policy: "oncall" },
    ] } } }]);
const r = await simulate(f.get("sre.min")!, { title: "t", repo: "acme/app" }, { gates: ["failed", "failed"] });
const n = (t: string) => r.events.filter((e) => e.type === t).length;
console.log(r.status, n("gate.pass_started"), n("gate.result_recorded"), n("approval.requested"));
// succeeded 0 0 1
```

## Appendix C: B2 reproduction

```ts
import { simulate } from "$R/packages/workflow/src/simulate.ts";
import { compileWith } from "$R/packages/workflow/test/fixture.ts";
for (const inputs of [undefined, ["yardstick"]]) {
  const f = await compileWith([{ file: ".factory/workflows/s.yaml", data: {
    apiVersion: "factory/v1beta1", kind: "WorkflowTemplate", metadata: { name: "perf.search", version: 1 }, spec: {
      defaults: { limits: { max_cost_usd: 10, max_hours: 1 } },
      artifacts: { yardstick: { type: "git/change" }, candidate: { type: "git/change" } },
      gates: { diff_limits: { kind: "builtin.diff_limits", max_files: 10, enforcement: "hard_mandatory" } },
      stages: [
        { id: "frame", kind: "agent", agent: "implement", permissions: "workspace_write", outputs: ["yardstick"] },
        { id: "search", kind: "loop", max_iterations: 1, until: "search.generation >= 1", body: [
          { id: "generate", kind: "fanout", width: 2, select: { strategy: "best_by", by: "-diff.lines" },
            stage: { kind: "agent", agent: "implement", permissions: "workspace_write",
              ...(inputs && { inputs }), outputs: ["candidate"] } } ] },
      ] } } }]);
  const r = await simulate(f.get("perf.search")!, { title: "t", repo: "acme/app" }, {});
  console.log(inputs, r.status, r.events.some((e) => e.type === "loop.completed"));
}
// undefined succeeded true
// [ 'yardstick' ] running false
```

## Appendix D: H1 reproduction

```ts
import { simulate } from "$R/packages/workflow/src/simulate.ts";
import { compileWith } from "$R/packages/workflow/test/fixture.ts";
const q = { kind: "command", run: "true", enforcement: "hard_mandatory" };
const f = await compileWith([{ file: ".factory/workflows/s.yaml", data: {
  apiVersion: "factory/v1beta1", kind: "WorkflowTemplate", metadata: { name: "perf.search", version: 1 }, spec: {
    defaults: { limits: { max_cost_usd: 50, max_hours: 8 } },
    artifacts: { candidate: { type: "git/change" } },
    gates: { quick: q, confirm_check: q },
    stages: [
      { id: "search", kind: "loop", max_iterations: 6, until: "search.generations_without_gain >= 2", body: [
        { id: "generate", kind: "fanout", width: 2, gates: ["quick"],
          select: { strategy: "best_by", by: "quick.speedup" },
          stage: { kind: "agent", agent: "implement", permissions: "workspace_write", outputs: ["candidate"] } } ] },
      { id: "confirm", kind: "gate", input: "candidate", gates: ["confirm_check"] },
    ] } } }]);
const m = (s: number) => ({ outcome: "satisfied" as const, metrics: { quick: { speedup: s } } });
const r = await simulate(f.get("perf.search")!, { title: "t", repo: "acme/app" }, { branchGates: {
  "search.generate.b1": [m(1.5), m(1.02), m(1.07)], "search.generate.b2": [m(1.01), m(1.1), m(1.03)] } });
for (const e of r.events as any[]) {
  if (e.type === "loop.completed") console.log("best", e.payload.best.hash);
  if (e.type === "gate.pass_started" && e.payload.stage.id === "confirm") console.log("confirm", e.payload.artifactHash);
}
// best sha256:addb960d2ea0…   confirm sha256:6759dd56fa3a…
```

---

## Recheck Addendum (`P4-R2Cr2`, `claude-sonnet-5-5`, commit `fc01e38b`)

- **Verdict:** **GO** for admitting Phase 4 Wave 2 to `main` (unlocks Phase 4 Wave 3 and Phase 5 Wave 2).
- **Closed:**
  - Original Wave 2 fixes (`da69c3f0`): `B1` (loop best-candidate handoff), `B2` (SRE workflow/stage wiring), `H1` (fresh confirm & holdout isolation), `H2` (continuous in-scope SLO recovery), `M2`–`M4` (calibration metrics/schema & duplicate/mismatched label rejection).
  - Final recheck fixes (`fc01e38b`): `N1` (operational `harness/transcript` & `harness/resume` excluded from whole-run restriction), `N3` (`/api/v0/work-items`, `/api/v0/ledger`, `/api/v0/runs/:id/events` restricted filtering), `H3` (required `hmacKey` in `onCallEscalation` + durable keyed opaque ref store, routing, dedup, and opaque Slack cards in `packages/cli` & `packages/slack`), and explicit Wave 3 `P4-15`/`P4-16` deferral gates recorded in `docs/phase-4/plan.md`.
- **Tracked for Wave 3 (`docs/phase-4/plan.md`):** `M1`/`N2`, production `H2`, `R1` (`GET /api/v0/events` filtering of restricted `work_item.created` events), and `R2` (production caller for 10-minute escalation + HTTP/CLI/UI caller for `resolveOpaqueRef`).
- **Checks:** 120/120 targeted tests passed on both Node 24.22.3 and Bun 1.4.5; `lint`, `workspace-imports:check`, and `typecheck` exited 0.
