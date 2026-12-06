# P5-R3: Phase 5 Wave 3 and final Phase 5 release audit

- **Date:** 2026-12-05
- **Reviewer:** `claude-opus-5-5`, independent cross-vendor release reviewer. Sol and Astra (Codex) built the code; the Lead integrated it.
- **Candidate:** `1f50557c` (`phase-5/wave-3`), base `main` @ `e0e20a0d`. Range `e0e20a0d..1f50557c`: 53 files, +7305/−9. Every commit in the range is DCO signed off, including the merges.
- **Scope:** `P5-P2` (neutral Orchestrator port), `P5-11` (Temporal adapter), `P5-12` (multi-repo change groups), `P5-I3` (hosted coordination wiring and the P5-R2r N1/N2 closures), `P5-13` (enterprise conformance/chaos matrix and `qualify.ts`).
- **Method:** read-only source audit against ADR-0027, plan §§4–6 and P5-R2r, plus the verification commands below. One throwaway probe ran against the local orchestrator; it was written outside the tree and deleted, and is reproduced under H1. No source, config, schema or test file was changed. No live cloud, model, forge, IdP, NATS, Temporal, Kubernetes or Docker calls were made.

## Verdict

### 1. Engineering: merge into `main`: **CONDITIONAL GO**

The Wave 3 code is additive and opt-in. All of it is disabled by default:

- `apps/hosted/src/bin.ts` sets neither `governance` nor `coordination`.
- The `/coordination` route returns 404 unless `HostedOptions.coordination` is set (`apps/hosted/src/index.ts:547-556`).
- Nothing outside tests constructs `createTemporalOrchestrator` or `createChangeGroupCoordinator`.
- The solo import graph stays free of `@temporalio/*`, `@agentrail/orchestrator-temporal`, NATS and Kubernetes (`scripts/ci/phase5-import-graph.test.ts` passes).

Lint, workspace imports, typecheck, license check and every targeted suite pass on both runtimes.

**Conditions for the merge:**

1. No production composition root may set `HostedOptions.coordination` until H1 and H2 are fixed.
2. Record H3 in plan §6 as a tracked residual. P5-11 contains no Temporal SDK or server integration, so the `temporal` capability cannot be enabled from this code.
3. Track M1–M3 in plan §6 next to N1/N2/M3/M4.

### 2. Enterprise live-capability enablement: **NO-GO. All 14 capabilities stay OPEN and disabled.**

`qualify.ts --json` reports `fixtureStatus: pass`, `liveStatus: skipped` and `enabled: false` for all 14 capabilities. No live driver was configured. Under ADR-0027 §"Not verified" and plan §4 (13/R3), a skipped live gate leaves its capability disabled. The §5 **Release** gate also needs Lead-run work that has not been done: serial live tests, a cell-backup restore under the same residency constraints, and solo/peer smoke tests with enterprise services absent.

| Gate | Capability | Fixture | Live | Enabled | Blocking items beyond live qualification |
| --- | --- | --- | --- | --- | --- |
| Foundations | nats | pass | skipped | **false** | none |
| Foundations | kubernetes | pass | skipped | **false** | CNI/CSI/RuntimeClass combination not chosen (§6) |
| Foundations | residency | pass | skipped | **false** | jurisdictions/cells not recorded (§6); cell-backup restore not run |
| Foundations | scim | pass | skipped | **false** | none |
| Collaboration & identity | forges | pass | skipped | **false** | none |
| Collaboration & identity | jira | pass | skipped | **false** | **M3** (P5-R2) uncertain-return lock still open |
| Collaboration & identity | teams | pass | skipped | **false** | none |
| Collaboration & identity | id-jag | pass | skipped | **false** | none |
| Execution | native-macos | pass | skipped | **false** | **M4** (P5-R2): no Virtualization.framework driver |
| Execution | native-windows | pass | skipped | **false** | **M4** (P5-R2): no Hyper-V/WSL2 driver |
| Execution | model-withdrawal | pass | skipped | **false** | N2 regression test (**M2**); P5-R2r N3/N4 |
| Coordination | temporal | pass | skipped | **false** | **H3** (no Temporal integration), **H1**, **H2**, **M1** |
| Coordination | change-groups | pass | skipped | **false** | **H1** (shares the hosted route); no production forge binding |
| Release | solo-absence | pass | skipped | **false** | Lead's solo/peer smoke tests with enterprise services absent |

## Verification

Environment: macOS 27.2 arm64, Node v24.22.3 (`nvm use`), Bun 1.4.5, `TMPDIR=/tmp`.

| Command | Result |
| --- | --- |
| `bun install --frozen-lockfile` | exit 0, 737 packages, lockfile unchanged |
| `bun run lint` | exit 0: 0 errors, 332 warnings and 500 infos across 2393 files (P5-R2r recorded 278/469) |
| `bun run workspace-imports:check` | exit 0: "all imports respect package boundaries" |
| `bun run typecheck` | exit 0, all seven `tsc` projects, including the new `spikes/enterprise/tsconfig.json` |
| `bun run license:check` | exit 0: "810 installed packages use allowed licenses" |
| `npx vitest run packages/workflow/test/orchestrator-parity.test.ts packages/orchestrator-temporal/test packages/change-groups/test apps/hosted/test/phase5-coordination.test.ts spikes/enterprise/test scripts/ci/phase5-import-graph.test.ts` | exit 0. **13 files, 65 passed**, 0 skipped |
| `bun test` (same paths plus `scripts/release/packaging.test.ts`) | exit 0. **72 pass / 0 fail**, 506 `expect()` calls, 14 files |
| `bun run spikes/enterprise/scripts/qualify.ts --json` | exit 0. **14/14 fixture pass, 14/14 live skipped, 0/14 enabled**. Every row has `cleanup.ok: true` and the skip text "Live environment unconfigured (SF_ENTERPRISE_<CAP>_TARGET and SF_ENTERPRISE_<CAP>_DRIVER required)". No target, driver path or credential appears in the output. |
| `DOCKER_HOST=unix:///tmp/sf-no-docker.sock bun run check` | lint, workspace imports, typecheck and `ui:check` pass. `bun run test` (Vitest, Node 24): **1 failed / 6313 passed / 177 skipped**, 667 files, exit 1. The failure is a 5000 ms `TestTimeoutError` in `packages/cli/test/phase4-e2e/publication.test.ts:15`, a file the range does not touch (`git diff --stat e0e20a0d..HEAD -- packages/cli packages/effectors` is empty). Rerun alone it passes (1/1). I record it as load-dependent flakiness, not a regression, but the Lead should confirm on the serial run. `check` stopped before `test:bun`, so I ran it separately (next row). |
| `DOCKER_HOST=unix:///tmp/sf-no-docker.sock bun run test:bun` | exit 0. **6297 pass / 182 skip / 0 fail**, 6479 tests across 662 files |

The Node 24 supervised-worker test (`packages/orchestrator-temporal/test/worker-rpc.test.ts:17`) ran under both runners: `qualify.ts` fails closed on any skip, and both runners reported zero skips. It covers `SIGKILL`, restart, and zero duplicate effects.

`spikes/enterprise/test/qualify.test.ts:48-98` covers the `--require` exit code and keeps the `test-token-*` driver errors out of the report.

## Disposition of P5-R2r residuals

| Item | Status | Evidence |
| --- | --- | --- |
| **N1**: auto-submission final writer does not recheck model withdrawal | **Closed** (Low residual L4) | `createAutonomySubmissionAuthority` takes an optional `assertEffect(tx, request)` (`packages/server/src/autonomy/submission.ts:58`). It runs inside the same `withScope` writer transaction as `resolve`. A `false` return or a throw fails closed into `awaiting_human` (`:107-120`). `createBrokerSubmissionFence.submit(request, signal)` now passes the reconcile `AbortSignal` into `withAuthority` (`:199-204`), which refuses an already-aborted signal and aborts the accept controller (`:119, :155-163, :174-177`). Test: the withdrawal commits after the `effect.requested` handoff and before broker `withScope`, and the result is `accepted === 0` with `awaiting_human` (`apps/hosted/test/phase5-coordination.test.ts:565-829`). Residual: the hook is optional, no production root composes it, and abort propagation has no test (L4). |
| **N2**: hosted restart settlement cancels a landed run without `change.resolved` | **Partially closed** (M2) | `settleWithdrawal` now reads `receipts.get(runId)` or the durable `checkpoint applied/<runId>`. When a receipt exists it appends `change.resolved` (merged, approval-bound hash) before cancelling. Without a receipt, a run in `applying`/`stalled` is cancelled with reason `model_withdrawn_outcome_unknown` and the reason is written to `budget.settled/<runId>` (`apps/hosted/src/coordinator.ts:1016-1043`). This matches the canceled-run branch of `settleApplied` (`:390-407`). **No test exercises either branch**: `grep -rn "settleWithdrawal\|model_withdrawn_outcome_unknown" apps/hosted/test` finds nothing. The `outcome_unknown` branch does not call `executor.reconcile`, and it clears the recovery queue key (`:1039`), so nothing reconciles that effect afterwards. |
| **M3** (Jira) / **M4** (native drivers) | Open, tracked | Plan §6 lists both. The capabilities stay disabled (table above). |
| **N3/N4/N5** | Open, unchanged | Not in the Wave 3 range. N3 and N4 remain preconditions for enabling model withdrawal. |

## Findings

### Blocker

None for the merge, provided the conditions above hold.

### High

**H1: Hosted orchestrator routes take `coordinatorEpoch` from the client, and the local adapter accepts epochs above the authoritative one. Any maintainer can permanently fence out the real coordinator or act at a forged epoch.**

- Every hosted orchestrator write reads `coordinatorEpoch` from the request body and defaults to `1`: start, signal, sleep, timer fire and complete (`apps/hosted/src/phase5-coordination.ts:145, 199, 225, 243, 259`). ADR-0027 says the coordinator epoch is authority the server carries ("activities … carry the coordinator epoch"), and the brief requires server-derived scope.
- `checkAuthoritativeEpoch` rejects only `epoch < max(runEpoch, authoritative)`. It accepts any higher epoch (`packages/workflow/src/orchestrator.ts:217-230`), and every accepted call ratchets `run.lastEpoch` up to it (`:269, :431, :648, :685`). `start` checks only `< authoritative` (`:292-298`). When the binding supplies no `currentEpoch`, the floor is whatever the run last saw (`phase5-coordination.ts:129-132`).
- Reproduced: with authoritative epoch 2, a signal at epoch 999 is accepted. The real coordinator at epoch 2 then gets `stale_epoch ("current floor 999")`, and `complete` at 999 succeeds.
- By contrast, the Temporal adapter requires `entry.coordinatorEpoch === currentEpoch` (`packages/orchestrator-temporal/src/adapter.ts:125-127`, `replay.ts:130-134`), so the two backends disagree on what fencing means.
- **Fix:**
  - Derive the epoch on the server from the coordinator authority and drop it from the HTTP body.
  - In the local adapter, require `epoch === authoritative` when `currentEpoch` is configured. Otherwise refuse any epoch above the run's floor unless a fenced promotion advanced it.
  - Add a test with a forged epoch above the authoritative one.

**H2: Operations that belong only to the coordinator are exposed to human HTTP callers. This breaks "single coordinator timer owner" and "the factory log remains authoritative for decisions and approvals".**

- `POST …/runs/:id/signal` lets owner, admin, maintainer and reviewer roles inject any `kind`, including `timer`, `approval`, `effect_receipt` and `cancel`, with any payload (`phase5-coordination.ts:193-218`).
- `POST …/timers/:timerId/fire` lets an owner, admin or maintainer fire a deadline at any time with an arbitrary `firedAtMs` (`:241-253`). `fireTimer` never compares `dueAtMs` with the clock (`orchestrator.ts:446-492`).
- `POST …/complete` lets an owner, admin or maintainer record any final decision, `succeeded` included (`:255-273`).
- The local `deliverSignal` accepts `kind: "timer"` from an arbitrary command (`orchestrator.ts:370-380`). The Temporal fold refuses it ("Timer signals belong to coordinator", `packages/orchestrator-temporal/src/replay.ts:66-69`). That is both a competing timer path and a parity divergence the parity fixture never exercises.
- No production code consumes orchestrator state yet (M1), so today the damage is limited to orchestrator records. It becomes authority the moment any run is driven through the port.
- **Fix:** keep timer firing, `effect_receipt`/`timer`/`approval` signals and `complete` inside the coordinator, reachable only from its timer table, decision path and receipts. If a human-facing route is required, expose only an `action` signal that is bound to a factory-log command ID. Make the local adapter refuse `timer` kinds and `timer:` command IDs in `deliverSignal`, as the Temporal fold does.

**H3: P5-11 has no Temporal SDK or Temporal server integration, so "local/Temporal parity" compares the local interpreter with itself.**

- `packages/orchestrator-temporal/package.json` declares no `@temporalio/*` dependency, and `bun.lock` has zero `temporalio` entries.
- `createTemporalOrchestrator` wraps `createLocalOrchestrator` with `backend: "temporal"` (`adapter.ts:233-243`). It persists the "history" in the coordinator's own `EventStore` under `orchestrator/v1/*` and `temporal/replay/v1/*` (`adapter.ts:116, 145-228`).
- The "supervised Node 24 worker" is a JSON-RPC process (`worker-entry.ts`) that folds and validates the history (`replay.ts:31-136`) and answers `accepted`/`duplicate`/`replayed`. It runs no Temporal workflow, holds no task queue and has no Temporal client.
- The default `temporalVersions()` registry makes every version check a no-op (`replay.ts:14-16`). "Replaying v1 under v1+v2" therefore proves registry membership plus the fold invariants, unless a deployment registry such as `test/version-registry.ts` is supplied.
- ADR-0027 §"Temporal and multi-repo coordination" requires "Run the Temporal SDK worker as a supervised Node process behind typed RPC" and "Route histories and workers to the pinned cell". The §5 **Coordination** gate requires parity and replay "across the supported version boundary".
- The fixture shows the shape of the port: fencing, validated framing, `SIGKILL` restart, placement guards and the coordinator-owned timer queue (`timers.ts:18-55`). It does not show Temporal semantics such as server replay, workflow task non-determinism detection, Temporal retry policy, or the history size and continue-as-new behaviour.
- `liveComponents.temporal = ["server","worker"]` (`spikes/enterprise/src/live.ts:38`) only asks a driver to *report* a server version (see M3).
- Not a merge blocker, because nothing is enabled. **Fix:**
  - Either implement a real `@temporalio/worker` and client leaf behind the existing RPC seam, with live Node-only tests against a local Temporal dev server,
  - or rename and document this package as a "Temporal-shaped replay validator" and record in plan §6 that the `temporal` capability needs a new build before qualification.

### Medium

**M1: The neutral port is not wired over the existing coordinator or interpreter, so I3's "replay pre-Phase-5 history" is not demonstrated.**

- No workflow engine, scheduler, hosted `coordinator()` or CLI path drives a run through `Orchestrator`.
- The only production caller is the HTTP pass-through in `apps/hosted/src/phase5-coordination.ts:128-277`. `grep -rn "createOrchestratorRouter\|createLocalOrchestrator" packages apps --include='*.ts'` outside tests finds only the definitions, the Temporal wrapper and that route.
- ADR-0027 asks to "first extract the smallest neutral port over the existing coordinator/interpreter". What landed is a parallel state machine with its own checkpoint schema, `orchestrator/v1/*`, which did not exist before Phase 5.
- The hosted "pre-Phase-5 local history" test builds its "legacy" run with the Phase 5 `createLocalOrchestrator` itself (`apps/hosted/test/phase5-coordination.test.ts:222-250`). That is not a Phase 4 or earlier event log.
- Existing runs are safe only because they never touch the port.
- **Fix:** before enabling a backend switch, route at least one real workflow lifecycle (timers, approvals, effects) through the port. Replay a recorded Phase 4 SQLite run log on the local interpreter through that path.

**M2: The N2 fix has no regression test, and its `outcome_unknown` branch never reconciles.**

- Neither new branch of `settleWithdrawal` is exercised: the durable `applied/<runId>` → `change.resolved` path and the `model_withdrawn_outcome_unknown` path (`apps/hosted/src/coordinator.ts:1016-1043`).
- The unknown branch clears `queueKey(runId)` and does not consult `executor.reconcile`. A merge whose reply was lost is therefore never recorded, even if the forge later shows it landed.
- **Fix:** add a hosted restart test with a seeded `applied/` row (expect `change.resolved` and `canceled`) and one without (expect `model_withdrawn_outcome_unknown`). Either call `executor.reconcile` before settling, or keep a reconciliation entry instead of clearing the queue.

**M3: A live gate passes on the driver's own say-so, and nothing the reviewer can audit is recorded.**

- `runLive` dynamically imports any absolute-path module named by `SF_ENTERPRISE_<CAP>_DRIVER` (`spikes/enterprise/src/live.ts:95`).
- The gate passes when `probe()` returns `checks[name] === true` for every listed check, version strings that match `^v?\d+(\.\d+){0,4}$`, and `cleanup() === true` (`:97-119`).
- The report carries only "Live pass: <check>" and the version numbers. It does not record the driver's identity or digest, the target, any raw observation, or the time window.
- Combined with H3, a driver could report `temporal.server = "1.27.0"` and enable a capability whose code never contacts Temporal.
- ADR-0027 calls for "the qualification evidence in the release review", and plan §4 asks for "versions, observations, skips, cleanup".
- **Fix:**
  - Record the driver module's SHA-256, plus the commit and the target's cell ID or a digest of it, in the report.
  - Have drivers emit an evidence bundle (raw measurements and timestamps) that `qualify.ts` stores.
  - Require the release reviewer to countersign the bundle digest before `enabled: true` is honoured.

### Low

- **L1: The local `retry` does not serialize concurrent executions of the same activity key, and crash recovery needs `readExternalReceipt`.**
  - Two concurrent `retry` calls both pass preflight and both run `execute` (`packages/workflow/src/orchestrator.ts:497-605`). Only the later receipt write is deduplicated (`:617-624`).
  - The Temporal wrapper adds a per-key promise chain and a durable claim (`adapter.ts:346-428`). The local adapter has neither.
  - Without `readExternalReceipt`, a crash after the effect re-executes it (`:523`). The hosted binding never passes one (`phase5-coordination.ts:129-132`).
  - The design relies on the effector's own idempotency key. Document that, or add the claim to the local adapter.
- **L2: Duplicate `commandId` handling differs between backends.**
  - The local adapter returns the original receipt before checking the epoch and without comparing `kind` or `payload` (`orchestrator.ts:250-253`, also `sleep` at `:411-414`).
  - The Temporal path checks the epoch first (`adapter.ts:125-127`), so a duplicate at a stale epoch is `ok` locally and `stale_epoch` on Temporal.
  - Compare a digest of the command body and order the checks the same way on both backends.
- **L3: Local `awaitSignal` waiters can hang indefinitely.**
  - Waiters live only in memory, take no timeout or abort signal, and are never released when a run completes (`orchestrator.ts:396-404`; `complete` at `:670-706` does not notify).
  - The read and the registration happen in separate steps, so a wake-up can be missed in between (`:383-404`).
  - The Temporal wrapper subscribes first and polls (`adapter.ts:283-319`). Not exposed over HTTP today.
- **L4: N1 hardening.**
  - `assertEffect` is an optional positional parameter (`submission.ts:58`), so a composition that enables model withdrawal and forgets it silently reopens N1.
  - Abort propagation (`:155-163, :199-204`) has no test.
  - Make the hook required whenever a withdrawal is configured, or assert that in the composition root. Add an aborted-signal test.
- **L5: Change-group forge I/O runs inside the store's writer transaction, with no timeout and no forge-sink placement check.**
  - `mergeMember`, `reconcileMember`, `openRevertRun`, `applyRevert` and `readMemberHead` all run inside `transact` (`packages/change-groups/src/coordinator.ts:149, 261-284, 336, 388, 427, 445`). A hung forge holds the authority lock.
  - Placement is verified only for the `database` sink (`:72-79`). ADR-0027 asks for each sink to be checked before use, which here means the forge.
  - A lost revert reply always becomes `handoff_required` (`:407, :416-417`). There is no `reconcileRevert` port, so recovery is always manual. This fails closed and matches the ADR, but it is weaker than the merge path.
- **L6: `proofFor(userId)` resolves the directory proof per user rather than from how the request actually authenticated.**
  - See `phase5-coordination.ts:43, 309, 344, 378`. A bearer device session and a browser session get the same proof.
  - Thread the request's authentication result through instead.

### Nit

- The whole run, history included, is re-serialized into one checkpoint on every operation (`orchestrator.ts:124-126`), so total write volume grows quadratically with run length.
- `worker-entry.ts:14-16` dynamically imports the registry module named in argv. The supervisor owns that value. Document it as trusted deployment input next to `TemporalWorkerOptions.versionRegistryPath`.
- If an operator builds `createTemporalOrchestrator` without a `transport` inside `HostedCoordinationOptions.workspace()` (once per request), each instance can spawn its own Node worker and never close it. Document that the binding must be cached per workspace.
- Lint warnings went from 278 to 332 and infos from 469 to 500.

## What passed review (abbreviated)

- **P5-P2:** the port has exactly the brief's operations: `start`, `deliverSignal`, `awaitSignal`, `sleep`, `fireTimer`, `retry`, `complete`, `pin`, `inspect`, `history`.
  - Execution and activity IDs are scoped to tenant, team and run. The single-token check makes `:` collisions impossible (`orchestrator.ts:37-62`).
  - Backend, version and cell pins are enforced on start, and the router pins per run with a fallback to the local pin (`:300-329, :747-810`).
  - Normalized history strips wall timestamps (`:159-185`). A raced timer redelivery produces exactly one transition, and crash-after-effect replay works through `readExternalReceipt`.
- **P5-11 (port shape only; see H3):**
  - Frames are bounded and validated: 4 MiB cap, fatal UTF-8 decoding, finite numbers, a fixed field set, an error-code allowlist (`rpc.ts`).
  - The worker refuses Bun and Node below 24 (`worker-entry.ts:6-12`). The supervisor uses `SIGKILL` and rejects every pending request.
  - Placement is guarded on the worker, history, database and queue sinks, and a foreign cell is refused before dispatch.
  - A stale epoch is refused before `execute` runs (worker-rpc test, `effects === 0`).
  - A durable activity claim is held per epoch, and there is exactly one coordinator timer-queue row per deadline, cancelled at completion.
- **P5-12:**
  - The manifest carries schema validation, a canonical digest, rejection of cycles, self-dependencies and unknown dependencies, and refusal of atomic mode across independent forges (`manifest.ts:68-154`).
  - Approval is per repository and bound to the digest. It includes separation of duties against the requester and contributors, the channel risk limits, refusal of bots, coordinators and system principals, and a live directory status check (`approvals.ts`).
  - Reservations are taken in canonical order, members merge in topological order, and the intent and receipt journal survives a crash or a lost reply.
  - A second-member conflict yields `partial_failed` and never `succeeded`, with no write to dependents.
  - The human `stop`/`compensate` decision is authenticated and bound to `partialDigest`. Compensation runs in reverse order, each step independently approved and bound to the revert artifact hash and the live head, with bots and self-approvals rejected and a stale head handed to the named owners.
  - It reuses the P4-01/P4-10b `createAutonomyControlDomain.readScope` fence, including both switch generations (`coordinator.ts:117-125`). No duplicate kill-switch interface was added.
  - A client-supplied policy that omits a contributor or lowers the risk tier is refused by a deep-equality check against `readMemberPolicy`.
- **P5-I3:**
  - Disabled by default.
  - `tenantId`, `teamId` and `cellId` are pinned by the server, and the actor, proof and channel (`web`) are derived on the server for change groups.
  - The live SCIM `active` check runs on every coordination request.
  - Cross-workspace reads return 404.
  - The orchestrator epoch is the exception: see H1.
- **P5-13:**
  - The 14 capabilities map to the five §5 gates.
  - Fixture suites run in a scrubbed environment (`PATH`, a private `HOME`/`TMPDIR`) and fail closed on any skip, a filtered-out scenario or a missing JUnit suite (`fixtures.ts:28-56`).
  - A capability is enabled only when the fixtures pass, the live run passes and cleanup is verified (`qualify.ts:22`).
  - `--require` exits 1 for a capability that is not enabled, and bad arguments exit 2.
  - Driver errors and targets are kept out of the report.

## What I could not verify

- Any live environment: NATS, Kubernetes CNI/CSI/RuntimeClass, real cells and KMS, an IdP/SCIM/ID-JAG authorization server, Azure DevOps and Forgejo, Jira, Teams, native macOS/Windows hosts, a model proxy under withdrawal, a Temporal server, and production forges for change groups.
- Temporal semantics of any kind. None exist in this code (H3).
- A cell-backup restore under residency constraints, and solo/peer smoke tests with enterprise services absent beyond the fixture suites. Both belong to the Lead under §5.
- The Docker-backed suites (they were hidden with `DOCKER_HOST`; the Lead runs them serially).
- `go/factory-net` binary tests. They are unchanged in this range.

## Required before a GO recheck or before enabling

1. **Before setting `HostedOptions.coordination` anywhere:** fix H1 and H2, with negative hosted tests for a forged epoch, a human-injected `timer`/`approval`/`effect_receipt` signal, a human timer fire and a human `complete`.
2. **Before qualifying `temporal`:** fix H3 with a real SDK worker or an explicit rename plus a plan entry, and fix M1 with a real workflow lifecycle on the port and a replayed Phase 4 log.
3. **Before enabling hosted model withdrawal:** M2 (N2 tests and reconciliation), L4, and P5-R2r N3/N4.
4. **Before trusting any `enabled: true`:** M3 (driver digest, evidence bundle, reviewer countersignature). Then the Lead runs `qualify.ts --live --require <cap>` per capability in its provisioned cell and records the versions and evidence in this file.
