/**
 * P2-F80 (P2-R1b finding 1): a team policy's required gate kind is credited only by a result that
 * gate actually recorded on the applied change, never by the kind it is configured with.
 *
 * - A pass that stopped at a soft-mandatory failure never ran its later advisory gate. A person's
 *   waiver clears the pass, but nothing of the required kind checked the change: a new pass runs
 *   it, and the effect waits for its result.
 * - A required gate that recorded no verdict (`error`) doesn't count: the effect is refused until
 *   a pass gives it one.
 */
import type { GateSpec, TeamPolicySpec } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import {
  compileFactory,
  digestOf,
  type FactoryDocument,
  type GatePassRequest,
  type GatePassRunner,
} from "../src/index.ts";
import { factoryYaml, loadAgent, owner, runnerYaml, setup } from "./fixture.ts";
import { policyView } from "./policy-fixture.ts";

const GATES: Record<string, GateSpec> = {
  diff_limits: {
    kind: "builtin.diff_limits",
    max_files: 40,
    max_lines: 1500,
    enforcement: "soft_mandatory",
  },
  ai_review: {
    kind: "llm_judge",
    rubric: "rubrics/code.md",
    model: "openai/*",
    enforcement: "advisory",
  },
} as Record<string, GateSpec>;

/** One agent stage gated by a soft-mandatory diff limit, then an advisory judge; then a PR. */
const judged: FactoryDocument = {
  file: ".factory/workflows/acme.judged.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "WorkflowTemplate",
    metadata: { name: "acme.judged", version: 1 },
    spec: {
      artifacts: { change: { type: "git/change" } },
      stages: [
        {
          id: "implement",
          kind: "agent",
          permissions: "workspace_write",
          outputs: ["change"],
          gates: ["diff_limits", "ai_review"],
        },
        { id: "open_pr", kind: "effect", effector: "github.open_pull_request", input: "change" },
      ],
      gates: GATES,
    },
  },
};

/** The team requires an llm_judge gate on every applied change, advisory. */
const JUDGE_REQUIRED: TeamPolicySpec = {
  floors: { gates: [{ kind: "llm_judge", enforcement: "advisory", required: true }] },
};

async function compiled() {
  const result = await compileFactory([factoryYaml(), runnerYaml, judged], {
    loadAgent,
    teamPolicy: policyView(JUDGE_REQUIRED),
  });
  if (!result.ok) throw new Error(JSON.stringify(result.error, null, 2));
  return result.value;
}

type Verdict = "pass" | "fail" | "error" | "inconclusive";

/**
 * A gate runner whose passes record exactly the results given, in the stage's gate order, and stop
 * after the first mandatory one that didn't pass (as the verifier's tiers do): gates after it
 * record nothing.
 */
function exactGates(passes: Array<Record<string, Verdict>>) {
  const requests: GatePassRequest[] = [];
  let record: (
    runId: string,
    facts: { key: string; type: string; payload: unknown }[],
  ) => Promise<unknown> = async () => undefined;
  const runner: GatePassRunner & { requests: GatePassRequest[] } = {
    requests,
    async run(req) {
      requests.push(structuredClone(req));
      const results = passes[requests.length - 1] ?? {};
      const base = { runId: req.runId, stage: req.stage, passId: req.passId };
      const facts: { key: string; type: string; payload: unknown }[] = [];
      const fact = (type: string, payload: Record<string, unknown>) =>
        facts.push({
          key: `${req.passId}:${facts.length + 1}`,
          type,
          payload: { ...base, ...payload },
        });
      fact("gate.pass_started", {
        trigger: "submit",
        artifactHash: req.change.hash,
        baseSha: req.change.git.baseSha,
        gates: req.gates,
      });
      let stoppedAt: string | undefined;
      for (const gate of req.gates) {
        const result = results[gate];
        if (result === undefined || stoppedAt !== undefined) continue;
        const spec = GATES[gate] as GateSpec;
        fact("gate.result_recorded", {
          gate,
          kind: spec.kind,
          enforcement: spec.enforcement,
          result,
          artifactHash: req.change.hash,
          baseSha: req.change.git.baseSha,
          definitionDigest: digestOf(spec),
          cached: false,
          execution: 1,
          evidence: [],
          ...(result === "fail" ? { fingerprint: `${gate}:${requests.length}` } : {}),
        });
        if (spec.enforcement !== "advisory" && result !== "pass") stoppedAt = gate;
      }
      const outcome = stoppedAt === undefined ? "satisfied" : "failed";
      fact("gate.pass_completed", {
        artifactHash: req.change.hash,
        outcome,
        ...(stoppedAt === undefined ? {} : { stoppedAt }),
      });
      await record(req.runId, facts);
      return { ok: true, value: { outcome } };
    },
  };
  return {
    runner,
    attach(recorder: typeof record) {
      record = recorder;
    },
  };
}

describe("a required gate kind counts only a result it recorded (P2-R1b 1)", () => {
  it("after a waiver, runs the required advisory gate the pass stopped before, and applies only after its result", async () => {
    const gates = exactGates([
      // The soft-mandatory diff limit fails; the pass stops, so the judge never runs.
      { diff_limits: "fail", ai_review: "pass" },
      // The pass after the waiver: the waived limit, then the judge.
      { diff_limits: "pass", ai_review: "pass" },
    ]);
    const t = await setup({
      factory: await compiled(),
      specsFrom: "acme.judged",
      scheduler: { gates: gates.runner },
    });
    gates.attach((runId, facts) => t.engine.recordGateEvents(runId, facts));
    const runId = await t.submit({ workflow: "acme.judged" });
    await t.drain();
    const v = await t.view(runId);
    expect(v.current).toMatchObject({
      kind: "blocked",
      reason: "gate_failed",
      gate: "diff_limits",
    });
    const firstPass = Object.values(v.passes).at(-1);
    expect(firstPass?.results.ai_review).toBeUndefined();
    const hash = v.artifacts.change?.hash as string;

    const waived = await t.act(
      runId,
      {
        kind: "waive_gate",
        gate: "diff_limits",
        artifactHash: hash,
        reason: "A generated lockfile; reviewed by hand.",
      },
      owner,
    );
    expect(waived.ok).toBe(true);
    await t.drain();

    // A new pass ran the judge on the same change before anything was applied.
    expect(gates.runner.requests).toHaveLength(2);
    expect(gates.runner.requests[1]?.change.hash).toBe(hash);
    const events = await t.events(runId);
    const judgedAt = events.findIndex(
      (e) =>
        e.type === "gate.result_recorded" &&
        e.payload.gate === "ai_review" &&
        e.payload.artifactHash === hash,
    );
    const appliedAt = events.findIndex(
      (e) => e.type === "effect.requested" && e.payload.effect === "github.open_pull_request",
    );
    expect(judgedAt).toBeGreaterThan(-1);
    expect(appliedAt).toBeGreaterThan(judgedAt);
    expect(t.effectors.calls.filter((c) => c.stage.id === "open_pr")).toHaveLength(1);
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("refuses the effect while the required gate has no verdict on the change, until a pass gives it one", async () => {
    const gates = exactGates([
      // The judge errors: advisory, so the pass is satisfied, but nothing judged the change.
      { diff_limits: "pass", ai_review: "error" },
      { diff_limits: "pass", ai_review: "pass" },
    ]);
    const t = await setup({
      factory: await compiled(),
      specsFrom: "acme.judged",
      scheduler: { gates: gates.runner },
    });
    gates.attach((runId, facts) => t.engine.recordGateEvents(runId, facts));
    const runId = await t.submit({ workflow: "acme.judged" });
    await t.drain();
    const v = await t.view(runId);
    expect(v.current).toMatchObject({
      kind: "blocked",
      reason: "policy_denied",
      stage: { id: "open_pr" },
    });
    expect(t.effectors.calls.filter((c) => c.stage.id === "open_pr")).toHaveLength(0);

    // A person re-runs the gates: the judge's verdict lets the change through.
    expect((await t.act(runId, { kind: "rerun_gate" }, owner)).ok).toBe(true);
    await t.drain();
    expect(gates.runner.requests).toHaveLength(2);
    expect(t.effectors.calls.filter((c) => c.stage.id === "open_pr")).toHaveLength(1);
    expect((await t.checkLog()).matches).toBe(true);
  });
});

/**
 * P2-F83 (P2-R1c finding 2): a person's waiver of a required soft-mandatory gate keeps its credit
 * on the pass that clears. The first pass stopped at the waived gate, before a later mandatory one
 * ran, so a new pass runs; the verifier honours the waiver there and records the gate's raw
 * result. A waived failure on the same change checked it; a waived `error` still didn't.
 */
const TIERED: Record<string, GateSpec> = {
  diff_limits: GATES.diff_limits as GateSpec,
  tests: { kind: "command", run: "bun test", enforcement: "hard_mandatory" },
} as Record<string, GateSpec>;

const tiered: FactoryDocument = {
  file: ".factory/workflows/acme.tiered.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "WorkflowTemplate",
    metadata: { name: "acme.tiered", version: 1 },
    spec: {
      artifacts: { change: { type: "git/change" } },
      stages: [
        {
          id: "implement",
          kind: "agent",
          permissions: "workspace_write",
          outputs: ["change"],
          gates: ["diff_limits", "tests"],
        },
        { id: "open_pr", kind: "effect", effector: "github.open_pull_request", input: "change" },
      ],
      gates: TIERED,
    },
  },
};

/** The team requires a soft-mandatory diff limit on every applied change. */
const LIMIT_REQUIRED: TeamPolicySpec = {
  floors: {
    gates: [{ kind: "builtin.diff_limits", enforcement: "soft_mandatory", required: true }],
  },
};

/**
 * A gate runner that records the same raw result for each gate on every pass, in tier order, and
 * honours the run's waivers as the verifier does (`effectOf`): a waived soft-mandatory gate that
 * didn't pass no longer blocks, but its raw result is what's recorded. A blocking gate stops the
 * pass before the later tiers.
 */
function waiverHonouringGates(results: Record<string, Verdict>) {
  let events: (runId: string) => Promise<readonly { type: string; payload: unknown }[]> =
    async () => [];
  const inner = { record: async (_r: string, _f: unknown[]) => undefined as unknown };
  const requests: GatePassRequest[] = [];
  const runner: GatePassRunner & { requests: GatePassRequest[] } = {
    requests,
    async run(req) {
      requests.push(structuredClone(req));
      const waived = new Set(
        (await events(req.runId))
          .filter((e) => e.type === "gate.waived")
          .map((e) => e.payload as { gate: string; artifactHash: string })
          .filter((p) => p.artifactHash === req.change.hash)
          .map((p) => p.gate),
      );
      const base = { runId: req.runId, stage: req.stage, passId: req.passId };
      const facts: { key: string; type: string; payload: unknown }[] = [];
      const fact = (type: string, payload: Record<string, unknown>) =>
        facts.push({
          key: `${req.passId}:${facts.length + 1}`,
          type,
          payload: { ...base, ...payload },
        });
      fact("gate.pass_started", {
        trigger: "submit",
        artifactHash: req.change.hash,
        baseSha: req.change.git.baseSha,
        gates: req.gates,
      });
      let stoppedAt: string | undefined;
      for (const gate of req.gates) {
        if (stoppedAt !== undefined) break;
        const result = results[gate] as Verdict;
        const spec = TIERED[gate] as GateSpec;
        fact("gate.result_recorded", {
          gate,
          kind: spec.kind,
          enforcement: spec.enforcement,
          result,
          artifactHash: req.change.hash,
          baseSha: req.change.git.baseSha,
          definitionDigest: digestOf(spec),
          cached: false,
          execution: 1,
          evidence: [],
          ...(result === "fail" ? { fingerprint: `${gate}:fixed` } : {}),
        });
        const blocks =
          result !== "pass" &&
          (spec.enforcement === "hard_mandatory" ||
            (spec.enforcement === "soft_mandatory" && !waived.has(gate)));
        if (blocks) stoppedAt = gate;
      }
      const outcome =
        stoppedAt === undefined ? "satisfied" : results[stoppedAt] === "error" ? "error" : "failed";
      fact("gate.pass_completed", {
        artifactHash: req.change.hash,
        outcome,
        ...(stoppedAt === undefined ? {} : { stoppedAt }),
      });
      await inner.record(req.runId, facts);
      return { ok: true, value: { outcome } };
    },
  };
  return {
    runner,
    attach(
      record: (
        runId: string,
        facts: { key: string; type: string; payload: unknown }[],
      ) => Promise<unknown>,
      read: typeof events,
    ) {
      inner.record = record as typeof inner.record;
      events = read;
    },
  };
}

async function tieredRun(results: Record<string, Verdict>) {
  const compiledTiered = await compileFactory([factoryYaml(), runnerYaml, tiered], {
    loadAgent,
    teamPolicy: policyView(LIMIT_REQUIRED),
  });
  if (!compiledTiered.ok) throw new Error(JSON.stringify(compiledTiered.error, null, 2));
  const gates = waiverHonouringGates(results);
  const t = await setup({
    factory: compiledTiered.value,
    specsFrom: "acme.tiered",
    scheduler: { gates: gates.runner },
  });
  gates.attach(
    (runId, facts) => t.engine.recordGateEvents(runId, facts),
    (runId) => t.events(runId),
  );
  const runId = await t.submit({ workflow: "acme.tiered" });
  await t.drain();
  const v = await t.view(runId);
  expect(v.current).toMatchObject({ kind: "blocked", gate: "diff_limits" });
  // The pass stopped at the limit: the later mandatory tier never ran.
  expect(Object.values(v.passes).at(-1)?.results.tests).toBeUndefined();
  const hash = v.artifacts.change?.hash as string;
  const waived = await t.act(
    runId,
    {
      kind: "waive_gate",
      gate: "diff_limits",
      artifactHash: hash,
      reason: "A generated lockfile; reviewed by hand.",
    },
    owner,
  );
  expect(waived.ok).toBe(true);
  await t.drain();
  return { t, runId, hash, gates };
}

describe("a waiver keeps its credit on the pass that clears (P2-R1c 2)", () => {
  it("applies the change after a waived, persistently failing required gate and a passing later tier", async () => {
    const { t, runId, hash, gates } = await tieredRun({ diff_limits: "fail", tests: "pass" });
    // The second pass ran the later tier on the same change and recorded the limit's raw failure.
    expect(gates.runner.requests).toHaveLength(2);
    expect(gates.runner.requests[1]?.change.hash).toBe(hash);
    const v = await t.view(runId);
    const last = Object.values(v.passes).at(-1);
    expect(last?.outcome).toBe("satisfied");
    expect(last?.results.diff_limits?.result).toBe("fail");
    expect(last?.results.tests?.result).toBe("pass");
    expect(v.current).not.toMatchObject({ reason: "policy_denied" });
    expect(t.effectors.calls.filter((c) => c.stage.id === "open_pr")).toHaveLength(1);
    expect((await t.checkLog()).matches).toBe(true);
  });

  it("still refuses the effect when the waived required gate recorded only an error", async () => {
    const { t, runId, gates } = await tieredRun({ diff_limits: "error", tests: "pass" });
    expect(gates.runner.requests).toHaveLength(2);
    const v = await t.view(runId);
    expect(Object.values(v.passes).at(-1)?.outcome).toBe("satisfied");
    expect(v.current).toMatchObject({
      kind: "blocked",
      reason: "policy_denied",
      stage: { id: "open_pr" },
    });
    expect(t.effectors.calls.filter((c) => c.stage.id === "open_pr")).toHaveLength(0);
    expect((await t.checkLog()).matches).toBe(true);
  });
});
