/**
 * P1-R2b review proofs for @agentrail/budgets (docs/reviews/p1-r2b-codex-gemini-code.md).
 * Each test is skipped. Remove `.skip` to see it fail on the commented assertion.
 */
import type { Limits, Usage } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { budgetPolicy } from "../../src/index.ts";

describe("P1-R2b budgets", () => {
  const policy = budgetPolicy();
  const created = Date.parse("2026-11-25T09:00:00.000Z");
  const minute = 60_000;
  /** The limits `factory init` writes (packages/cli/src/init-templates.ts). */
  const limits: Limits = { max_cost_usd: 15, max_minutes: 60, max_gate_retries: 2 };

  it.skip("BUD-01: time a run spent waiting for a person does not use up its time budget", () => {
    // Triage and plan worked for 6 minutes. The owner approved the plan 2 hours later. The engine
    // asks for the status with the run's creation time just before it starts `implement`
    // (packages/workflow/src/decide.ts, startAgent).
    const spent: Usage[] = [
      { costUsd: 0.2, activeMs: 2 * minute },
      { costUsd: 0.6, activeMs: 4 * minute },
    ];
    const afterApproval = created + 6 * minute + 120 * minute;
    const status = policy.status(limits, spent, created, afterApproval);
    // Got "time": the run blocks as budget_exceeded before `implement` starts, and a retry is
    // refused for good because the clock only moves forward.
    expect(status.exceeded).toBeUndefined();
    // Got 0: there is nothing left for the attempt either.
    expect(policy.remaining(limits, status).maxMinutes).toBeGreaterThan(50);
  });
});
