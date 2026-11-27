/** `simulate` with a fanout (P2-37): branches scripted one by one, a person's pick, a merge. */
import { describe, expect, it } from "vitest";
import { type CompiledWorkflow, simulate } from "../src/index.ts";
import { compileWith } from "./fixture.ts";

async function workflow(fanout: Record<string, unknown>): Promise<CompiledWorkflow> {
  const factory = await compileWith([
    {
      file: ".factory/workflows/fanout.yaml",
      data: {
        apiVersion: "factory/v1beta1",
        kind: "WorkflowTemplate",
        metadata: { name: "perf.search", version: 1 },
        spec: {
          artifacts: { change: { type: "git/change" } },
          stages: [
            {
              id: "generate",
              kind: "fanout",
              stage: {
                kind: "agent",
                agent: "optimizer",
                permissions: "workspace_write",
                outputs: ["change"],
              },
              ...fanout,
            },
            { id: "review", kind: "approval", policy: "review" },
            { id: "merge", kind: "effect", effector: "github.merge_pull_request", input: "change" },
          ],
          approvals: { review: { approvers: { static: ["user:reviewer"] }, binds_to: "change" } },
          gates: {
            differential_test: {
              kind: "command",
              run: "bun diff-test",
              enforcement: "hard_mandatory",
            },
            quick_bench: { kind: "command", run: "bun bench", enforcement: "advisory" },
          },
        },
      },
    },
  ]);
  const w = factory.get("perf.search");
  if (!w) throw new Error("no workflow");
  return w;
}

describe("simulate a fanout", () => {
  it("walks branches, keeps the Pareto front, and merges its best", async () => {
    const w = await workflow({
      width: 3,
      share: "blackboard",
      gates: ["differential_test", "quick_bench"],
      select: { strategy: "pareto", objectives: ["quick_bench.speedup", "-diff.lines"], keep: 2 },
    });
    const bench = (speedup: number) => ({
      outcome: "satisfied" as const,
      metrics: { quick_bench: { speedup } },
    });
    const result = await simulate(
      w,
      { title: "Make pricing.solve faster" },
      {
        branchGates: {
          "generate.b1": [bench(1.21)],
          "generate.b2": [bench(1.34)],
          "generate.b3": [{ outcome: "failed", gate: "differential_test" }],
        },
      },
    );
    expect(result.status).toBe("succeeded");
    expect(result.replayMatches).toBe(true);
    const branches = result.path.filter((s) => s.stage.branch !== undefined);
    expect(branches.map((s) => s.stage.branch).sort()).toEqual(["b1", "b2", "b3"]);
    const selected = result.events.find((e) => e.type === "fanout.selected");
    // Every simulated change is the same size, so the faster b2 dominates b1.
    expect(selected?.payload).toMatchObject({
      strategy: "pareto",
      objectives: ["quick_bench.speedup", "-diff.lines"],
      kept: [{ branch: "b2", metrics: { "quick_bench.speedup": 1.34, "diff.lines": 0 } }],
      dropped: [
        { branch: "b1", reason: "dominated" },
        { branch: "b3", reason: "disqualified" },
      ],
    });
  });

  it("asks a person for a pick, and merges partitions with no pick at all", async () => {
    const picked = await simulate(
      await workflow({ width: 2, select: { strategy: "human" } }),
      { title: "Two attempts at the parser" },
      { answers: ["b2"] },
    );
    expect(picked.status).toBe("succeeded");
    expect(picked.actions[0]).toEqual({ kind: "answer", stage: "generate" });
    expect(picked.events.find((e) => e.type === "fanout.selected")?.payload).toMatchObject({
      strategy: "human",
      kept: [{ branch: "b2" }],
    });
    const merged = await simulate(
      await workflow({
        partitions: [
          { id: "solver", paths: ["src/**"] },
          { id: "bench", paths: ["bench/**"] },
        ],
        integrate: { gates: ["differential_test"] },
      }),
      { title: "Split the work" },
      { change: { paths: [], linesChanged: 0, filesChanged: 0 } },
    );
    expect(merged.status).toBe("succeeded");
    expect(merged.replayMatches).toBe(true);
    expect(merged.events.find((e) => e.type === "fanout.integrated")?.payload).toMatchObject({
      outcome: "merged",
      branches: ["b1", "b2"],
    });
  });
});
