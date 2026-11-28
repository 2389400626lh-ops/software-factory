/**
 * The scripted executor's `factory/tasks` output (P2-49): the JSON task list a spawn stage reads
 * (`SpawnTaskList`), so `simulate` (`factory simulate`) of a spawn workflow plans its children
 * instead of blocking on a list that isn't one.
 */
import type { FactoryEvent } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import {
  type AgentStageRequest,
  checkTaskList,
  compileFactory,
  type FactoryDocument,
  memoryBlobStore,
  scriptedExecutor,
  simulate,
} from "../src/index.ts";
import { factoryYaml, loadAgent, runnerYaml } from "./fixture.ts";

const planFlow: FactoryDocument = {
  file: ".factory/workflows/plan.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "WorkflowTemplate",
    metadata: { name: "acme.plan", version: 1 },
    spec: {
      artifacts: { tasks: { type: "factory/tasks" } },
      stages: [
        { id: "plan", kind: "agent", agent: "planner", outputs: ["tasks"] },
        { id: "fan", kind: "spawn", template: "acme.task", from: "tasks" },
      ],
    },
  },
};

const taskFlow: FactoryDocument = {
  file: ".factory/workflows/task.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "WorkflowTemplate",
    metadata: { name: "acme.task", version: 1 },
    spec: {
      artifacts: { change: { type: "git/change" } },
      stages: [
        {
          id: "implement",
          kind: "agent",
          agent: "implementer",
          permissions: "workspace_write",
          outputs: ["change"],
        },
      ],
    },
  },
};

const request = (stage: { id: string; branch?: string }): AgentStageRequest =>
  ({
    runId: "r_1",
    stage: { attempt: 1, ...stage },
    workItem: { title: "Split the settings work" },
    outputs: [{ name: "tasks", type: "factory/tasks" }],
  }) as unknown as AgentStageRequest;

async function listOf(
  executor: ReturnType<typeof scriptedExecutor>,
  blobs: ReturnType<typeof memoryBlobStore>,
  req: AgentStageRequest,
) {
  const out = await executor.run(req, { onEvent: () => {}, heartbeat: () => {} } as never);
  if (out.kind !== "submitted") throw new Error(`not submitted: ${out.kind}`);
  const artifact = out.artifacts[0];
  expect(artifact).toMatchObject({
    name: "tasks",
    type: "factory/tasks",
    mediaType: "application/json",
  });
  const bytes = await blobs.get(artifact?.hash ?? "");
  const text = new TextDecoder().decode(bytes?.content ?? new Uint8Array());
  expect(artifact?.sizeBytes).toBe(new TextEncoder().encode(text).byteLength);
  return JSON.parse(text) as unknown;
}

describe("the scripted executor's factory/tasks output (P2-49)", () => {
  it("writes a task list a spawn stage accepts: one task after the work item by default", async () => {
    const blobs = memoryBlobStore();
    const list = await listOf(scriptedExecutor({ blobs }), blobs, request({ id: "plan" }));
    expect(list).toEqual({ tasks: [{ id: "task_1", title: "Split the settings work" }] });
    expect(checkTaskList(list)).toMatchObject({ ok: true });
  });

  it("writes the stage's scripted list, by stage or by branch", async () => {
    const blobs = memoryBlobStore();
    const tasks = [
      { id: "schema", title: "Add the table" },
      { id: "api", title: "Serve it", dependsOn: ["schema"] },
    ];
    const executor = scriptedExecutor({
      blobs,
      tasks: { plan: tasks, "gen.b2": [{ id: "only", title: "Just this" }] },
    });
    expect(await listOf(executor, blobs, request({ id: "plan" }))).toEqual({ tasks });
    expect(await listOf(executor, blobs, request({ id: "gen", branch: "b2" }))).toEqual({
      tasks: [{ id: "only", title: "Just this" }],
    });
  });

  it("lets simulate run a spawn workflow: the spawn stage plans its child and the run goes on", async () => {
    const compiled = await compileFactory([factoryYaml(), runnerYaml, planFlow, taskFlow], {
      loadAgent,
    });
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.error));
    const workflow = compiled.value.get("acme.plan");
    if (!workflow) throw new Error("no acme.plan");
    const result = await simulate(workflow, { title: "Split the settings work" });
    const planned = result.events.filter((e: FactoryEvent) => e.type === "spawn.planned");
    expect(planned).toHaveLength(1);
    expect(JSON.stringify(planned[0]?.payload)).toContain("task_1");
    expect(result.path.map((s) => s.stage.id)).toEqual(["plan", "fan"]);
    expect(result.status).not.toBe("blocked");
    expect(result.replayMatches).toBe(true);
  });
});
