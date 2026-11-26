# Findings from 2026-11-18T00:00:00.000Z to 2026-11-25T00:00:00.000Z

6 findings in 22 ledger entries (the window includes 2026-11-18T00:00:00.000Z and excludes 2026-11-25T00:00:00.000Z).

## 1. Gate tests failed with the same fingerprint 6 times in 4 runs

- **Kind:** `repeated_failure` (the same gate-failure fingerprint, again and again)
- **Subject:** gate `tests`, fingerprint `tests:api.test.ts:times_out`
- **Count:** 6 (threshold: 5 or more within 7 days)
- **Measures:** occurrences 6, runs 4
- **Task kinds:** `bugfix`
- **Seen:** 2026-11-18T09:00:00.000Z to 2026-11-21T09:00:00.000Z
- **Typical proposal:** A Convention record or skill for that profile; a pre-check the agent should run; a `dev` work item to fix a flaky test.
- **Runs (4):**
  - `r_a1` accepted_untouched, 2026-11-18T09:00:00.000Z, <https://github.com/acme/web/issues/a1>
  - `r_a2` accepted_untouched, 2026-11-19T09:00:00.000Z, <https://github.com/acme/web/issues/a2>
  - `r_a3` rejected, 2026-11-20T09:00:00.000Z, <https://github.com/acme/web/issues/a3>
  - `r_a4` pending, 2026-11-21T09:00:00.000Z, <https://github.com/acme/web/issues/a4>

## 2. Test e2e/checkout.spec.ts was flaky in 3 runs

- **Kind:** `flaky_test` (a test that fails, then passes on a rerun)
- **Subject:** gate `tests`, test `e2e/checkout.spec.ts`
- **Count:** 3 (threshold: flaky in 3 or more runs)
- **Measures:** runs 3
- **Task kinds:** `bugfix`
- **Seen:** 2026-11-19T12:00:00.000Z to 2026-11-22T12:00:00.000Z
- **Typical proposal:** A `dev` work item to fix the flaky test.
- **Runs (3):**
  - `r_f1` accepted_untouched, 2026-11-19T12:00:00.000Z, <https://github.com/acme/web/issues/f1>
  - `r_f2` accepted_untouched, 2026-11-20T12:00:00.000Z, <https://github.com/acme/web/issues/f2>
  - `r_f3` accepted_untouched, 2026-11-22T12:00:00.000Z, <https://github.com/acme/web/issues/f3>

## 3. 3 runs of 4 accepted for docs needed edits first

- **Kind:** `edited_before_merge` (edits people made before merging)
- **Subject:** task kind `docs`
- **Count:** 3 (threshold: 3 or more runs, and 50% or more of those accepted)
- **Measures:** accepted 4, acceptedAfterEdits 3, percent 75, edits 6
- **Task kinds:** `docs`
- **Seen:** 2026-11-19T15:00:00.000Z to 2026-11-21T15:00:00.000Z
- **Typical proposal:** Conventions or skills that would have avoided those edits.
- **Runs (3):**
  - `r_d1` accepted_after_edits, 2026-11-19T15:00:00.000Z, <https://github.com/acme/web/issues/d1>
  - `r_d2` accepted_after_edits, 2026-11-20T15:00:00.000Z, <https://github.com/acme/web/issues/d2>
  - `r_d3` accepted_after_edits, 2026-11-21T15:00:00.000Z, <https://github.com/acme/web/issues/d3>

## 4. Model openai/gpt-6.2-sol spent $13.50 on 3 decided runs with none accepted

- **Kind:** `costly_outcomes` (cost per accepted outcome, by stage and model)
- **Subject:** model `openai/gpt-6.2-sol`
- **Count:** 3 (threshold: $5.00 or more per accepted run (or spent with none accepted), over 3 or more decided runs)
- **Measures:** runs 3, accepted 0, usd 13.5, usdPerAccepted none
- **Task kinds:** `refactor`
- **Seen:** 2026-11-20T18:00:00.000Z to 2026-11-22T18:00:00.000Z
- **Typical proposal:** A cheaper model or a different harness for the stage.
- **Runs (3):**
  - `r_c1` rejected, 2026-11-20T18:00:00.000Z, <https://github.com/acme/web/issues/c1>
  - `r_c2` abandoned, 2026-11-21T18:00:00.000Z, <https://github.com/acme/web/issues/c2>
  - `r_c3` rejected, 2026-11-22T18:00:00.000Z, <https://github.com/acme/web/issues/c3>

## 5. People overruled judge ai_review in 4 runs of 4

- **Kind:** `judge_disagreement` (the LLM judge disagreeing with people)
- **Subject:** gate `ai_review`
- **Count:** 4 (threshold: overruled in 3 or more runs)
- **Measures:** decidedByPeople 4, overruled 4, failedButAccepted 3, passedButRejected 1, percent 100
- **Task kinds:** `bugfix`
- **Seen:** 2026-11-18T09:00:00.000Z to 2026-11-23T10:00:00.000Z
- **Typical proposal:** A rubric change, or keep the judge advisory.
- **Runs (4):**
  - `r_a1` accepted_untouched, 2026-11-18T09:00:00.000Z, <https://github.com/acme/web/issues/a1>
  - `r_a2` accepted_untouched, 2026-11-19T09:00:00.000Z, <https://github.com/acme/web/issues/a2>
  - `r_a3` rejected, 2026-11-20T09:00:00.000Z, <https://github.com/acme/web/issues/a3>
  - `r_j1` accepted_untouched, 2026-11-23T10:00:00.000Z, <https://github.com/acme/web/issues/j1>

## 6. 2 changes for perf in acme/api reverted after landing

- **Kind:** `reverted` (reverts traced to runs)
- **Subject:** repository `acme/api`, task kind `perf`
- **Count:** 2 (threshold: 1 or more reverted)
- **Measures:** reverted 2
- **Task kinds:** `perf`
- **Seen:** 2026-11-23T11:00:00.000Z to 2026-11-24T11:00:00.000Z
- **Typical proposal:** Tighten: a new gate, or a higher risk tier for those paths.
- **Runs (2):**
  - `r_r1` reverted, 2026-11-23T11:00:00.000Z, <https://github.com/acme/api/issues/r1>
  - `r_r2` reverted, 2026-11-24T11:00:00.000Z, <https://github.com/acme/api/issues/r2>

---

Not mined, because the ledger doesn't hold them yet: review comments clustering on one theme; the same question asked repeatedly (awaiting_input); resources.request calls for the same skill or tool; context packs cut off by their token budget.
