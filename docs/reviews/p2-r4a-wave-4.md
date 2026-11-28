# P2-R1 review of Phase 2 Wave 4

> **Wave 4's P2-R1** (GPT-6.2 Astra), on the Claude-written code, at `f67d77f`. Below is the review as written, then the re-check P2-R1b.
> **What happened next:**
> - P2-F76, P2-F77 and P2-F78 fixed its findings;
> - lead commits `6e40feb` (L5) and `7a203bb` (H4, M8) fixed more;
> - P2-R1b (Astra, at `7a203bb`) found 2 highs and 4 mediums left, which P2-F80 and P2-F81 fixed;
> - P2-R1c re-checked that last round. Its result is in the plan's Wave 4 integration notes.


**Verdict: hold 2d.** Reviewed the integration tip of `phase-2/wave-4`, detached at `f67d77fdc31b6e21e70211d94dd244c13b23a312`. The most consequential defects concern which artifact a gate or approval checked, which model an attempt actually runs, and what spend admission sees.

| 2d check | Verdict at this revision |
| --- | --- |
| (1) Fanout, integrate and path reservations | **Partial.** The branch and merge gate paths are distinct, and F74’s tests now distinguish the merged change and a disqualified branch. Initial overlapping reservations use the context domain’s serialized decision. A renewal failure can leave a branch working after its paths are free (M2). Production reservation wiring belongs to P2-49. |
| (2) Spawn | **Partial.** Whole-list validation, dependency ordering, depth, cap, inherited requester and risk, deterministic child IDs, and restart between children have passing tests. A merged change unblocks a dependent. Completing a run without a merge does not. The coordinator does not authenticate all of a planned child’s content, and two qualified references lose information before execution (M3–M4). |
| (3) Profiles within policy | **Partial.** Literal selection, eligible-set intersection, ordered matching, and a disallowed rendered profile are covered. A named expression that fails to render can silently drop the profile (M5). The bundle pin is missing from the start event (L1). |
| (5) Previews and joining, coordinator half | **Partial.** Preview URL and identity checks, fenced delivery receipts across restart, exactly-once close events and unchanged report checks passed in coordinator fixtures. Fanout session discovery and guidance near lease expiry remain incomplete (M6–M7). |
| (6) Floors and group budgets | **Fail.** High findings H1–H6 break policy or accounting guarantees. The fresh SQLite admission race, stale digest, release, replay on a fresh store, scope ownership and multi-window override tests passed. The PostgreSQL race was skipped. |
| (7) Weekly findings | **Pass on the production append and restart paths tested.** A changed report for the same UTC week left one event, the group rollup tests passed, and a failed ordinary blob write retried. The exception classifier has a false-success case (L2). |

**Counts:** 6 High, 8 Medium, 5 Low. Across 35 targeted suites on each runtime, 426 passed, 1 skipped, 0 failed. The same optional PostgreSQL test accounts for both skips. The findings below distinguish code reads from executed probes.

## High

**H1 · P2-40a · A required gate can certify a different change from the one applied.** `packages/workflow/src/floors.ts:293`, `packages/workflow/src/state.ts:689`, `packages/workflow/src/scheduler.ts:643`. Compile credits an unconditional gate stage for its declared input. The reducer builds the gate pass from the gate stage’s own output or the latest change in the run. A gate stage normally produces neither change, so with two named changes it can verify the later one while the effect consumes the earlier one. The scheduler runs the hash saved on the pass. Fix the pass binding to use the declared input and check required-kind evidence against the actual effect input hash. Regression: produce two different changes, gate the first after both exist, and assert that the verifier and effect receive the same first hash. Evidence by source read.

**H2 · P2-40a · An automatic approval satisfies a human-only effector floor.** `schemas/v1beta1/team-policy.schema.json:118`, `packages/workflow/src/decide.ts:1872`, `packages/workflow/src/decide.ts:1896`, `packages/workflow/src/decide.ts:2951`. The schema requires a person. Automatic approval closes the record as satisfied, and both effector paths accept a satisfied binding without checking its auto flag. A matching artifact hash proves the binding but says nothing about who approved it. Require human satisfaction for a guarded effector and leave its approval actionable until a person decides. Regression: with earned autonomy and a guarded effector, assert zero effector calls until a human satisfies the binding. Evidence by source read.

**H3 · P2-40a · The protected-path check can inspect a different artifact from the approval.** `packages/workflow/src/decide.ts:1605`, `packages/workflow/src/decide.ts:2950`, `packages/workflow/src/state.ts:1543`. An approval can bind a particular artifact or several artifacts. The never-auto check examines only the most recently recorded git change in the entire run. A protected change can therefore receive automatic approval when a later unrelated change has ordinary paths. Check every bound git change by hash, treating unknown paths as requiring a person. Regression: bind the earlier of two changes where only the earlier one touches a protected path. Repeat with a multi-artifact binding. Both should wait. Evidence by source read.

**H4 · P2-40a · The harness default model escapes the team allow list.** `packages/workflow/src/floors.ts:416`, `packages/workflow/src/decide.ts:1586`, `packages/agent-stage/src/executor.ts:1321`, `packages/cli/src/up-model-proxy.ts:426`. With no model at any configuration layer, compile and stage admission skip the model check. Both the executor and proxy grant subsequently select a concrete harness default. An allowed harness can thus run a provider or model the pinned policy excludes. Resolve and validate the effective model before minting the grant or starting the attempt, including defaults selected by judges. Regression: select an allowed harness, omit the model, and configure a policy excluding its default. Assert refusal before assignment. Evidence by source read.

**H5 · P2-40a · Re-admission and the budget book use different group memberships.** `packages/workflow/src/decide.ts:1180`, `packages/workflow/src/budget-book.ts:96`, `packages/workflow/src/budget-book.ts:192`, `packages/budgets/src/admission.ts:111`. After a blocked run’s repository changes groups, retry or a timer checks today’s owners. A successful reservation and subsequent spend still carry the original groups from run creation. A second run can then consume the same remaining capacity in the new group. This affects already-blocked work even in a database created on this revision. Use one membership decision for checking, recording and replaying each reservation. Keep the ledger’s creation-time ownership separately if necessary. Regression: regroup a blocked run, retry it, then submit a second run that fits alone. Assert that the limits just checked include the first hold and spend after restart. Evidence by source read.

**H6 · P2-40a · Upgrading an existing store loses current-window spend for admission.** `packages/workflow/src/domain.ts:167`, `packages/core/src/projections.ts:48`, `packages/workflow/src/budget-book.ts:121`. The new global projection starts empty when its row is absent. Installing the definition does not fold older events, and stage completion for a run missing from the book is ignored. An upgraded factory can admit against zero repository spend even when this month’s historical stage events already exhaust its budget. Core’s replay comparison computes rebuilt state but does not install the row. Add a versioned, transactionally installed backfill before admission is enabled. Reconstruct attributable spend even for old events with no group list. Regression: reopen a pre-Wave-4 store with measured spend and an open run, record further usage, and compare both admission and the installed book against a full fold. Evidence by source read.

## Medium

**M1 · P2-40a · Offline validation and production compile disagree on the built-in template.** `packages/cli/src/validate.ts:231`, `packages/cli/src/up-admission.ts:39`, `packages/workflow/src/compile.ts:247`. On an initialized repository serving only its standalone verify workflow, offline validation returned success and no problems. The coordinator’s actual compile rejected `builtin:dev.issue-to-pr@1` for the same policy. Its unused built-in was enough to prevent submitting the repository workflow. Share the template-selection rule and production compile options. Regression: compare the CLI response to `wireAdmission().compile` on that fixture. The parity test at `packages/cli/test/validate-team-policy.test.ts:64` currently uses the CLI’s own compile helper as its oracle. Probe P1.

**M2 · P2-40b · Losing a reservation still produces a successful worker renewal.** `packages/workflow/src/dispatch.ts:3181`, `packages/workflow/src/dispatch.ts:3474`, `packages/context/src/domain.ts:382`. After renewing the worker lease, a failed path heartbeat is logged or times out. Renewal still gives the worker the new deadline. A context outage lasting beyond the reservation TTL leaves that worker active while a second branch may acquire the paths. The initial reserve is transactional. The lifetime mismatch occurs after grant. Bound a successful renewal to confirmed path ownership or stop/requeue the attempt when its last confirmed reservation expires. Regression: fail heartbeats across one TTL, recover the context service, and check that two active workers cannot hold overlapping assignments. Evidence by source read.

**M3 · P2-40b · A planned child’s identity is checked, but its work can differ from the plan.** `packages/workflow/src/spawn.ts:358`, `packages/workflow/src/coordinator.ts:234`, `packages/workflow/src/coordinator.ts:257`. While the parent is at spawn, the coordinator validates the child key, then takes the workflow, repository, title, body and params from the request. The inherited requester and risk are genuine even if that work differs from the planned task. The public web parser excludes spawn and supplies its own key, which limits exposure. The internal coordinator entry point still accepts an inconsistent request. Derive the child request from the recorded plan and task blob, or verify the canonical request before creation. Regression: at a still-pending planned child, submit a request with a mismatched template or task content and assert refusal with no child created. Existing tests cover unknown keys and submissions after the parent leaves. Evidence by source read.

**M4 · P2-40b · Spawn loses the task producer and the resolved child workflow version.** `packages/workflow/src/compile.ts:742`, `packages/workflow/src/decide.ts:3586`, `packages/workflow/src/decide.ts:3624`, `packages/workflow/src/spawn.ts:465`. Compile checks the producer in a qualified task-list reference, but planning reads the latest artifact under the unqualified name. Compile also resolves the version of the child workflow, but the plan records the original selector. A later producer can substitute its list, and a deployment between child creations can give siblings different workflow versions. Resolve the task artifact by producer and persist the resolved child template. Regression: use two producers of the same output name, then restart after creating one child with a newer child workflow available. Assert the qualified list hash and identical intended template versions. Evidence by source read.

**M5 · P2-40a · An unrenderable named profile silently becomes no profile.** `packages/workflow/src/decide.ts:1541`. A rendering error, non-string value or empty result returns a successful empty choice. The stage proceeds without the explicitly requested profile, including its resources. Return a selection error and block before queuing the attempt. Regression: a named profile expression referencing an absent value must produce `policy_denied` and no assignment. A completed expression naming an ineligible profile already has coverage. Evidence by source read.

**M6 · P2-43 / P2-48 · A running fanout can have no joinable session.** `apps/web/src/model/session.ts:263`, `packages/cli/src/up-wave4-sessions.ts:33`. The UI filters out all branch attempts, suppressing the stream and guidance form even when the coordinator accepts guidance. Independently, the server wrapper stores only one lease per run. Closing the selected branch deletes the run’s lookup despite another live branch. Opening A and B, then ending B, returned no active lease. Track all live leases and give the UI an explicit branch/view selection consistent with the coordinator’s broadcast guidance. Regression: join a fanout with two active branches, end the selected one, and join the survivor before it emits another event. Probe P2 and UI source read.

**M7 · P2-40b · Live guidance can be accepted after lease expiry and before the sweep.** `packages/workflow/src/decide.ts:4776`. The action checks the projected phase and lease presence, while authoritative expiry is in the core lease table. A stopped worker remains projected as leased until reclaimed. Guidance can therefore be reported as sent when delivery is already impossible. Verify the live lease in the action transaction, including for each targeted branch. Regression: advance the fixture clock past expiry without sweeping. Guide must return `not_applicable` and emit nothing. A genuinely renewed lease must still accept guidance past its original deadline. Evidence by source read.

**M8 · P2-00d / P2-40a · An accepted never-auto path pattern can be discarded at enforcement.** `schemas/v1beta1/team-policy.schema.json:152`, `packages/workflow/src/decide.ts:1610`. Policy validation accepts glob strings whose brace expansions exceed the matcher’s limit. At approval the implementation takes only the successfully parsed globs and ignores the invalid list. A policy author receives no indication that the path restriction cannot apply. Validate with the actual matcher when loading/setting the policy and fail closed on an invalid pinned policy. Regression: an otherwise valid pattern exceeding the expansion cap must generate a policy diagnostic. Probe P3.

## Low

**L1 · P2-40a · The audit event omits the selected bundle pin.** `packages/workflow/src/decide.ts:3783` and `:5366`, ADR-0019 §7. The branch and ordinary stage-start emitters include profile and selection method but omit the declared `bundleDigest`. Emit the profile’s pinned ARR digest when present. Test a bundled profile on both stage types and compare the digest to the request’s pin. Evidence by source read.

**L2 · P2-44 · An unrelated key conflict can mark an unwritten findings report complete.** `packages/cli/src/up-findings.ts:113`, `packages/server/src/core-source.ts:114`. The suffix match covers errors thrown while mining or storing either blob, in addition to the append. A fake blob store raising an error ending in `: key-conflict` produced `reported` with zero appends. The production append’s genuine duplicate message matches correctly. Restrict duplicate handling to the specific findings append and its key, preferably with a structured error. Test that a blob failure with the same suffix returns failed and the next tick retries. Probe P4.

**L3 · P2-40a · A malformed policy export validates as no policy.** `packages/cli/src/checks/team-policy.ts:92`. A document containing just a positive version and no policy returns success, skipping every floor. Validate the exported envelope shape, reserving the empty case for a legitimate version-zero response. Regression: a positive-version export with no document must return a policy diagnostic. Probe P3.

**L4 · P2-40a · Re-admission can misstate the reservation basis.** `packages/workflow/src/decide.ts:1087`. A hold originating from an estimate equal to or capped at the run limit is recorded as `run_limit` after retry. A real zero estimate becomes `none`. The amount is correct, but the durable explanation changes. Persist the original basis with a refused admission. Regression: compare the basis of an immediately admitted run against an equivalent blocked-then-retried run. Evidence by source read.

**L5 · P2-00d / P2-40a / P2-40b · The public descriptions promise unsupported configuration.** `schemas/v1beta1/team-policy.schema.json:164`, `schemas/v1beta1/stage.schema.json:208`, `packages/workflow/src/decide.ts:1466`, `schemas/v1beta1/stage.schema.json:424`, `packages/workflow/src/compile.ts:769`. ADR-0019 describes rendering harness/model templates at stage start. Their schemas currently take literal selectors, and resolution passes those strings through. The spawn schema also says inputs are handed to the child, although compile deliberately refuses them. Align the supported syntax and descriptions, keeping the existing spawn restriction explicit unless input transport is implemented. Test the documented examples against schema, compile and resolution. Evidence by source read.

## Other checks and limits

- ADR-0019 conditions 1 and 2 fail as detailed above. Condition 3 passed on fresh SQLite. The PostgreSQL adapter takes a transaction-scoped advisory lock before the projection read (`packages/store/src/index.ts:189`, `packages/store/src/migrate.ts:18`). This review did not exercise that database. Condition 4 passed for a changed digest and a resubmit with the same key. Condition 5 passed for release and restart on the new format. Condition 6 passed for actor ownership and the recorded list of further windows.
- Admission reserves the capped estimate, falls back to the run limit, then zero. Stage usage shrinks the hold. The UTC-boundary timer and a user retry both call admission. Ownership is admin for group/team windows and maintainer for workflow/repository windows, with the owner in solo mode. The creation-time group field feeds ledger entries, and legacy entries without it remain ungrouped.
- ADR-0020 coordinator tests covered preview origin, range and node ownership, WhoIs user resolution and directory read permission, ordinary and branch closes, restart, refusal of stale fences, per-key guidance receipts, sender authorization within the decision transaction, and report/gate/approval binding after guidance. Live-session tests cover report, hand-back, expiry, cancel and restart. Lost worker delivery evidence can still be reported as undelivered, as the lead’s notes state.
- Web tests covered role gating, stale policy editing, safe HTTP(S) preview links opening in a new tab, and rejection of session messages with a different run ID. No interactive browser was run. The production route still checks authority. The F74 context and request-option suites passed with recorded inputs. Catalog resolution reads the checkout’s startup HEAD. Both local and remote gateway mint paths apply bundle-server narrowing. The replica composes the policy domain and reads the current core after a rebuild. Worker preflight warns about missing configured images. These wiring checks were source reads.
- The Wave 4-0 schema diff adds optional fields, definitions, event types and fixtures. The targeted contract and fixture suites passed. No removed formerly valid schema field was identified. The named coordinator/index lane extensions are recorded in the lead’s notes. No new runtime-specific production API or credential was identified in the reviewed changes.
- The full repository check includes excluded code and live-service suites. It was not run. PostgreSQL, Docker, SSH, tailnet, browser, model and forge behavior were not exercised. The factory-net binary was built offline with the cached Go 1.27.4 toolchain and was never started.

## Known, being wired

P2-49 owns production path-reservation attachment and the overlap integration test, custom preview-port propagation, transport-proved tailnet names, context paths and supported seeds, the tasks-output prompt/executor/scripted simulator, blocked path display, workflow README, floor explanations and the duplicate budget-window calculation. These items are excluded from finding counts. M2 concerns the behavior of an already attached reservation port.

## Reproduce

From the reviewed checkout, using zsh. No network, service, or live agent is required.

```sh
git switch --detach f67d77f
source ~/.nvm/nvm.sh && nvm use
export DOCKER_HOST=unix://<tmp>
unset SF_TEST_POSTGRES_URL
bun install --offline --frozen-lockfile --ignore-scripts
A=(packages/workflow/test/{admission,floors,floors-props,spawn,live-guidance,live-guidance-checks,reservations,contract-wave4}.test.ts packages/ledger/test/{findings-report,findings-schedule}.test.ts packages/cli/test/{up-admission,up-findings}.test.ts apps/web/test/wave4-*.test.ts)
B=(packages/workflow/test/{profiles-policy,previews,stale-policy,dispatch-request-options}.test.ts packages/agent-stage/test/context.test.ts packages/cli/test/{up-context-prompt,validate-team-policy}.test.ts packages/ledger/test/{groups,run-groups}.test.ts)
C=(packages/contracts/test/{team-policy,fixtures,examples,schemas,envelope-schema}.test.ts)
for batch in A B C; do
  files=("${(@P)batch}")
  bun test "${files[@]}"
  ./node_modules/.bin/vitest run "${files[@]}"
done
# A: 218 passed, 1 skipped. B: 99 passed. C: 109 passed. Same on each runtime.
D=$(mktemp -d /tmp/p2-r1.XXXXXX)
R=$PWD
(cd go/factory-net && GOTOOLCHAIN=local GOPROXY=off GOSUMDB=off ~/go/pkg/mod/golang.org/toolchain@v0.0.1-go1.27.4.darwin-arm64/bin/go build -o "$D/factory-net" ./cmd/factory-net)

# P1: the CLI validates the standalone workflow, production also considers the built-in.
(cd "$D" && bun "$R/packages/cli/src/bin.ts" init --no-editor)
mv "$D/.factory/workflows/dev.issue-to-pr.yaml" "$D/unused-workflow"
sed -i '' 's/workflow: dev.issue-to-pr$/workflow: verify.pull-request/' "$D/.factory/factory.yaml"
echo '{"apiVersion":"factory/v1beta1","kind":"TeamPolicy","spec":{"floors":{"approvals":{"before_effectors":["github.open_pull_request"]}}}}' > "$D/policy.json"
(cd "$D" && bun "$R/packages/cli/src/bin.ts" validate --json --team-policy policy.json)
D="$D" bun -e 'import {wireAdmission} from "./packages/cli/src/up-admission.ts"; import {agentLoader,EFFECTOR_SHAPES} from "./packages/cli/src/up-agents.ts"; import {readFactoryDir,digestOf} from "./packages/workflow/src/index.ts"; const dir=process.env.D+"/.factory"; const policy=await Bun.file(process.env.D+"/policy.json").json(); const r=await wireAdmission({documents:readFactoryDir(dir).value,loadAgent:agentLoader(dir),effectors:EFFECTOR_SHAPES.map(x=>x.name)}).compile({version:1,digest:digestOf(policy),policy}); console.log(r.ok,r.error?.map(x=>[x.file,x.code]))'
# CLI true, no diagnostics. Coordinator false, builtin:dev.issue-to-pr@1 team_policy_approval_before.

# P2: run-to-lease lookup after one of two branches ends.
bun -e 'import {liveSessions} from "./packages/cli/src/up-wave4-sessions.ts"; const s=liveSessions(); for(const leaseId of ["a","b"]) s.ring.open({runId:"r",leaseId}); s.ring.end("b"); console.log(s.activeLease("r")??null)'
# null

# P3: compare accepted policy shapes with what is enforced.
bun -e 'import {loadTeamPolicy} from "./packages/cli/src/checks/team-policy.ts"; console.log(loadTeamPolicy("test.json", JSON.stringify({version:3})))'
bun -e 'import {parseGlobs} from "./packages/gates/src/glob.ts"; import {loadTeamPolicy} from "./packages/cli/src/checks/team-policy.ts"; const paths=["{one,two}/".repeat(10)+"*.md"]; const p={apiVersion:"factory/v1beta1",kind:"TeamPolicy",spec:{floors:{never_auto:{paths}}}}; console.log(loadTeamPolicy("policy.json",JSON.stringify(p)).ok,parseGlobs(paths).globs.length)'
# Positive version accepted without a policy. Pattern accepted, zero parsed globs.

# P4: only a conflict on the findings append should count as success.
bun -e 'import {wireFindings} from "./packages/cli/src/up-findings.ts"; let calls=0; const s=wireFindings({source:{ledger:async()=>[],append:async()=>{calls++}},blobs:{put:async()=>{throw new Error("storage: key-conflict")}},onWarning:()=>{}}); console.log((await s.tick()).status,calls); await s.close()'
# reported 0
```


## Re-check: P2-R1b Wave 4 re-check

**No-go for 2d at `7a203bb22999c9b1ef75de2ffc6a4f0c15865fbf` (detached).** Two High and four Medium findings remain in the reviewed changes. The 22 targeted suites passed on both Node 24.22.3 and Bun 1.4.5, with 225 passes and one optional PostgreSQL skip per runtime.

## Outstanding findings

1. **High · Required gate credited without a result.** `packages/workflow/src/decide.ts:2075` credits every gate listed on a cleared pass, looking up its configured kind even when it has no result. A pass can stop before a required advisory gate runs. After a person waives the earlier soft-mandatory failure, `reconsider` at line 2709 can advance. The hash matches, but nothing of the required kind checked it. Count actual results for that hash, respecting each gate's enforcement. Run missing required checks when reconsidering. **Regression:** use a pass with a recorded waiver and an unexecuted required advisory gate. The effect must wait for that gate's result. Source-traced through the verifier's skipped-tier path at `packages/gates/src/engine.ts:641`.
2. **High · The model proxy can grant a different model from the policy pin.** `packages/workflow/src/dispatch-request.ts:234` uses the stored default. `packages/cli/src/up-model-proxy.ts:426` recomputes it from the installed registry when minting the lease token. After a registry change, a resumed workflow can lose access to its approved model and gain access to one outside its policy. A pure call with a saved pin returned only the installation's different default in the token scope. Resolve both from the same pinned config and check the final grant against policy. **Regression:** restore a compiled workflow whose pin differs from the installed default and compare the actual token scope with the request.
3. **Medium · Core can honor a fence after its path reservation expires.** `packages/workflow/src/dispatch.ts:1043` computes a relative TTL before entering core's transaction. Core preserves an already-later expiry (`packages/core/src/leases.ts:189`). The reply is clipped at dispatch line 1064, but access grants get core's expiry at line 3606. The report path at line 2968 also calls `takeUp(rec)` without the reservation deadline. A delayed report can therefore be accepted after those paths become available to another attempt. The two-hour lease / one-hour reservation fixture explicitly leaves core time remaining, then calls renew before checking anything else. Apply the current reservation expiry as a renewable absolute limit inside the transaction for handout, access and report admission. **Regression:** advance that fixture past the reservation and check core, access and report admission *before* another renewal or sweep. Also delay a normal-TTL renewal's transaction. Source-traced.
4. **Medium · Retry drops owning groups that have no limit yet.** `packages/workflow/src/budget-book.ts:132` reconstructs membership from reservation scopes, but `packages/budgets/src/admission.ts:213` records only scopes with a configured limit. An owning group disappears on retry even if ownership never changed. Adding a limit later in the same window then misses that run's hold and spend. A reducer probe returned an empty group list for the retried reservation. Persist all admission-time group IDs separately from the limited scopes, and backfill where history permits. **Regression:** retry a run while its owning group has no limit, add a limit, reopen the store and check the next admission against the original hold and usage.
5. **Medium · A qualified producer disappears when two stages emit identical content.** `packages/workflow/src/spawn.ts:100` and `packages/workflow/src/decide.ts:1522` resolve qualified references through artifact versions. `recordArtifact` at line 2283 deduplicates an unchanged name and hash across stages, so the second producer has no version entry. In the two-producer fixture, changing only the fixture to return identical task lists made `revise.tasks` produce no spawn plan. Preserve the producer-to-hash binding from each stage's submission independently of content deduplication. **Regression:** use identical outputs from two stages, reference the second, and repeat after restart. Cover both task lists and qualified gate inputs.
6. **Medium · Serializing a valid task list can make it unreadable to the coordinator.** `packages/agent-stage/src/executor.ts:1708` stores indented JSON after checking the size of the incoming file. `packages/workflow/src/engine.ts:344` skips stored JSON over 262,144 bytes. An offline 14-task case passed validation at 262,000 input bytes and serialized to 262,485 bytes. The agent can submit it successfully from collection, then the coordinator refuses the outcome as an unreadable task list. Enforce the limit on the final UTF-8 bytes during collection, or use compact serialization that fits. **Regression:** pass that boundary case through collection, blob loading and submission.

## Assigned findings

“Red” means an assertion failed with the earlier implementation or a targeted reversal in scratch. “Diff” means I checked the assertion against the changed code. “Partial” identifies a remaining case above.

| Finding | Task | Fixed? | Evidence |
|---|---|---|---|
| R1 H1 | F76 | Partial | The verifier and effector receive the first of two distinct hashes. Before the change the reducer selected the latest. Missing-result case in finding 1. |
| R1 H2 | F76 | Yes | Guarded-effector test waits for a person. Diff shows the earlier decision accepted any satisfied approval, including auto. |
| R1 H3 | F76 | Yes | Earlier protected change, multiple bindings and unknown paths all wait. Diff shows the previous code examined the latest change only. |
| R1 H4 | F76 + 7a203bb | Partial | Compile, stage admission and request tests cover the default. The old request omitted it. Proxy scope still diverges in finding 2. |
| R1 H5 | F76 | Partial | Regrouping to a group with a limit now holds and spends there after restart. Red with the old book. Finding 4 covers an owner with no limit yet. |
| R1 H6 | F76 | Yes | SQLite upgrade, open-run usage, version bump and read-only replica followed by ingest all passed. All four assertions failed with the previous projection store. |
| R1 M1 | F76 | Yes | Original P1 now gives the same built-in workflow and approval-floor diagnostic through CLI and coordinator. Original review observed different outcomes. |
| R1 M2 | F77 + dae3063 | Partial | Outage tests cap the worker reply and the next renewal requeues. The old renewal returned a full TTL. Finding 3 covers operations before that next renewal. |
| R1 M3 | F77 | Yes | Pending child content is checked against the plan and blob. Diff shows the old coordinator checked identity only, which fails the mismatched-content assertion. |
| R1 M4 | F77 | Partial | Distinct producers and the resolved child version survive restart. Earlier-list restart test red with old engine. Identical producers fail in finding 5. |
| R1 M5 | F76 | Yes | An unrenderable named profile blocks before assignment. Red with prior decider. |
| R1 M6 | F78 | Yes | Original P2 returns surviving lease `a`. Tests join retained tails and newly opened branches. Old lookup returned null. |
| R1 M7 | F77 | Yes for core lease expiry | Expired, renewed, replaced and mixed fanout leases are checked against core's rows inside the action transaction. The old projection-only decision would send to the unswept expired lease. Finding 3 limits what that row proves about paths. |
| R1 M8 | F76 + 7a203bb | Yes | P3 reports invalid policy. Directory write and pinned-policy tests cover refusal and human review. Old path discarded the invalid pattern. |
| R1 L1 | F76 | Yes | ARR digest matches the pin for ordinary and branch starts. Red with prior decider. |
| R1 L2 | F78 | Yes | P4 returns failed with zero appends. Both retry and key-specific tests red with prior handler. |
| R1 L3 | F76 | Yes | P3 rejects version 3 without a policy. Previous loader returned success. |
| R1 L4 | F76 | Yes | Immediate and retried admissions preserve the basis. Red with prior decider. Historical timers without the basis use the documented fallback. |
| R1 L5 | 6e40feb | Yes, documentation | Compared both schemas, generated descriptions and ADR with compile behavior. Spawn-input refusal test passes. No regression assertion checks prose, so reverting only these descriptions leaves runtime tests green. |
| R2 M2 | F74 | Yes | Original D3's old expectation fails on the prefixed heading and body. Current multiline formatting tests pass. |
| R2 M4 | F74 | Yes, test coverage | Winning branch and merged-tree assertions passed in the initial Bun batch. Diff shows including the disqualified smallest branch or verifying either component tree would fail those assertions. |
| R2 L6 | F74 | Yes | Original D1/D2 find no seeded item. Current tests cover scope and include checks for seeds and related records. |
| R2 L7 | F74 | Yes | Builder and renderer cap tokens and bound briefing paths. Renderer cap assertion red with only the clamp removed. |
| R3 H1 | P2-49 | Yes | Auth → grant → preview tests pass using Go golden data. Original probe used `dnsName`, absent in the Go WhoIs contract, and threw. Changing that field to `name` yielded both names. Old grant omitted them. |
| R3 H2 | P2-49 | Yes | Original projection probe shows budget data on run and Inbox. Red with prior projection. |
| R3 H3 | P2-49 + a06d4b4 | Yes for wiring | Diff shows startup attaches the context reservation port before sweep. Removing the attachment lets the second run through, contradicting the integration assertion. Domain overlap and projected conflict-path tests pass. |
| R3 M2 | P2-49 | Yes for wiring | Range parser test passes. Diff shows startup passes the parsed range to the dispatcher. Removing the call leaves the default active and reverses the integration test's expected port decisions. |
| R3 M5 | P2-49 | Yes | Original projection probe lists the created child. Live projection and replay tests red with the prior projection. |

## Reproduce

Scratch copy and test logs are in `<scratch copy>`. The reviewed checkout has no source edits or commits. The initial Bun fanout test ran its local loopback fixtures before I stopped the batch. I excluded both listener-based suites from the network-denied rerun. Original R2 probe C also needs listeners and was checked against the integrated assertions. No external endpoint, real forge, model, Docker or PostgreSQL was used. An inventory command listed top-level names in the excluded directory. No files there were read.

```zsh
cd <scratch copy>
source ~/.nvm/nvm.sh && nvm use
export DOCKER_HOST=unix://<tmp>
unset SF_TEST_POSTGRES_URL
offline() { sandbox-exec -p '(version 1)(allow default)(deny network*)' "$@"; }
files=("${(@f)$(cat offline-suites)}")
offline bun test --timeout 30000 $files
offline ./node_modules/.bin/vitest run --maxWorkers=2 --testTimeout=30000 $files
zsh probes.zsh                     # R1 P1–P4, network denied per command
offline bun test packages/cli/test/r2-d.test.ts   # all 3 old expectations fail
offline bun r3.ts                  # R3 H1/H2/M5 with Go's WhoIs field name
offline bun accounting-model-size.ts
offline bun test -t 'reads the later stage' packages/workflow/test/equal-producer.test.ts
```

The last command fails because the expected child is absent. `before-*.log` holds the scratch reversals, including the actual assertion failures for the budget book, backfill, basis, bundles, findings, earlier task lists, budget/child projections and render cap. The separate whole-renderer replacement failed at import and was excluded as evidence. The factory-net binary built offline using the cached Go 1.27.4 toolchain. Full repository, live service and PostgreSQL checks remain outside this re-check.
