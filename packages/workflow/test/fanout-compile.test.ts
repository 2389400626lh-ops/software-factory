/** Compiling fanout stages (P2-37): what a fanout must name and declare, and what it may not. */
import { describe, expect, it } from "vitest";
import {
  agentStageOf,
  branchAgent,
  compileFactory,
  type FactoryDocument,
  passGatesOf,
} from "../src/index.ts";
import { factoryYaml, loadAgent, runnerYaml } from "./fixture.ts";

const GATES = {
  tests: { kind: "command", run: "bun test", enforcement: "hard_mandatory" },
  quick_bench: { kind: "command", run: "bun bench", enforcement: "advisory" },
  judge: { kind: "llm_judge", rubric: "rubrics/change.md", enforcement: "advisory" },
};

const branch = {
  kind: "agent",
  agent: "implementer",
  permissions: "workspace_write",
  outputs: ["change"],
};

function flow(stages: unknown[], spec: Record<string, unknown> = {}): FactoryDocument {
  return {
    file: ".factory/workflows/fanout.yaml",
    data: {
      apiVersion: "factory/v1beta1",
      kind: "WorkflowTemplate",
      metadata: { name: "acme.fanout", version: 1 },
      spec: {
        artifacts: { change: { type: "git/change" }, plan: { type: "text/plan" } },
        stages,
        gates: GATES,
        ...spec,
      },
    },
  };
}

const compile = (doc: FactoryDocument) =>
  compileFactory([factoryYaml(), runnerYaml, doc], { loadAgent, builtins: false });

async function problems(doc: FactoryDocument) {
  const r = await compile(doc);
  if (r.ok) return [];
  return r.error.map((e) => [e.path, e.code]);
}

describe("compiling a fanout", () => {
  it("compiles width with select, and partitions with integrate, with every gate they name", async () => {
    const r = await compile(
      flow([
        {
          id: "generate",
          kind: "fanout",
          width: 3,
          share: "blackboard",
          stage: branch,
          gates: ["tests", "quick_bench"],
          select: {
            strategy: "pareto",
            objectives: ["quick_bench.speedup", "-diff.lines"],
            keep: 2,
          },
        },
      ]),
    );
    expect(r.ok).toBe(true);
    const w = r.ok ? r.value.get("acme.fanout") : undefined;
    expect(Object.keys(w?.agents ?? {})).toEqual(["implementer"]);
    expect(Object.keys(w?.gates ?? {}).sort()).toEqual(["quick_bench", "tests"]);
    const stages = w?.definition.spec.stages ?? [];
    // A branch runs the fanout's body under the fanout's id, with its gates.
    expect(agentStageOf(stages, { id: "generate", attempt: 1, branch: "b2" })).toMatchObject({
      id: "generate",
      kind: "agent",
      agent: "implementer",
      gates: ["tests", "quick_bench"],
    });
    expect(agentStageOf(stages, { id: "generate", attempt: 1 })).toBeUndefined();
    const split = await compile(
      flow([
        {
          id: "build",
          kind: "fanout",
          stage: branch,
          partitions: [
            { id: "web", paths: ["web/**"] },
            { id: "api", paths: ["api/**", "schema/*.sql"], task: "The endpoints." },
          ],
          integrate: { gates: ["tests"], on_conflict: "fail" },
        },
      ]),
    );
    expect(split.ok).toBe(true);
    const s = split.ok ? split.value.get("acme.fanout")?.definition.spec.stages : undefined;
    // The merge re-runs integrate's gates; a branch runs the fanout's (none here).
    expect(passGatesOf(s ?? [], { id: "build", attempt: 1 })).toEqual(["tests"]);
    expect(passGatesOf(s ?? [], { id: "build", attempt: 1, branch: "b1" })).toEqual([]);
  });

  it("runs the judge in every branch's pass, after the fanout's own gates", async () => {
    const r = await compile(
      flow([
        {
          id: "generate",
          kind: "fanout",
          width: 2,
          stage: branch,
          gates: ["tests"],
          select: { strategy: "judge", judge: "judge" },
        },
      ]),
    );
    expect(r.ok).toBe(true);
    const stage = r.ok ? r.value.get("acme.fanout")?.definition.spec.stages[0] : undefined;
    expect(stage?.kind === "fanout" ? branchAgent(stage).gates : undefined).toEqual([
      "tests",
      "judge",
    ]);
  });

  it("refuses what a fanout can't run", async () => {
    expect(
      await problems(
        flow([
          {
            id: "generate",
            kind: "fanout",
            width: 2,
            stage: { ...branch, outputs: ["plan"] },
            gates: ["tests", "ghost"],
            select: { strategy: "best_by", by: "speed.ratio", keep: 3 },
          },
          {
            id: "again",
            kind: "fanout",
            width: 2,
            stage: branch,
            select: { strategy: "judge", judge: "tests" },
          },
          { id: "b1", kind: "agent", outputs: ["change"] },
        ]),
      ),
    ).toEqual(
      expect.arrayContaining([
        ["/spec/stages/0/gates/1", "unknown-gate"],
        ["/spec/stages/0/select/by", "unknown-metric"],
        ["/spec/stages/0/select/keep", "select-keep"],
        ["/spec/stages/0/stage/outputs", "fanout-needs-change"],
        ["/spec/stages/1/kind", "one-fanout"],
        ["/spec/stages/1/select/judge", "judge-not-llm"],
        ["/spec/stages/2/id", "reserved-stage-id"],
      ]),
    );
    expect(
      await problems(
        flow([
          {
            id: "build",
            kind: "fanout",
            stage: { ...branch, outputs: ["change", "plan"], agent: "ghost-free" },
            partitions: [
              { id: "web", paths: ["web/**"] },
              // 128 alternatives: more than a glob may expand to.
              { id: "web", paths: ["{a,b}{c,d}{e,f}{g,h}{i,j}{k,l}{m,n}/**"] },
            ],
            integrate: { gates: ["nope"] },
          },
        ]),
      ),
    ).toEqual(
      expect.arrayContaining([
        ["/spec/stages/0/integrate/gates/0", "unknown-gate"],
        ["/spec/stages/0/partitions/1/id", "duplicate-partition"],
        ["/spec/stages/0/partitions/1/paths", "invalid-glob"],
      ]),
    );
  });

  it("still refuses loop, spawn and wait", async () => {
    expect(
      await problems(
        flow([
          { id: "implement", kind: "agent", outputs: ["change"] },
          { id: "pause", kind: "wait", for: "1h" },
        ]),
      ),
    ).toEqual(expect.arrayContaining([["/spec/stages/1/kind", "unsupported-stage"]]));
  });
});
