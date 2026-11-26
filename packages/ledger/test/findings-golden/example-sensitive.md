# Findings from 2026-11-18T00:00:00.000Z to 2026-11-25T00:00:00.000Z

8 findings in 6 ledger entries (the window includes 2026-11-18T00:00:00.000Z and excludes 2026-11-25T00:00:00.000Z).

## 1. Gate tests failed with the same fingerprint 1 time in 1 run

- **Kind:** `repeated_failure` (the same gate-failure fingerprint, again and again)
- **Subject:** gate `tests`, fingerprint `tests:billing/invoice.test.ts:rounds_half_up`
- **Count:** 1 (threshold: 1 or more within 7 days)
- **Measures:** occurrences 1, runs 1
- **Task kinds:** `bugfix`
- **Seen:** 2026-11-20T15:01:00.000Z to 2026-11-20T15:01:00.000Z
- **Typical proposal:** A Convention record or skill for that profile; a pre-check the agent should run; a `dev` work item to fix a flaky test.
- **Runs (1):**
  - `r_c0p1` accepted_after_edits, 2026-11-20T15:01:00.000Z, <https://github.com/acme/web/pull/913>

## 2. Gate tests failed with the same fingerprint 1 time in 1 run

- **Kind:** `repeated_failure` (the same gate-failure fingerprint, again and again)
- **Subject:** gate `tests`, fingerprint `tests:export.test.ts:handles_null_customer`
- **Count:** 1 (threshold: 1 or more within 7 days)
- **Measures:** occurrences 1, runs 1
- **Task kinds:** `bugfix`
- **Seen:** 2026-11-23T12:02:46.000Z to 2026-11-23T12:02:46.000Z
- **Typical proposal:** A Convention record or skill for that profile; a pre-check the agent should run; a `dev` work item to fix a flaky test.
- **Runs (1):**
  - `r_8f2c` accepted_untouched, 2026-11-23T12:02:46.000Z, <https://github.com/acme/web/issues/482>

## 3. Test web/e2e/checkout.spec.ts was flaky in 1 run

- **Kind:** `flaky_test` (a test that fails, then passes on a rerun)
- **Subject:** gate `tests`, test `web/e2e/checkout.spec.ts`
- **Count:** 1 (threshold: flaky in 1 or more runs)
- **Measures:** runs 1
- **Task kinds:** `bugfix`
- **Seen:** 2026-11-20T15:01:00.000Z to 2026-11-20T15:01:00.000Z
- **Typical proposal:** A `dev` work item to fix the flaky test.
- **Runs (1):**
  - `r_c0p1` accepted_after_edits, 2026-11-20T15:01:00.000Z, <https://github.com/acme/web/pull/913>

## 4. 1 run of 2 accepted for bugfix needed edits first

- **Kind:** `edited_before_merge` (edits people made before merging)
- **Subject:** task kind `bugfix`
- **Count:** 1 (threshold: 1 or more runs, and 1% or more of those accepted)
- **Measures:** accepted 2, acceptedAfterEdits 1, percent 50, edits 1
- **Task kinds:** `bugfix`
- **Seen:** 2026-11-20T15:01:00.000Z to 2026-11-20T15:01:00.000Z
- **Typical proposal:** Conventions or skills that would have avoided those edits.
- **Runs (1):**
  - `r_c0p1` accepted_after_edits, 2026-11-20T15:01:00.000Z, <https://github.com/acme/web/pull/913>

## 5. Model anthropic/claude-opus-5-5 spent $5.11 per accepted run

- **Kind:** `costly_outcomes` (cost per accepted outcome, by stage and model)
- **Subject:** model `anthropic/claude-opus-5-5`
- **Count:** 2 (threshold: $1.00 or more per accepted run (or spent with none accepted), over 1 or more decided runs)
- **Measures:** runs 2, accepted 1, usd 5.11, usdPerAccepted 5.11
- **Task kinds:** `bugfix`, `perf`
- **Seen:** 2026-11-21T10:58:00.000Z to 2026-11-23T12:02:46.000Z
- **Typical proposal:** A cheaper model or a different harness for the stage.
- **Runs (2):**
  - `r_rev1` reverted, 2026-11-21T10:58:00.000Z, <https://github.com/acme/web/pull/913>
  - `r_8f2c` accepted_untouched, 2026-11-23T12:02:46.000Z, <https://github.com/acme/web/issues/482>

## 6. Model openai/gpt-6.2-sol spent $1.42 on 1 decided run with none accepted

- **Kind:** `costly_outcomes` (cost per accepted outcome, by stage and model)
- **Subject:** model `openai/gpt-6.2-sol`
- **Count:** 1 (threshold: $1.00 or more per accepted run (or spent with none accepted), over 1 or more decided runs)
- **Measures:** runs 1, accepted 0, usd 1.42, usdPerAccepted none
- **Task kinds:** `refactor`
- **Seen:** 2026-11-21T10:13:30.000Z to 2026-11-21T10:13:30.000Z
- **Typical proposal:** A cheaper model or a different harness for the stage.
- **Runs (1):**
  - `r_rej1` rejected, 2026-11-21T10:13:30.000Z, <https://github.com/acme/web/pull/913>

## 7. People overruled judge ai_review in 1 run of 1

- **Kind:** `judge_disagreement` (the LLM judge disagreeing with people)
- **Subject:** gate `ai_review`
- **Count:** 1 (threshold: overruled in 1 or more runs)
- **Measures:** decidedByPeople 1, overruled 1, failedButAccepted 1, passedButRejected 0, percent 100
- **Task kinds:** `bugfix`
- **Seen:** 2026-11-23T12:02:46.000Z to 2026-11-23T12:02:46.000Z
- **Typical proposal:** A rubric change, or keep the judge advisory.
- **Runs (1):**
  - `r_8f2c` accepted_untouched, 2026-11-23T12:02:46.000Z, <https://github.com/acme/web/issues/482>

## 8. 1 change for perf in acme/web reverted after landing

- **Kind:** `reverted` (reverts traced to runs)
- **Subject:** repository `acme/web`, task kind `perf`
- **Count:** 1 (threshold: 1 or more reverted)
- **Measures:** reverted 1
- **Task kinds:** `perf`
- **Seen:** 2026-11-21T10:58:00.000Z to 2026-11-21T10:58:00.000Z
- **Typical proposal:** Tighten: a new gate, or a higher risk tier for those paths.
- **Runs (1):**
  - `r_rev1` reverted, 2026-11-21T10:58:00.000Z, <https://github.com/acme/web/pull/913>

---

Not mined, because the ledger doesn't hold them yet: review comments clustering on one theme; the same question asked repeatedly (awaiting_input); resources.request calls for the same skill or tool; context packs cut off by their token budget.
