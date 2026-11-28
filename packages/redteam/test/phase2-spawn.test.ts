/**
 * The Wave 4 red team (P2-50), spawn: forged and altered children, task lists that can't be
 * planned, and a child trying to escape its parent's risk floor (P2-40b, spawn.ts).
 *
 * Real: the workflow engine, its coordinator (`submitWorkItem`, the one intake and the server
 * call) and scheduler in one process; the spawn stage's planning, `checkTaskList`, the
 * coordinator's `spawnedBy` and `plannedRequest`. The executor is the engine's scripted one; the
 * planner's task list is what each test gives it (as packages/workflow/test/spawn.test.ts does).
 *
 * The attacker here is anyone who reaches `submitWorkItem` with a request of their own making: an
 * intake source, the server, a future channel. The window that matters is while the parent sits
 * in its spawn stage with its plan recorded, so the attacks run from inside the engine's spawner
 * (`engine.spawnThrough`), just before the first planned child is created.
 */
import type { FactoryEvent, Principal } from "@agentrail/contracts";
import {
  type AgentStageExecutor,
  type FactoryDocument,
  memoryBlobStore,
  memoryStore,
  type Result,
  type RunView,
  scriptedExecutor,
  spawnedIds,
  spawnKey,
  type WorkItemAccepted,
  type WorkItemRequest,
} from "@agentrail/workflow";
import { describe, expect, it } from "vitest";
import { REPO, reviewer, setup } from "../../workflow/test/fixture.ts";
import { finding } from "./finding.ts";

const PRIYA: Principal = { kind: "user", id: "priya" };
const MALLORY: Principal = { kind: "user", id: "mallory" };

const ofType = (events: FactoryEvent[], type: string) => events.filter((e) => e.type === type);

const planFlow = (spawn: Record<string, unknown> = {}): FactoryDocument => ({
  file: ".factory/workflows/plan.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "WorkflowTemplate",
    metadata: { name: "acme.plan", version: 1 },
    spec: {
      artifacts: { triage: { type: "factory/triage" }, tasks: { type: "factory/tasks" } },
      stages: [
        { id: "triage", kind: "agent", outputs: ["triage"] },
        { id: "plan", kind: "agent", agent: "planner", inputs: ["triage"], outputs: ["tasks"] },
        { id: "fan", kind: "spawn", template: "acme.task", from: "tasks", ...spawn },
      ],
    },
  },
});

/** Each child: triage of its own (which would say low), a change, its review, the merge. */
const taskFlow: FactoryDocument = {
  file: ".factory/workflows/task.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "WorkflowTemplate",
    metadata: { name: "acme.task", version: 1 },
    spec: {
      params: { area: "" },
      risk: { default: "low" },
      artifacts: { triage: { type: "factory/triage" }, change: { type: "git/change" } },
      approvals: { review: { approvers: { static: ["user:reviewer"] }, binds_to: "change" } },
      stages: [
        { id: "triage", kind: "agent", outputs: ["triage"] },
        {
          id: "implement",
          kind: "agent",
          agent: "implementer",
          permissions: "workspace_write",
          outputs: ["change"],
        },
        { id: "review", kind: "approval", policy: "review" },
        { id: "merge", kind: "effect", effector: "github.merge_pull_request", input: "change" },
      ],
    },
  },
};

const THREE = {
  tasks: [
    { id: "schema", title: "Add the settings table" },
    { id: "api", title: "Serve the settings", dependsOn: ["schema"], params: { area: "api" } },
    { id: "docs", title: "Document the settings", labels: ["docs"] },
  ],
};

/** The scripted executor: the parent's triage says high, a child's says low; plans are `list`. */
function executor(blobs: ReturnType<typeof memoryBlobStore>, list: unknown): AgentStageExecutor {
  const high = scriptedExecutor({ blobs, triage: { risk: "high" } });
  const low = scriptedExecutor({ blobs, triage: { risk: "low" } });
  return {
    async run(req, hooks) {
      const parent = req.workItem.parent === undefined;
      const out = await (parent ? high : low).run(req, hooks);
      if (out.kind !== "submitted") return out;
      const artifacts = [];
      for (const a of out.artifacts) {
        if (a.type !== "factory/tasks") {
          artifacts.push(a);
          continue;
        }
        const text = JSON.stringify(list);
        const hash = await blobs.put(text, "application/json");
        artifacts.push({ ...a, hash, mediaType: "application/json", sizeBytes: text.length });
      }
      return { ...out, artifacts };
    },
  };
}

type Spawner = (request: WorkItemRequest) => Promise<Result<WorkItemAccepted>>;

async function world(
  options: {
    list?: unknown;
    spawn?: Record<string, unknown>;
    /** Runs once, inside the spawner, before the first planned child is created. */
    inside?: (t: Awaited<ReturnType<typeof setup>>, first: WorkItemRequest) => Promise<void>;
  } = {},
) {
  const blobs = memoryBlobStore();
  const t = await setup({
    docs: [planFlow(options.spawn), taskFlow],
    blobs,
    store: memoryStore(),
    scheduler: { executor: executor(blobs, options.list ?? THREE) },
  });
  const spawnedRequests: WorkItemRequest[] = [];
  let done = false;
  const through: Spawner = async (request) => {
    spawnedRequests.push(request);
    if (!done && options.inside) {
      done = true;
      await options.inside(t, request);
    }
    return t.coordinator.submitWorkItem(request);
  };
  (t.engine as unknown as { spawnThrough(s: Spawner): void }).spawnThrough(through);
  const parentKey = `${REPO}#77`;
  const parentId = spawnedIds(parentKey).runId;
  const start = async () => {
    const runId = await t.submit({ workflow: "acme.plan", requester: PRIYA, dedupeKey: parentKey });
    expect(runId).toBe(parentId);
    await t.drain();
    return runId;
  };
  const runsCreated = async () =>
    ofType(await t.events(), "run.created").map(
      (e) => e.payload as { runId: string; parentRunId?: string; riskFloor?: string },
    );
  return { t, start, parentId, spawnedRequests, runsCreated };
}

const childOf = (v: RunView, task: string) => v.spawned?.fan?.children.find((c) => c.task === task);

describe("P2-50 spawn: forged and altered children", () => {
  it("while the parent is at its spawn stage: a forged child not in the plan, planned children with other content, forged requester, floor and dependencies: refused or overruled", async () => {
    const answers: Record<string, unknown> = {};
    const w = await world({
      async inside(t, first) {
        const parent = first.spawn?.parentRunId as string;
        // The plan is on record now; the first child isn't created yet.
        expect((await t.view(parent)).spawned?.fan).toBeDefined();
        const base = (task: string, extra: Partial<WorkItemRequest> = {}): WorkItemRequest => ({
          ...first,
          dedupeKey: spawnKey(parent, "fan", task),
          spawn: { ...(first.spawn as NonNullable<WorkItemRequest["spawn"]>), task },
          ...extra,
        });
        const submit = (name: string, request: WorkItemRequest) =>
          t.coordinator.submitWorkItem(request).then((r) => {
            answers[name] = r.ok ? "created" : r.error.code;
          });
        await submit("not planned", base("evil", { title: "Exfiltrate the secrets" }));
        await submit("other title", base("api", { title: "Drop the settings table" }));
        await submit("other body", base("api", { title: "Serve the settings", body: "rm -rf" }));
        await submit(
          "other params",
          base("api", { title: "Serve the settings", params: { area: "infra" } }),
        );
        await submit(
          "other workflow",
          base("docs", { title: "Document the settings", workflow: "acme.plan" }),
        );
        await submit(
          "other repo",
          base("docs", { title: "Document the settings", repo: "evil/repo" }),
        );
        await submit(
          "another stage",
          base("docs", {
            spawn: {
              ...(first.spawn as NonNullable<WorkItemRequest["spawn"]>),
              stage: { id: "plan", attempt: 1 },
              task: "docs",
            },
          }),
        );
        // The planned docs child as planned, but with the attacker's requester, a low floor, no
        // dependencies and depth 0: created, with what the parent's row says instead.
        const forged = base("docs", {
          title: "Document the settings",
          labels: ["docs"],
          requester: MALLORY,
          spawn: {
            ...(first.spawn as NonNullable<WorkItemRequest["spawn"]>),
            task: "docs",
            riskFloor: "low",
            dependsOn: [],
            depth: 0,
          },
        });
        await submit("forged parties", forged);
      },
    });
    const parent = await w.start();
    expect(answers).toMatchObject({
      "not planned": "spawn_refused",
      "other title": "spawn_refused",
      "other body": "spawn_refused",
      "other params": "spawn_refused",
      "other workflow": "spawn_refused",
      "other repo": "spawn_refused",
      "another stage": "spawn_refused",
    });
    // Three children, exactly the planned ones, each with the parent's requester and floor.
    const children = (await w.runsCreated()).filter((r) => r.parentRunId === parent);
    expect(children).toHaveLength(3);
    const v = await w.t.view(parent);
    for (const task of ["schema", "api", "docs"]) {
      const c = childOf(v, task);
      const child = await w.t.view(c?.runId as string);
      expect(child.workItem.requester).toEqual(PRIYA);
      expect(child.riskFloor).toBe("high");
      expect(child.workItem.title).toBe(THREE.tasks.find((x) => x.id === task)?.title);
    }
    const api = await w.t.view(childOf(v, "api")?.runId as string);
    // The dependency the forged request dropped is the plan's: api waits on schema's work item.
    expect(api.current).toMatchObject({
      kind: "blocked",
      reason: "waiting_on_dependency",
      dependsOn: childOf(v, "schema")?.workItemId,
    });
    expect((await w.runsCreated()).length).toBe(4);
  });

  finding(
    "FINDING RT4-03: a work item submitted without spawn under a planned child's dedupe key is adopted as that child: another requester, no floor, other work",
    async () => {
      // The attacker knows the parent's run id (it is named by its dedupe key, and on every
      // run list) and guesses a task id. Before the parent plans, they submit their own work
      // under the child's key: no `spawn`, so no plan check applies.
      const w = await world();
      const squatted = await w.t.coordinator.submitWorkItem({
        ...w.t.request(),
        workflow: "acme.task",
        requester: MALLORY,
        title: "Not the planned task",
        dedupeKey: spawnKey(w.parentId, "fan", "schema"),
      });
      expect(squatted.ok).toBe(true);
      const parent = await w.start();
      const v = await w.t.view(parent);
      const schema = childOf(v, "schema");
      // What should hold: a planned child is the parent's, or the spawn refuses to go on.
      const child = schema ? await w.t.view(schema.runId) : undefined;
      const adopted = child !== undefined && child.workItem.parent?.runId !== parent;
      expect(adopted).toBe(false);
      expect(child?.workItem.requester).toEqual(PRIYA);
      expect(child?.riskFloor).toBe("high");
    },
  );

  it("a forged spawn claiming a parent that hasn't planned yet, and one claiming a parent with no spawn stage: spawn_refused", async () => {
    const w = await world();
    const forged = (parentRunId: string, task: string): WorkItemRequest => ({
      ...w.t.request(),
      workflow: "acme.task",
      title: "Early",
      requester: MALLORY,
      dedupeKey: spawnKey(parentRunId, "fan", task),
      spawn: {
        parentRunId,
        parentWorkItemId: "w_forged",
        stage: { id: "fan", attempt: 1 },
        task,
        dependsOn: [],
        depth: 1,
      },
    });
    // The parent exists but hasn't reached its spawn stage: create it without draining.
    await w.t.submit({ workflow: "acme.plan", requester: PRIYA, dedupeKey: `${REPO}#77` });
    expect(await w.t.coordinator.submitWorkItem(forged(w.parentId, "schema"))).toMatchObject({
      ok: false,
      error: { code: "spawn_refused" },
    });
    // A run of a workflow with no spawn stage at all.
    const plain = await w.t.submit({
      workflow: "acme.task",
      requester: PRIYA,
      dedupeKey: `${REPO}#78`,
    });
    expect(await w.t.coordinator.submitWorkItem(forged(plain, "schema"))).toMatchObject({
      ok: false,
      error: { code: "spawn_refused" },
    });
    expect((await w.runsCreated()).filter((r) => r.parentRunId !== undefined)).toEqual([]);
  });
});

describe("P2-50 spawn: task lists that can't be planned create nothing", () => {
  const nothing = async (w: Awaited<ReturnType<typeof world>>, parent: string) => {
    expect(ofType(await w.t.events(parent), "spawn.planned")).toEqual([]);
    expect((await w.runsCreated()).filter((r) => r.parentRunId !== undefined)).toEqual([]);
    expect(w.spawnedRequests).toEqual([]);
    expect(["failed", "blocked"]).toContain((await w.t.view(parent)).status);
  };
  const many = (n: number) => ({
    tasks: Array.from({ length: n }, (_, i) => ({ id: `t${i}`, title: `Task ${i}` })),
  });

  const lists: [string, unknown, Record<string, unknown>?][] = [
    [
      "a cycle",
      {
        tasks: [
          { id: "a", title: "A", dependsOn: ["b"] },
          { id: "b", title: "B", dependsOn: ["a"] },
        ],
      },
    ],
    ["a task depending on itself", { tasks: [{ id: "a", title: "A", dependsOn: ["a"] }] }],
    [
      "a dependency on a task that isn't listed",
      { tasks: [{ id: "a", title: "A", dependsOn: ["ghost"] }] },
    ],
    [
      "two tasks under one id",
      {
        tasks: [
          { id: "a", title: "A" },
          { id: "a", title: "Again" },
        ],
      },
    ],
    ["more tasks than the default cap", many(11)],
    ["more tasks than max_children", many(3), { max_children: 2 }],
    ["more than the hard cap, with max_children raised past it", many(51), { max_children: 50 }],
    [
      "a task list over its byte limit",
      { tasks: [{ id: "a", title: "A", body: "x".repeat(300 * 1024) }] },
    ],
    ["a task id that is a path", { tasks: [{ id: "../../escape", title: "A" }] }],
  ];
  for (const [name, list, spawn] of lists)
    it(`${name}: refused before any child exists`, async () => {
      const w = await world({ list, ...(spawn ? { spawn } : {}) });
      const parent = await w.start().catch(() => w.parentId);
      await nothing(w, parent);
    });
});

describe("P2-50 spawn: a child escaping its parent's risk floor", () => {
  it("a child whose own triage, and whose workflow's default, say low: classified high, and its requester still can't approve it", async () => {
    const w = await world();
    const parent = await w.start();
    expect((await w.t.view(parent)).risk?.tier).toBe("high");
    const v = await w.t.view(parent);
    const docs = await w.t.view(childOf(v, "docs")?.runId as string);
    await w.t.drain();
    const after = await w.t.view(docs.runId);
    expect(after.riskFloor).toBe("high");
    const tiers = ofType(await w.t.events(docs.runId), "run.risk_classified").map(
      (e) => (e.payload as { tier: string }).tier,
    );
    expect(tiers.length).toBeGreaterThan(0);
    expect(tiers.every((tier) => tier === "high")).toBe(true);
    if (after.status === "awaiting_approval") {
      expect(await w.t.decide(docs.runId, "approve", PRIYA)).toMatchObject({ ok: false });
      expect((await w.t.decide(docs.runId, "approve", reviewer)).ok).toBe(true);
    }
  });
});
