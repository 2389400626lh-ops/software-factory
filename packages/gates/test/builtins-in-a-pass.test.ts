import { validate, validateRef } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import type { Change, GateSpec, OpenWork, ResolvedGate } from "../src/index.ts";
import {
  buildFeedback,
  createMemoryGateCache,
  createStaticBuiltins,
  resolveGate,
  runGatePass,
} from "../src/index.ts";
import {
  envelopeOf,
  fakeEvaluator,
  fakeReader,
  file,
  harness,
  makeChange,
  pass,
} from "./support.ts";

/** The static gates of a workflow, written as they are in `.factory/` (see examples/). */
const SPECS: Record<string, GateSpec> = {
  protected_paths: {
    kind: "builtin.protected_paths",
    paths: [".factory/**", ".github/workflows/**"],
    paths_file: "policy/protected-paths.txt",
    enforcement: "hard_mandatory",
  },
  diff_limits: {
    kind: "builtin.diff_limits",
    max_files: 20,
    max_lines: 600,
    enforcement: "hard_mandatory",
  },
  dedupe: { kind: "builtin.dedupe", enforcement: "soft_mandatory" },
  scope: { kind: "builtin.changed_files_match_intent", enforcement: "advisory" },
  small_bot_changes: {
    kind: "policy",
    pass_when: "change.author.kind != 'bot' || change.lines_changed <= 400",
    message: "A bot's change may not exceed 400 lines.",
    enforcement: "hard_mandatory",
  },
  tests: { kind: "command", run: "bun test", timeout: "10m", enforcement: "hard_mandatory" },
};

async function resolved(names = Object.keys(SPECS)): Promise<ResolvedGate[]> {
  const gates: ResolvedGate[] = [];
  for (const name of names) {
    const result = await resolveGate(name, SPECS[name] as GateSpec);
    if (!result.ok) throw new Error(result.error.message);
    gates.push(result.gate);
  }
  return gates;
}

const reader = fakeReader({
  "base:.factory/policy/protected-paths.txt":
    "auth/**\nbilling/internal/**\nmigrations/**\ninfra/**\n",
});
const workItem = {
  id: "w_482",
  title: "Fix null check in invoice export",
  body: "The export crashes for deleted accounts.\n\nScope: billing/export.ts, billing/export.test.ts\n",
};
const goodChange = (overrides: Partial<Change> = {}) =>
  makeChange({
    files: [file("billing/export.ts", 31, 6), file("billing/export.test.ts", 7, 0)],
    workItem,
    ...overrides,
  });

function setup(open: OpenWork[] = []) {
  const tests = fakeEvaluator("command", "execution", [pass("412 passed")]);
  const h = harness([...createStaticBuiltins({ dedupe: async () => open }), tests], {
    reader,
    cache: createMemoryGateCache(),
    verifier: async () => ({
      exec: async () => ({ code: 0, reason: "exit", stdout: "", stderr: "", durationMs: 0 }),
      readFile: async () => null,
      dispose: async () => undefined,
    }),
  });
  return { h, tests };
}

describe("the static built-ins in a pass", () => {
  it("uses gate specs that fit gate.schema.json", () => {
    for (const [name, spec] of Object.entries(SPECS)) {
      const checked = validateRef("gate.schema.json#/$defs/GateSpec", spec);
      expect([name, checked.ok ? [] : checked.errors]).toEqual([name, []]);
    }
  });

  it("passes a small, in-scope change and lets the tests run", async () => {
    const { h, tests } = setup();
    const result = await runGatePass(h.input(await resolved(), { change: goodChange() }), h.deps);
    if (!result.ok) throw new Error(result.error.message);
    const { summary } = result;

    expect(summary.outcome).toBe("satisfied");
    expect(summary.autoApproval).toEqual({ allowed: true, blockedBy: [] });
    expect(tests.calls.length).toBe(1);
    expect(summary.rows.map((r) => [r.name, r.result, r.summary])).toEqual([
      ["protected_paths", "pass", "No protected files touched"],
      ["diff_limits", "pass", "+38 −6 in 2 files"],
      ["dedupe", "pass", "No other open run or pull request for w_482"],
      ["scope", "pass", "All 2 changed paths inside the declared scope"],
      ["small_bot_changes", "pass", "Policy satisfied"],
      ["tests", "pass", "412 passed"],
    ]);
    expect(summary.gateSummary).toMatchObject({ total: 6, passed: 6 });
    for (const [i, event] of h.events.entries()) {
      const checked = validate("Event", envelopeOf(event, i + 1));
      expect(checked.ok ? [] : checked.errors).toEqual([]);
    }
    for (const row of summary.rows) {
      expect(validateRef("evidence-card.schema.json#/$defs/GateRow", row).ok).toBe(true);
    }
  });

  it("stops a change that fails the static tier before anything is executed", async () => {
    const { h, tests } = setup([{ kind: "pull_request", id: "914" }]);
    const change = goodChange({
      files: [
        file("billing/export.ts", 300, 150),
        file("billing/internal/ledger.ts", 20, 1),
        file(".github/workflows/ci.yml", 2, 2),
      ],
    });
    const result = await runGatePass(h.input(await resolved(), { change }), h.deps);
    if (!result.ok) throw new Error(result.error.message);
    const { summary } = result;

    expect(summary.outcome).toBe("failed");
    expect(summary.stoppedAt).toBe("protected_paths");
    // Every static gate reports in the same round.
    expect(summary.blocking).toEqual(["protected_paths", "dedupe", "small_bot_changes"]);
    expect(tests.calls.length).toBe(0);
    expect(summary.rows.map((r) => [r.name, r.state, r.result])).toEqual([
      ["protected_paths", "done", "fail"],
      ["diff_limits", "done", "pass"],
      ["dedupe", "done", "fail"],
      ["scope", "done", "fail"],
      ["small_bot_changes", "done", "fail"],
      ["tests", "pending", undefined],
    ]);
    expect(summary.gateSummary).toEqual({
      total: 6,
      passed: 1,
      failed: 3,
      advisory: 1,
      inconclusive: 0,
      error: 0,
      waived: 0,
      pending: 1,
    });

    const feedback = buildFeedback(summary);
    expect(feedback?.failures.map((f) => f.gate)).toEqual([
      "protected_paths",
      "dedupe",
      "small_bot_changes",
    ]);
    expect(feedback?.advisories.map((f) => f.gate)).toEqual(["scope"]);
    expect(feedback?.notRun).toEqual(["tests"]);
    expect(feedback?.failures[0]?.findings.map((f) => f.path)).toEqual([
      "billing/internal/ledger.ts",
      ".github/workflows/ci.yml",
    ]);
    expect(feedback?.failures[2]?.summary).toBe("A bot's change may not exceed 400 lines.");
  });

  it("caches the static results, except dedupe, which depends on what else is open", async () => {
    const open: OpenWork[] = [];
    const { h } = setup(open);
    const gates = await resolved();
    const first = await runGatePass(h.input(gates, { change: goodChange() }), h.deps);
    expect(first.ok && first.summary.outcome).toBe("satisfied");

    // Someone opens another pull request for the same work item.
    open.push({ kind: "pull_request", id: "914" });
    const second = await runGatePass(h.input(gates, { change: goodChange() }), h.deps);
    if (!second.ok) throw new Error(second.error.message);
    expect(second.summary.rows.map((r) => [r.name, r.cached, r.result])).toEqual([
      ["protected_paths", true, "pass"],
      ["diff_limits", true, "pass"],
      ["dedupe", false, "fail"],
      ["scope", true, "pass"],
      ["small_bot_changes", true, "pass"],
      ["tests", undefined, undefined],
    ]);
    expect(second.summary).toMatchObject({ outcome: "failed", stoppedAt: "dedupe" });
  });

  it("fails closed when a mandatory gate's kind has no evaluator", async () => {
    // No dedupe lookup was configured, so builtin.dedupe has no evaluator.
    const tests = fakeEvaluator("command", "execution");
    const h = harness([...createStaticBuiltins(), tests], { reader });
    const result = await runGatePass(h.input(await resolved(), { change: goodChange() }), h.deps);
    if (!result.ok) throw new Error(result.error.message);
    expect(result.summary).toMatchObject({ outcome: "error", stoppedAt: "dedupe" });
    expect(result.summary.rows.find((r) => r.name === "dedupe")).toMatchObject({
      result: "error",
      summary: 'No evaluator is registered for gate kind "builtin.dedupe"',
    });
    expect(tests.calls.length).toBe(0);
  });

  it("turns a lookup that throws into an error, after one retry", async () => {
    let calls = 0;
    const h = harness(
      createStaticBuiltins({
        dedupe: async () => {
          calls++;
          throw new Error("run store unavailable");
        },
      }),
      { reader },
    );
    const result = await runGatePass(
      h.input(await resolved(["dedupe"]), { change: goodChange() }),
      h.deps,
    );
    if (!result.ok) throw new Error(result.error.message);
    expect(calls).toBe(2);
    expect(result.summary.outcome).toBe("error");
    expect(result.summary.rows[0]?.summary).toBe("The evaluator threw: run store unavailable");
  });
});
