import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { GateFinding, GateOutcome, GatePassSummary } from "../src/index.ts";
import { buildFeedback, formatFeedback, isRepeatedFailure, runGatePass } from "../src/index.ts";
import { errored, fail, fakeEvaluator, gate, harness, inconclusive, pass } from "./support.ts";

const noisyLog = Array.from({ length: 600 }, (_, i) => `  at step ${i} (src/export.ts:${i})`).join(
  "\n",
);
const testsFailed: GateOutcome = {
  result: "fail",
  summary: "2 failed, 410 passed",
  detail: `FAIL src/export.test.ts\n${noisyLog}\nAssertionError: expected null to be an invoice`,
  reproduce: "bun test src/export.test.ts",
  findings: [
    { severity: "low", message: "slow test", test: "export > streams large files" },
    {
      severity: "high",
      message: "expected null to be an invoice",
      test: "export > handles null customer",
      path: "src/export.test.ts",
      line: 41,
    },
    {
      severity: "high",
      message: "expected 2 rows, got 0",
      test: "export > keeps deleted accounts",
    },
  ],
};

async function summaryOf(steps: {
  tests?: GateOutcome;
  lint?: GateOutcome;
  ci?: GateOutcome;
  review?: GateOutcome;
  shadow?: GateOutcome;
}): Promise<GatePassSummary> {
  const h = harness(
    [
      fakeEvaluator("command", "execution", [
        (ctx) => (ctx.gate.name === "tests" ? (steps.tests ?? pass()) : (steps.lint ?? pass())),
      ]),
      fakeEvaluator("external_check", "external", [steps.ci ?? pass()]),
      fakeEvaluator("llm_judge", "judge", [steps.review ?? pass()]),
      fakeEvaluator("builtin.experiment", "static", [steps.shadow ?? pass()]),
    ],
    {
      verifier: async () => ({
        exec: async () => ({ code: 0, reason: "exit", stdout: "", stderr: "", durationMs: 0 }),
        readFile: async () => null,
        dispose: async () => undefined,
      }),
    },
  );
  const result = await runGatePass(
    h.input([
      gate("experiment", { kind: "builtin.experiment", enforcement: "shadow" }),
      gate("tests", { kind: "command", enforcement: "hard_mandatory", run: "bun test" }),
      gate("lint", { kind: "command", enforcement: "advisory", run: "bun run lint" }),
      gate("ci", { kind: "external_check", enforcement: "hard_mandatory", name: "ci/main" }),
      gate("review", { kind: "llm_judge", enforcement: "advisory", rubric: "rubrics/code.md" }),
    ]),
    h.deps,
  );
  if (!result.ok) throw new Error(result.error.message);
  return result.summary;
}

describe("buildFeedback (§5.5 step 3: a structured failure artifact, not raw logs)", () => {
  it("returns null for a satisfied pass", async () => {
    expect(buildFeedback(await summaryOf({}))).toBeNull();
    // Even when an advisory gate complained: there is nothing the agent must redo.
    expect(buildFeedback(await summaryOf({ review: fail("1 finding") }))).toBeNull();
  });

  it("names the failing gate, its failing tests, a capped log excerpt and the reproduce command", async () => {
    const summary = await summaryOf({
      tests: testsFailed,
      lint: fail("3 lint errors"),
      shadow: fail("experiment"),
    });
    const feedback = buildFeedback(summary);
    if (!feedback) throw new Error("expected feedback");

    expect(feedback).toMatchObject({
      runId: "r_8f2c",
      stage: { id: "implement", attempt: 1 },
      passId: "gp_1",
      artifactHash: summary.artifactHash,
      outcome: "failed",
      fingerprint: summary.fingerprint,
      notRun: ["ci", "review"],
      unresolved: [],
    });
    expect(feedback.failures.length).toBe(1);
    const tests = feedback.failures[0];
    expect(tests).toMatchObject({
      gate: "tests",
      kind: "command",
      enforcement: "hard_mandatory",
      result: "fail",
      timedOut: false,
      summary: "2 failed, 410 passed",
      reproduce: "bun test src/export.test.ts",
      // Most severe first.
      failingTests: [
        "export > handles null customer",
        "export > keeps deleted accounts",
        "export > streams large files",
      ],
      truncated: true,
    });
    expect(tests?.findings.map((f) => f.severity)).toEqual(["high", "high", "low"]);
    // The excerpt keeps the start and the end of the log, where the error is.
    expect(tests?.logExcerpt?.startsWith("FAIL src/export.test.ts")).toBe(true);
    expect(tests?.logExcerpt?.endsWith("AssertionError: expected null to be an invoice")).toBe(
      true,
    );
    expect(tests?.logExcerpt).toMatch(/characters omitted/);

    // An advisory gate is listed apart. A shadow gate is never shown to the agent.
    expect(feedback.advisories.map((a) => a.gate)).toEqual(["lint"]);
    expect(JSON.stringify(feedback)).not.toContain("experiment");

    // The whole thing stays inside the budget.
    expect(feedback.budget.maxTokens).toBe(2_000);
    expect(feedback.budget.usedTokens).toBeLessThanOrEqual(2_000);
    const excerptChars = [...feedback.failures, ...feedback.advisories]
      .map((e) => e.logExcerpt?.length ?? 0)
      .reduce((a, b) => a + b, 0);
    expect(excerptChars).toBeLessThanOrEqual(2_000 * 4 + 100);
  });

  it("separates what the agent can fix from what it can't", async () => {
    const broken = buildFeedback(await summaryOf({ tests: errored("the verifier died") }));
    expect(broken).toMatchObject({ outcome: "error", failures: [] });
    expect(broken?.unresolved.map((u) => [u.gate, u.result])).toEqual([["tests", "error"]]);

    const undecided = buildFeedback(await summaryOf({ tests: inconclusive("needs a person") }));
    expect(undecided).toMatchObject({ outcome: "inconclusive", failures: [] });
    expect(undecided?.unresolved.map((u) => [u.gate, u.result])).toEqual([
      ["tests", "inconclusive"],
    ]);
  });

  it("honors a smaller budget, and shares it between gates", async () => {
    const h = harness([
      fakeEvaluator("builtin.a", "static", [fail("a failed", { detail: "A".repeat(10_000) })]),
      fakeEvaluator("builtin.b", "static", [fail("b failed", { detail: "B".repeat(10_000) })]),
    ]);
    const result = await runGatePass(
      h.input([
        gate("a", { kind: "builtin.a", enforcement: "hard_mandatory" }),
        gate("b", { kind: "builtin.b", enforcement: "hard_mandatory" }),
      ]),
      h.deps,
    );
    if (!result.ok) throw new Error(result.error.message);
    const feedback = buildFeedback(result.summary, { maxTokens: 200 });
    const [a, b] = feedback?.failures ?? [];
    // The first gate can't use the whole budget.
    expect(a?.logExcerpt).toContain("A");
    expect(b?.logExcerpt).toContain("B");
    for (const entry of [a, b]) {
      expect(entry?.truncated).toBe(true);
      expect(entry?.logExcerpt?.length ?? 0).toBeLessThanOrEqual(400 + 50);
    }
    expect(feedback?.budget).toEqual({ maxTokens: 200, usedTokens: 200 });

    const none = buildFeedback(result.summary, { maxTokens: 0 });
    expect(none?.failures.map((f) => [f.logExcerpt, f.truncated])).toEqual([
      [undefined, true],
      [undefined, true],
    ]);
  });

  it("caps the findings per gate", async () => {
    const findings: GateFinding[] = Array.from({ length: 60 }, (_, i) => ({
      severity: "medium",
      message: `m${i}`,
      test: `t${i}`,
    }));
    const feedback = buildFeedback(await summaryOf({ tests: { ...fail("60 failed"), findings } }), {
      maxFindingsPerGate: 5,
    });
    const tests = feedback?.failures[0];
    expect(tests?.findings.length).toBe(5);
    // Every failing test is still named.
    expect(tests?.failingTests.length).toBe(60);
    expect(tests?.truncated).toBe(true);
  });

  it("marks a timeout", async () => {
    const h = harness([fakeEvaluator("command", "static", ["hang"])], {
      clock: { now: () => Date.now() },
    });
    const result = await runGatePass(
      h.input([
        gate(
          "tests",
          { kind: "command", enforcement: "hard_mandatory", run: "t" },
          { timeoutMs: 10 },
        ),
      ]),
      h.deps,
    );
    if (!result.ok) throw new Error(result.error.message);
    expect(buildFeedback(result.summary)?.failures[0]).toMatchObject({
      timedOut: true,
      summary: "Timed out after 10ms",
    });
  });

  it("never spends more than the budget on excerpts and findings", async () => {
    const outcome = fc.record({
      detail: fc.option(fc.string({ maxLength: 3_000 }), { nil: undefined }),
      findings: fc.array(
        fc.record({
          severity: fc.constantFrom("info", "low", "medium", "high"),
          message: fc.string({ minLength: 1, maxLength: 80 }),
        }),
        { maxLength: 12 },
      ),
    });
    await fc.assert(
      fc.asyncProperty(
        outcome,
        outcome,
        fc.integer({ min: 0, max: 600 }),
        async (tests, lint, maxTokens) => {
          const toOutcome = (o: typeof tests): GateOutcome => ({
            result: "fail",
            summary: "failed",
            ...(o.detail ? { detail: o.detail } : {}),
            findings: o.findings as GateFinding[],
          });
          const feedback = buildFeedback(
            await summaryOf({ tests: toOutcome(tests), lint: toOutcome(lint) }),
            {
              maxTokens,
            },
          );
          if (!feedback) throw new Error("expected feedback");
          expect(feedback.budget.usedTokens).toBeLessThanOrEqual(maxTokens);
          const spent = [...feedback.failures, ...feedback.advisories].reduce(
            (n, e) => n + (e.logExcerpt?.length ?? 0),
            0,
          );
          // Each excerpt may add one "omitted" marker on top of its share.
          expect(spent).toBeLessThanOrEqual(maxTokens * 4 + 2 * 50);
        },
      ),
      { numRuns: 60 },
    );
  });
});

describe("formatFeedback", () => {
  it("renders Markdown the agent can act on", async () => {
    const summary = await summaryOf({
      tests: { ...testsFailed, detail: "AssertionError: expected null to be an invoice" },
      lint: fail("3 lint errors", {
        findings: [{ severity: "low", message: "unused import", path: "src/a.ts", line: 3 }],
      }),
    });
    const feedback = buildFeedback(summary);
    if (!feedback) throw new Error("expected feedback");
    expect(formatFeedback(feedback)).toBe(
      [
        "## Gate feedback: failed",
        "",
        "**Fix these.** These mandatory gates failed on your change.",
        "",
        "### tests (command): fail",
        "",
        "2 failed, 410 passed",
        "",
        "Failing tests:",
        "- export > handles null customer",
        "- export > keeps deleted accounts",
        "- export > streams large files",
        "",
        "Reproduce: `bun test src/export.test.ts`",
        "",
        "Log excerpt:",
        "```",
        "AssertionError: expected null to be an invoice",
        "```",
        "",
        "**Advisory.** Not blocking, but a reviewer will see these.",
        "",
        "### lint (command): fail",
        "",
        "3 lint errors",
        "",
        "Findings:",
        "- [low] src/a.ts:3: unused import",
        "",
        "Not run yet, because the pass stopped: ci, review.",
        "",
      ].join("\n"),
    );
  });

  it("tells the agent not to chase a broken gate", async () => {
    const feedback = buildFeedback(await summaryOf({ tests: errored("the verifier died") }));
    if (!feedback) throw new Error("expected feedback");
    const text = formatFeedback(feedback);
    expect(text).toContain("## Gate feedback: error");
    expect(text).toContain("**Not yours to fix.**");
    expect(text).not.toContain("**Fix these.**");
  });
});

describe("the same failure twice in a row", () => {
  it("is visible from two passes' fingerprints", async () => {
    const first = await summaryOf({ tests: testsFailed });
    const second = await summaryOf({ tests: { ...testsFailed, summary: "2 failed, 411 passed" } });
    const different = await summaryOf({
      tests: {
        ...fail("1 failed"),
        findings: [{ severity: "high", message: "x", test: "export > rounds totals" }],
      },
    });
    const fixed = await summaryOf({});
    expect(isRepeatedFailure(first, second)).toBe(true);
    expect(isRepeatedFailure(second, different)).toBe(false);
    expect(isRepeatedFailure(different, fixed)).toBe(false);
    expect(isRepeatedFailure(undefined, first)).toBe(false);
  });
});
