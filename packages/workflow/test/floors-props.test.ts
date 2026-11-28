import type { Enforcement, Exclusion, RiskTier, TeamPolicySpec } from "@agentrail/contracts";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { compileFactory, enforcementRank, type FactoryDocument } from "../src/index.ts";
import { factoryYaml, loadAgent, runnerYaml } from "./fixture.ts";
import { policyView } from "./policy-fixture.ts";

/**
 * ADR-0019 condition 1, "no run below a floor": over generated workflows and policies, after
 * compile every gate, approval policy and autonomy scope is at or above every floor, or the
 * workflow didn't compile.
 */
const ENFORCEMENTS: Enforcement[] = ["shadow", "advisory", "soft_mandatory", "hard_mandatory"];
const JUDGE: Enforcement[] = ["shadow", "advisory", "soft_mandatory"];
const EXCLUSIONS: Exclusion[] = ["requester", "run_initiator", "agent", "last_pusher"];
const TIERS: RiskTier[] = ["low", "medium", "high"];
const CLASSES = ["bugfix", "deps", "docs"];
const KINDS = ["builtin.secret_scan", "builtin.dedupe", "command", "llm_judge"] as const;
type Kind = (typeof KINDS)[number];

const gateSpec = (kind: Kind, enforcement: Enforcement) =>
  kind === "command"
    ? { kind, run: "bun test", enforcement }
    : kind === "llm_judge"
      ? { kind, rubric: "rubrics/code.md", enforcement }
      : { kind, enforcement };

const gateArb = fc
  .constantFrom(...KINDS)
  .chain((kind) =>
    fc
      .constantFrom(...(kind === "llm_judge" ? JUDGE : ENFORCEMENTS))
      .map((enforcement) => gateSpec(kind, enforcement)),
  );

const approvalArb = fc.record({
  exclude: fc.option(fc.subarray(EXCLUSIONS), { nil: undefined }),
  shape: fc.oneof(
    fc.record({ count: fc.integer({ min: 1, max: 3 }) }),
    fc.record({
      quorum: fc.array(
        fc.record({ count: fc.integer({ min: 1, max: 2 }), conditional: fc.boolean() }),
        { minLength: 1, maxLength: 3 },
      ),
    }),
  ),
});

const workflowArb = fc.record({
  gates: fc.array(gateArb, { minLength: 1, maxLength: 5 }),
  agentGates: fc.array(fc.nat({ max: 4 }), { maxLength: 4 }),
  gateStage: fc.option(
    fc.record({
      gates: fc.array(fc.nat({ max: 4 }), { minLength: 1, maxLength: 3 }),
      when: fc.boolean(),
    }),
    { nil: undefined },
  ),
  approval: approvalArb,
  autonomy: fc.option(
    fc.record({
      mode: fc.constantFrom("auto" as const, "shadow" as const, "approve" as const),
      tiers: fc.subarray(TIERS, { minLength: 1 }),
      classes: fc.option(fc.subarray(CLASSES, { minLength: 1 }), { nil: undefined }),
    }),
    { nil: undefined },
  ),
});

const policyArb: fc.Arbitrary<TeamPolicySpec> = fc.record(
  {
    floors: fc.record(
      {
        gates: fc.uniqueArray(
          fc.constantFrom(...KINDS).chain((kind) =>
            fc.record({
              kind: fc.constant(kind),
              enforcement: fc.constantFrom(...(kind === "llm_judge" ? JUDGE : ENFORCEMENTS)),
              required: fc.boolean(),
            }),
          ),
          { selector: (g) => g.kind, maxLength: 3 },
        ),
        approvals: fc.record(
          {
            exclude: fc.subarray(EXCLUSIONS),
            min_count: fc.integer({ min: 1, max: 3 }),
          },
          { requiredKeys: [] },
        ),
        never_auto: fc.record(
          { tiers: fc.subarray(TIERS), classes: fc.subarray(CLASSES) },
          { requiredKeys: [] },
        ),
      },
      { requiredKeys: [] },
    ),
  },
  { requiredKeys: [] },
) as fc.Arbitrary<TeamPolicySpec>;

function workflowDoc(w: {
  gates: ReturnType<typeof gateSpec>[];
  agentGates: number[];
  gateStage?: { gates: number[]; when: boolean } | undefined;
  approval: {
    exclude?: Exclusion[] | undefined;
    shape: { count?: number; quorum?: { count: number; conditional: boolean }[] };
  };
  autonomy?:
    | { mode: "auto" | "shadow" | "approve"; tiers: RiskTier[]; classes?: string[] | undefined }
    | undefined;
}): FactoryDocument {
  const name = (i: number) => `g${i % w.gates.length}`;
  const gates = Object.fromEntries(w.gates.map((g, i) => [`g${i}`, g]));
  const approval = {
    binds_to: "change",
    ...(w.approval.exclude === undefined ? {} : { exclude: w.approval.exclude }),
    ...(w.approval.shape.quorum === undefined
      ? { approvers: { resolver: "codeowners" }, count: w.approval.shape.count }
      : {
          quorum: w.approval.shape.quorum.map((q, i) => ({
            name: `q${i}`,
            approvers: { resolver: "codeowners" },
            count: q.count,
            ...(q.conditional ? { when: "true" } : {}),
          })),
        }),
  };
  return {
    file: ".factory/workflows/gen.yaml",
    data: {
      apiVersion: "factory/v1beta1",
      kind: "WorkflowTemplate",
      metadata: { name: "gen", version: 1 },
      spec: {
        artifacts: { change: { type: "git/change" } },
        stages: [
          {
            id: "implement",
            kind: "agent",
            outputs: ["change"],
            ...(w.agentGates.length === 0 ? {} : { gates: [...new Set(w.agentGates.map(name))] }),
          },
          ...(w.gateStage === undefined
            ? []
            : [
                {
                  id: "check",
                  kind: "gate",
                  input: "change",
                  gates: [...new Set(w.gateStage.gates.map(name))],
                  ...(w.gateStage.when ? { when: "risk.tier != 'low'" } : {}),
                },
              ]),
          { id: "review", kind: "approval", policy: "review" },
          { id: "open_pr", kind: "effect", effector: "github.open_pull_request", input: "change" },
        ],
        gates,
        approvals: { review: approval },
        ...(w.autonomy === undefined
          ? {}
          : {
              autonomy: {
                mode: w.autonomy.mode,
                scope: {
                  tiers: w.autonomy.tiers,
                  ...(w.autonomy.classes === undefined ? {} : { classes: w.autonomy.classes }),
                },
              },
            }),
      },
    },
  };
}

describe("no run below a floor (ADR-0019 condition 1)", () => {
  it("compiles every generated workflow at or above every floor, or refuses it", async () => {
    let compiled = 0;
    let refused = 0;
    await fc.assert(
      fc.asyncProperty(workflowArb, policyArb, async (w, spec) => {
        const result = await compileFactory([factoryYaml(), runnerYaml, workflowDoc(w)], {
          loadAgent,
          builtins: false,
          teamPolicy: policyView(spec),
        });
        if (!result.ok) {
          // Refused only by the policy: the generated workflows are otherwise valid.
          const other = result.error.filter((e) => !e.code.startsWith("team_policy_"));
          expect(other).toEqual([]);
          refused++;
          return;
        }
        compiled++;
        const config = result.value.get("gen");
        if (!config) throw new Error("gen didn't compile");
        const floors = spec.floors;
        for (const floor of floors?.gates ?? [])
          for (const gate of Object.values(config.gates))
            if (gate.kind === floor.kind)
              expect(enforcementRank(gate.enforcement)).toBeGreaterThanOrEqual(
                enforcementRank(floor.enforcement),
              );
        for (const policy of Object.values(config.approvals)) {
          if (policy.exclude !== undefined)
            for (const x of floors?.approvals?.exclude ?? []) expect(policy.exclude).toContain(x);
          const min = floors?.approvals?.min_count;
          if (min === undefined) continue;
          const count =
            policy.quorum === undefined
              ? (policy.count ?? 1)
              : policy.quorum.filter((q) => q.when === undefined).reduce((s, q) => s + q.count, 0);
          expect(count).toBeGreaterThanOrEqual(min);
        }
        const autonomy = config.definition.spec.autonomy;
        if (autonomy !== undefined) {
          const never = floors?.never_auto;
          for (const tier of never?.tiers ?? []) expect(autonomy.scope.tiers).not.toContain(tier);
          for (const c of never?.classes ?? [])
            if (autonomy.scope.classes !== undefined)
              expect(autonomy.scope.classes).not.toContain(c);
          if (autonomy.scope.tiers.length === 0 || autonomy.scope.classes?.length === 0)
            expect(autonomy.mode).toBe("approve");
        }
        // A required kind checks the change before the effect: in the agent stage, or a gate
        // stage with no when.
        const stages = config.definition.spec.stages;
        for (const floor of (floors?.gates ?? []).filter((g) => g.required)) {
          const kinds = (names: readonly string[] | undefined) =>
            (names ?? []).map((n) => config.gates[n]?.kind);
          const implement = stages.find((s) => s.id === "implement");
          const check = stages.find((s) => s.id === "check");
          const checked =
            (implement?.kind === "agent" && kinds(implement.gates).includes(floor.kind)) ||
            (check?.kind === "gate" &&
              check.when === undefined &&
              kinds(check.gates).includes(floor.kind));
          expect(checked).toBe(true);
        }
      }),
      { numRuns: 120 },
    );
    // Both outcomes were exercised.
    expect(compiled).toBeGreaterThan(0);
    expect(refused).toBeGreaterThan(0);
  });
});
