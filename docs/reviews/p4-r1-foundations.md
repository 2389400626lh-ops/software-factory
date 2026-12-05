# P4-R1 Foundations Review — Phase 4 Wave 1 (`15c22a6f`)

- **Reviewer:** `claude-opus-5-5` (cross-vendor review)
- **Reviewed Commit:** `15c22a6f4e64a555a23bb0a07dd4f3d52db6b614` (`phases-4-5/wave-1`)
- **Verdict:** **GO WITH MINOR FIXES**

The targeted suite passes on both runtimes (128/128 on Bun 1.4.5 and Node 24.22.3). Zero Blockers. Three High findings must land with tests before P4-07 (H1) and P4-10a (H2, H3) start; P4-08, P4-09, P4-10b, and P4-11 can start immediately.

## High
- **H1:** Plumb `benchLease`, `fresh`, and `artifacts` through `GatePassInput`, `packages/verify/src/gate-runner.ts`, `packages/gates/src/engine.ts`, and `packages/workflow/src/scheduler.ts` into `createBenchRunner().provider`, plus add an integrated bench gate pass test.
- **H2:** Enforce `spec.floors.autonomy` at compile time in `compile.ts` / `floors.ts` after overlay resolution (raise `min_runs`/`audit_sample`, lower `reverts_14d`, add missing `demote_on`, refuse weaker `human_agreement`, record `FloorRaise`, add weak overlay test).
- **H3:** Count `request_changes` on `predicted === true` in `packages/ledger/src/autonomy-evidence.ts` as `declined` (false positive + disagreement) so iterating before approving cannot mask false positives.

## Medium
- **M1:** Propagate `iteration` onto effect, approval, gate, and `verify_live` stage instances inside loop bodies (`decide/stages.ts`, `decide/effects.ts`, `decide/live-effects.ts`).
- **M2:** Abort open gate passes on loop deadline (`decide/loop.ts`, `decide/timers.ts`).
- **M3:** Require source-authorized human `sanitizationApprovalId` whenever a spawn input source is restricted (`spawn-inputs.ts`).
- **M4:** Reject replay manifests where any issue/run family spans both `test` and `holdout` splits and report splits separately (`packages/evals/src/manifest.ts`, `replay.ts`).
- **M5:** Ignore `change.resolved: closed` on already-`declined` pairs in `autonomy-evidence.ts` so a normal decline does not stall the epoch.
- **M6:** Unify bench placement so `createBenchRunner` validates leases by `(leaseId, passId, hostId)` rather than in-process object identity.
- **M7 / N2:** Wire `approverRunEvent`/`approverApprovalPayload` redaction into server approval/timeline/SSE projections (removing `authority` and `wouldAutoApprove` on approver-readable surfaces) and document composition-root hooks.

## Low & Nit
- **L1:** Check `exhaustedTotal` (not `exhaustedIteration`) in `iterationFinished` (`decide/loop.ts:96`).
- **L2:** Avoid falling back `best` to an arbitrary branch output on partitioned fanouts (`decide/loop.ts:77`).
- **L3–L7 & Nits:** Document/track ref GC retention, crashed bench lock recovery, nonzero bench exit behavior, broker-side risk/binding checks, unscorable missing cassette coverage, `wait-until` CEL site alignment, and derived sub-seed for `interleavedOrder` vs `pairedBootstrap`.

---

## P4-R1r Recheck (`fb2f46b5`)

- **Reviewer:** `claude-opus-5-5`
- **Verdict:** **GO**
- Verified H1–H3, M1–M6, N2/M7 redaction, and L1–L2 resolved cleanly (`556a42b3`, merged at `fb2f46b5`), with 109/109 targeted recheck tests passing on Bun 1.4.5 and 225/225 passing across Node 24 & Bun.
- Wave 2 (`P4-07`–`P4-11`) cleared to proceed.
