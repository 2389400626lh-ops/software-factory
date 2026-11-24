import { describe, expect, it } from "vitest";
import type { GateEvaluator, GateOutcome } from "../src/index.ts";

describe("gate contract", () => {
  it("an evaluator is a plain object with kinds, a tier and evaluate()", async () => {
    const outcome: GateOutcome = { result: "pass", summary: "ok" };
    const evaluator: GateEvaluator = {
      kinds: ["builtin.example"],
      tier: "static",
      evaluate: async () => outcome,
    };
    expect(evaluator.tier).toBe("static");
  });
});
