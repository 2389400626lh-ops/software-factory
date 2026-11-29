import type { GateRow } from "@agentrail/contracts";
import * as card from "@agentrail/gates/evidence-summary";
import { describe, expect, it } from "vitest";

const artifactHash = `sha256:${"a".repeat(64)}`;
const pass: GateRow = {
  name: "tests",
  kind: "command",
  enforcement: "hard_mandatory",
  artifactHash,
  state: "done",
  result: "pass",
};

describe("readiness", () => {
  it("reports required checks and advisory warnings", () => {
    expect(
      card.readinessOf([pass, { ...pass, name: "lint", enforcement: "advisory", result: "fail" }]),
    ).toEqual({
      state: "ready",
      headline: "Ready for review: 1 of 1 required checks passed, 1 advisory warning",
    });
  });

  it("distinguishes a failing test, errors, inconclusive checks, and pending checks", () => {
    expect(card.readinessOf([{ ...pass, result: "fail", metrics: { failed: 2 } }])).toEqual({
      state: "not_ready",
      headline: "Not ready: tests fail on head (2 failures)",
    });
    for (const result of ["error", "inconclusive"] as const)
      expect(card.readinessOf([{ ...pass, result }]).state).toBe("not_ready");
    const { result: _result, ...pending } = pass;
    expect(card.readinessOf([{ ...pending, state: "pending" }]).state).toBe("pending");
  });

  it("reflects waivers, reviewed versions, and requested changes", () => {
    const waived = { ...pass, enforcement: "soft_mandatory", result: "waived" } as const;
    expect(card.readinessOf([waived]).headline).toContain("1 waived");
    expect(card.readinessOf([pass], { current: false }).state).toBe("not_ready");
    expect(card.readinessOf([pass], { artifactHash: `sha256:${"b".repeat(64)}` }).state).toBe(
      "not_ready",
    );
    expect(card.readinessOf([pass], { status: "changes_requested" }).state).toBe("not_ready");
    expect(card.readinessOf([pass], { status: "satisfied" }).headline).toContain("Approved");
    expect(card.readinessOf([pass], { status: "invalidated" }).state).toBe("not_ready");
    expect(card.readinessOf([], { checking: true }).state).toBe("pending");
  });
});
