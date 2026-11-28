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
