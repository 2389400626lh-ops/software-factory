# P4-R3C: Operator UX, kill-switch and least-privilege review

- **Reviewed SHA:** `3946551f198c155798c34d7221a8af9081cdcce9` (`phases-4-5/wave-next`)
- **Branch:** `phase-4/review-03-operator`
- **Reviewer:** P4-R3C, `claudeAgent` / Claude Sonnet 5.5 (cross-vendor to the GPT builders)
- **Against:** [ADR-0026](../decisions/0026-phase-4-domains-and-autonomy.md), [Phase 4 board §4 and integration notes](../phase-4/plan.md)
- **Runtimes:** Node v24.22.3, Bun 1.4.5, macOS arm64
- **Lane:** read-only. This file is the only change. No source or test file was edited.
- **Verdict: GO** for the Wave 3 operator surfaces at fixture level. **NO-GO for enabling live auto-approval** until H1 closes. H1 is disclosed in [exit.md blocker 3](../phase-4/exit.md) and is not a regression.

An operator can stop a workflow and the whole factory through the CLI and the HTTP/web path. Each stop returns and displays
the applied event and the active generation. The server checks the live role, team and factory grant on every call,
and stale input is refused with `409`. Approver-only views never carry shadow counts. Restricted runs, SRE scopes and
opaque references are unreadable without `read_restricted`. Undefined calibration and replay denominators render as
`null` / "Unavailable", never `NaN`. There are no Blockers. One High finding says the surfaces are not mounted by
`factory up`, so none of this can be exercised on a deployed factory yet.

## 1. Verification results

| Command | Result |
| --- | --- |
| `bun install --frozen-lockfile` | pass |
| `npx vitest run apps/web/test/phase4-operator.test.ts packages/cli/test/phase4-commands.test.ts packages/cli/test/phase4-e2e/autonomy.test.ts` | Node 24: 3 files, **8/8 pass** |
| `bun test` on the same three files | Bun 1.4.5: **8 pass, 0 fail**, 92 expects |
| `bun run web:build` | pass (one >500 kB chunk warning; `OperatorScreen` is lazily imported at `apps/web/src/router.tsx:76`) |
| `bun run ui:check` | pass: `affectUI: 40 Pro files carry the license notice` |
| `bun run lint` | exit 0; 258 warnings and 419 infos repo-wide, none in the reviewed files |
| `bun run workspace-imports:check` | pass |
| `bun run typecheck` | pass (root, web, mobile and the three spikes) |
| Extra: `vitest run packages/server/test/phase4-{w2-integration,approver-redaction,autonomy-controls}.test.ts` | 3 files, 11/11 pass |

I also started the real fixture listener (`packages/server/src/phase4-views/testing/listener.ts`) and probed it with
`curl`. Viewers were the fixture's `x-test-viewer` grants: `factory` (admin plus `factoryOperator`), `admin`,
`maintainer`, `approver`, `other` (cross-team) and `expired`.

## 2. Reproduction: an operator stopping an active workflow

| Probe (live fixture) | Observed |
| --- | --- |
| `POST /operator/switch` global, `factory`, gen 0 | `200 {eventId:"coord:10", target:{kind:"global"}, enabled:true, generation:1}` |
| `GET /operator/autonomy/:key` afterwards | `globalSwitchActive:true`, `eligible:false`, `reasons:["human_approval_required"]`, `fence.mode:"approve"`, `globalSwitchGen:1`, `epoch` 0→1, and a demotion row `{reason:"kill_switch", eventId:"coord:10"}` |
| Global resume with stale gen 0 | `409 stale_authority` |
| Global kill as `admin` (no factory grant), `maintainer`, `approver` | `403 role_required` |
| Global kill as cross-team `other` | `403 cross_team` |
| Global kill as `expired` | `401 unauthenticated` |
| Workflow switch on another team's scope, even as `factory` | `403 role_required` (`controls.ts` `authorize()` pins tenant and team) |
| Workflow switch on `sre.*` without `read_restricted` | `403 restricted` (code at `phase4-views/index.ts:238-246`; the fixture grants restricted to every non-approver, so only the code path was checked) |
| Demote, promote and audit-decide with a stale policy digest | `409 stale_policy` for all three; `GET …?policyDigest=old` also `409` |
| Switch body with an extra `policyDigest` | `400 invalid_switch`: a switch carries no digest, only a generation compare-and-set |

CLI and web reproduce this:

- **CLI** (`packages/cli/test/phase4-commands.test.ts`): `autonomy kill <scope|global> 0 Incident` prints
  `Active generation: 1` and `Applied receipt: …`. The stale resume gives `status:409 error:stale_authority`. A second resume at
  generation 1 gives `generation:2, enabled:false`.
- **Web** (`apps/web/test/phase4-operator.test.ts`): `SwitchControl` shows `Stopped/Running · Active generation N`. After a write,
  `ReceiptView` shows `Applied receipt <eventId> · Active generation 1`. A reload then shows `workflowSwitchActive`, `globalSwitchActive`
  and `fence.teamSwitchGen/globalSwitchGen` all at 1.
- **In-flight** (`packages/cli/test/phase4-e2e/autonomy.test.ts:195-260`): the switch fires through `POST /api/v0/operator/switch` after
  auto-approval and before broker submission. That gives one `effect.fenced`, no downstream mutation, and one same-hash human
  approval that completes the run.

The displayed generation is `expectedGeneration + 1` (`controls.ts` `setSwitch`). It is safe because `advanceGeneration`
only emits an event when the stored generation equals the expected one.

## 3. Least-privilege and privacy evidence

- **Approver-only view.** `GET /operator` gives `operator:false, scopes:[], canReadRestricted:false`. `autonomy`, `audit`, `calibration` and `replay` all
  give `403 role_required`. `AutonomySummary` renders nothing for a non-operator. The shadow-bearing cohort fields
  (`promotion.cohort`, `shadowAgreement`) appear only on operator routes. `/operator/evidence/:id` projects a whitelist
  (`views.ts:97-111`: hashes, gate results, artifact refs and three wait-event types) and never `authority`, `wouldAutoApprove` or `shadowPrediction`.
  `evidence.approving` holds only artifact refs. Run detail, the timeline and SSE blind these fields through `approverRunEvent`
  (`app.ts:645,708`, `sse.ts:179`). That is covered by `phase4-approver-redaction.test.ts`, which passed.
- **Restricted reads.**
  - `/evidence/r_sre` gives `403 restricted` to an approver.
  - `/opaque-refs/:ref` gives `403 restricted` to an approver even for a valid ref, and the CLI refusal text does not contain `r_sre`.
  - A malformed or unknown ref gives `404 unknown_ref`.
  - `rights()` is re-read after the resolver runs and again after the run lookup (`index.ts:354-365`).
  - Non-restricted operators do not see `sre.*` scopes in the index and get `403` on them.
- **Global events, work items, ledger, inbox.** `restrictedEvent` (`projection.ts:882-899`) covers `work_item.created`, `work_item:` streams and SRE/PagerDuty/Opsgenie intake. `phase4-w2-integration.test.ts` (inbox, ledger, work items, `/events` SSE) passes, so the R2Cr2 R1 deferral is closed.
- **Authority rechecks.** `route()` re-resolves the viewer after every successful GET and refuses on any downgrade of restricted, operator, admin or factory grant (`index.ts:122-132`).
  `audit/decide` re-resolves the maintainer/admin role just before commit (`:298-304`). The listener-level resolver requires an active directory user,
  a matching caller identity and live `read` (`app.ts:1057-1100`).
- **Undefined and empty data.**
  - `calibrationView` guards every ratio with `divide(a,b)=b>0?a/b:null`. Live probe with TN=3 and no positives gives
    `precision/recall/kappa:null` and `undefinedDenominators:["precision","recall","kappa"]`. The web renders "Unavailable".
  - `replayView` maps a zero denominator to `null`. A missing replay or calibration gives `{status:"insufficient_data"}`. An empty cohort gives
    `shadowAgreement:null` and `promotion.status:"insufficient_data"`.
  - The CLI prints `Unavailable` for null and `None` for `[]`.
  - No `NaN` path exists in `views.ts`, `authority.ts` or `OperatorDetails`.
- **Terminal safety.** CLI `terminal()` strips control characters from server text.

## 4. Findings

### High

**H1 — The operator surfaces are not mounted by `factory up`.**
`AppOptions.autonomy`, `createPhase4Authority` and the `views` option are never composed outside tests. Searching `packages/cli/src` for `autonomy` finds only `phase4/index.ts`.
`createPhase4Authority` appears only in `phase4-views/testing/listener.ts`, `phase4-e2e/*.test.ts` and its own module. Without that wiring, `factory autonomy kill …`
(`packages/cli/src/phase4/index.ts:202`, owner socket) and the web `/operator` page have no routes on a deployed coordinator. The
`/api/v0/autonomy/*` controls are unmounted for the same reason, and `resolveOpaqueRef` (`up-people-outbox.ts:535`) never reaches `mountPhase4Views`.
This is exactly P4-15's wiring item (`docs/phase-4/plan.md:150`) and is disclosed in `exit.md` blocker 3.
*Impact:* the witnessed in-flight kill drill and the stop control cannot be run on a real factory.
*Fix:* compose `AppOptions.autonomy` in `up` with the real operator resolver, `factoryOperator` and the `calibration` / `replay` / `resolveOpaqueRef` providers, then rerun the drill through the owner socket.
*Gate:* do not enable live auto-approval until this is done.

### Medium

**M1 — After a failed write the web UI keeps stale generation and fence.** `OperatorScreen.tsx:108-120` (`useWrite.submit`) calls `reload()` only on success. When
`stale_authority` or `stale_policy` comes back (for example a second operator stopped the factory first), the screen shows the error but keeps the old
`generation` / `fence` and the old Stop/Resume label. Every retry sends the same stale input and fails until the page is manually reloaded.
The failure is closed, but it slows an incident response. *Fix:* call `reload()` in `finally`, or on any 409.

**M2 — The kill switch accepts a workflow name that matches no configured scope.** Live probe:
`POST /operator/switch {target:{kind:"workflow",…,workflow:"does.not.exist"}, enabled:true}` as `admin` returned `200`, `generation:1`, `coord:8`, and created an orphan switch row.
`setSwitch` (`controls.ts`) and the `decide` in `autonomy/domain.ts` check only the tenant/team match, not `policies`. The CLI and web derive the target from a scope, so they are
unaffected. A raw API or SDK caller (`phase4Client.setSwitch`) that mistypes a workflow gets a receipt that looks like a successful stop and stops nothing.
*Fix:* reject workflow targets that are not in the policy catalog with `404 unknown_scope`.

### Low

**L1 — No authority recheck between authorization and commit on `POST /switch`.** `index.ts:238-249` and `controls.ts` `setSwitch` use the viewer resolved at request start. `audit/decide` re-resolves
before commit. A role revoked inside that few-millisecond window would still let one switch change land. Switches are the safe direction for kill. A resume (`enabled:false`) deserves the same recheck.

**L2 — Restricted-run audits are counted for operators without `read_restricted`.** `authority.read` (`authority.ts:225-243`) returns `pendingAudits` and `oldestPendingAgeMs`
over all audits. Only the entries list is filtered (`index.ts:257-264`). A non-restricted operator can see that a hidden audit exists.
The count is not content, and `sre.*` scopes are hidden entirely.

**L3 — Existence oracle on `/operator/evidence/:id`.** An approver gets `403 restricted` for a restricted run and `404 unknown_run` for an absent one (live probe: `r_sre` vs `nope`).
Run IDs are not secrets, so the impact is minor. Returning one uniform refusal would close it.

**L4 — Test and UX gaps.** (a) `listener.ts:178` serves raw journal events, including `authority.shadowPrediction`, through `getRun`. The three reviewed tests assert role
denial but never assert that `wouldAutoApprove`/`shadowPrediction` is absent from approver-reachable output. Protection rests on the `workflowEvidence` whitelist and a live probe, so a
regression test would be cheap. (b) `factory autonomy kill/resume` needs a hand-typed `<expected-generation>`. Usage does not say to read it from `status`
(`fence.teamSwitchGen`, or `factorySwitch.generation` in the index). An unquoted multi-word reason fails with a bare usage dump. (c) `shadowAgreement` renders as a raw float.

## 5. Not verified

- A deployed `factory up`, owner-socket and tailnet path. Everything ran through the fixture listener or in-process apps (see H1).
- Real directory revocation mid-request. The fixture viewer is a stub, and the `app.ts` resolver was read but not exercised for revoked sessions or a deactivated user.
- Real browser behaviour. Web checks are server-rendered markup plus real `fetch`. There was no DOM or click test, so M1 is from code and not observed.
- `runPhase4OwnerCommand` over a real Unix socket. Only `runPhase4Command` with an injected fetch was exercised.
- The production calibration source (`recordedCalibration` over `judge.calibration_recorded`). The fixture injects `calibration`.
- The `sre.*` workflow-switch refusal against a viewer who is admin but lacks `read_restricted`. It was read from code only.
- Full `bun run check`, Docker-backed suites and the full `test:bun` run. Only the stated commands plus three server tests were run.
- Live GitHub, PagerDuty and model effects. None were attempted, per AGENTS.md.
