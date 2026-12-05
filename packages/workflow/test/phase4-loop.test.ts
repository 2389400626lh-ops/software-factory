import { describe, expect, it } from "vitest";
import { dispatchGatePass } from "../src/bench-dispatch.ts";
import type { GatePassRunner } from "../src/contract.ts";
import { gitChangeOf } from "../src/engine.ts";
import { branchResources } from "../src/loop.ts";
import { type ProxyReservation, proxyReservationBook } from "../src/loop-reservation.ts";
import { memoryStore } from "../src/memory-store.ts";
import { exclusiveBenchPlacement } from "../src/placement.ts";
import { pathsToReserve } from "../src/reservations.ts";
import { simulate } from "../src/simulate.ts";
import { foldRun, type RunView } from "../src/state.ts";
import { compileWith, type Harness, setup } from "./fixture.ts";

const fanout = {
  id: "generate",
  kind: "fanout",
  width: 2,
  share: "blackboard",
  stage: { kind: "agent", agent: "implement", permissions: "workspace_write", outputs: ["change"] },
  select: { strategy: "best_by", by: "-diff.lines" },
};
const loop = {
  id: "search",
  kind: "loop",
  max_iterations: 2,
  until: "search.generation >= 2",
  body: [fanout],
};
async function factoryWith(overrides: Record<string, unknown> = {}) {
  return compileWith([
    {
      file: ".factory/workflows/search.yaml",
      data: {
        apiVersion: "factory/v1beta1",
        kind: "WorkflowTemplate",
        metadata: { name: "perf.search", version: 1 },
        spec: {
          defaults: { limits: { max_cost_usd: 1, max_hours: 1 } },
          artifacts: { change: { type: "git/change" } },
          gates: {
            diff_limits: {
              kind: "builtin.diff_limits",
              max_files: 10,
              enforcement: "hard_mandatory",
            },
          },
          approvals: { review: { approvers: { static: ["user:reviewer"] }, binds_to: "change" } },
          stages: [{ ...loop, ...overrides }],
        },
      },
    },
  ]);
}
async function workflow(overrides: Record<string, unknown> = {}) {
  const factory = await factoryWith(overrides);
  const w = factory.get("perf.search");
  if (!w) throw new Error("Missing workflow");
  return w;
}
describe("bounded loop dispatch", () => {
  it("rejects unbounded loops, nested loops and a second body fanout", async () => {
    await expect(workflow({ max_iterations: undefined })).rejects.toThrow(/max_iterations/);
    await expect(workflow({ body: [loop] })).rejects.toThrow(/nested-loop/);
    await expect(workflow({ body: [fanout, { ...fanout, id: "again" }] })).rejects.toThrow(
      /one-fanout/,
    );
  });
  it("replays both iterations and honors until on the last dollar", async () => {
    const r = await simulate(await workflow(), { title: "Tune parser" }, {});
    expect(r.status, JSON.stringify(r.events.slice(-3))).toBe("succeeded");
    expect(r.replayMatches).toBe(true);
    const finish = r.events.find((e) => e.type === "loop.completed");
    expect(finish?.payload).toMatchObject({ iterations: 2, stoppedBy: "until" });
    const starts = r.events.filter((e) => e.type === "fanout.started");
    expect(starts.map((e) => e.payload.branches[0]?.gitBranch)).toEqual(
      [1, 2].map((i) => `factory/${r.runId}/search/i${i}/b1`),
    );
    const cut = r.events.findIndex((e) => e.type === "loop.iteration_completed") + 1;
    const recover = (events: typeof r.events, initial: RunView | null = null) =>
      events.reduce((v, e) => foldRun(v, e), initial);
    const checkpoint = recover(r.events.slice(0, cut));
    expect(checkpoint?.loop?.retained).toHaveLength(1);
    expect(checkpoint?.loop?.best?.hash).toBeTruthy();
    const resumed = recover(r.events.slice(cut), JSON.parse(JSON.stringify(checkpoint)));
    expect(resumed).toEqual(recover(r.events));
  });
  it("renews the iteration budget when the body finishes at its limit", async () => {
    const factory = await factoryWith({
      iteration_budget: { max_cost_usd: 0.25 },
      body: [
        { id: "implement", kind: "agent", permissions: "workspace_write", outputs: ["change"] },
      ],
    });
    const t = await setup({ factory, costUsd: 0.25 });
    const id = await t.submit({ workflow: "perf.search" });
    await t.drain();
    expect((await t.view(id)).loopResults?.search).toMatchObject({
      iterations: 2,
      stoppedBy: "until",
    });
  });
  it("records a gate stage's submitted input in the current iteration", async () => {
    const factory = await factoryWith({
      body: [
        { id: "implement", kind: "agent", permissions: "workspace_write", outputs: ["change"] },
        { id: "review", kind: "gate", input: "implement.change", gates: ["diff_limits"] },
      ],
    });
    const t = await setup({ factory, specsFrom: "perf.search" });
    const id = await t.submit({ workflow: "perf.search" });
    await t.drain();
    const finished = (await t.events(id)).filter((e) => e.type === "loop.iteration_completed");
    expect(finished).toHaveLength(2);
    for (const e of finished) {
      const output = e.payload.outputs.find((o) => o.stage.id === "search.review");
      expect(output).toMatchObject({
        stage: { iteration: e.payload.iteration },
        binding: { name: "change" },
      });
    }
  });
  it("recovers the next dispatch after an iteration commits, with the same bindings, effects and boards", async () => {
    const factory = await factoryWith({
      body: [
        fanout,
        { id: "comment", kind: "effect", effector: "github.comment", input: "change" },
        { id: "review", kind: "approval", policy: "review" },
      ],
    });
    function writeNotes(t: Harness) {
      const execute = t.executor.run.bind(t.executor);
      t.executor.run = async (request, hooks) => {
        if (request.stage.branch === "b1" && hooks.lease) {
          expect(request.loopBranch).toEqual({
            runId: request.runId,
            loopId: "search",
            iteration: request.stage.iteration,
            branch: 1,
          });
          expect(hooks.lease.fence.stream).toBe(
            `run:${request.runId}/search/i${request.stage.iteration}/b1`,
          );
          expect(branchResources(request.runId, request.stage)?.sandboxKey).toBe(
            `factory-${request.runId}-search-i${request.stage.iteration}-b1`,
          );
          const api = t.scheduler.workers.blackboard;
          const before = await api.read("worker-1", hooks.lease.fence);
          expect(before).toMatchObject({ ok: true, value: { notes: [] } });
          const appended = await api.append("worker-1", hooks.lease.fence, {
            text: "Generation " + request.stage.iteration,
          });
          expect(appended.ok).toBe(true);
        }
        return execute(request, hooks);
      };
    }
    async function run(restart: boolean) {
      let t = await setup({
        factory,
        costUsd: 0.1,
        agents: { "search.generate.b2": [{ fail: "retry", retryable: true }] },
      });
      writeNotes(t);
      const id = await t.submit({ workflow: "perf.search" });
      await t.drain();
      expect(await t.decide(id, "approve")).toMatchObject({ ok: true });
      await t.engine.core.fireTimer();
      const checkpoint = await t.view(id);
      expect(checkpoint.loop).toMatchObject({ iteration: 1, completed: 1 });
      expect(checkpoint.loop?.retained).toHaveLength(1);
      if (restart) {
        t = await setup({ factory, store: t.store, blobs: t.blobs, clock: t.clock, costUsd: 0.1 });
        expect(await t.checkLog()).toMatchObject({ matches: true });
        writeNotes(t);
      }
      await t.drain();
      const second = await t.view(id);
      expect(second.loop?.retained).toHaveLength(2);
      expect(
        (
          await t.coordinator.act(
            id,
            {
              kind: "decide",
              approvalId:
                second.current.kind === "approval" ? (second.current.approvalId ?? "") : "",
              decision: "approve",
              bindsTo:
                Object.values(second.approvals).find((a) => a.status === "open")?.bindsTo ?? [],
            },
            { kind: "user", id: "reviewer" },
            "approve-second",
          )
        ).ok,
      ).toBe(true);
      await t.drain();
      const view = await t.view(id);
      expect(view.status).toBe("succeeded");
      expect(view.loop).toBeUndefined();
      for (const i of [1, 2])
        expect(
          view.iterationBoards?.[`factory/${id}/search/i${i}`]?.notes.map((n) => n.text),
        ).toEqual(["Generation " + i]);
      const events = await t.events(id);
      expect(events.filter((e) => e.type === "stage.retry_scheduled")).toHaveLength(1);
      const bindings = events
        .filter((e) => e.type === "loop.iteration_completed")
        .map((e) => e.payload.best?.hash);
      const effects = Object.keys(view.effects).filter(
        (k) => k.endsWith(":github.comment") && k.includes("search.comment"),
      );
      expect(effects).toHaveLength(2);
      expect(await t.checkLog()).toMatchObject({ matches: true });
      return {
        bindings,
        effects,
        refs: events.filter((e) => e.type === "fanout.started").map((e) => e.payload.branches),
      };
    }
    expect(await run(true)).toEqual(await run(false));
  });
  it("holds the combined proxy cap across retries and concurrent branches", async () => {
    const book = proxyReservationBook(memoryStore(), () => 0);
    const grant = {
      loopKey: "factory/r_test/search/a1",
      loopMaxUsd: 1.1,
      key: "factory/r_test/search/a1/i1",
      maxUsd: 1,
      expiresAt: 100,
    };
    expect(await Promise.all(["b1", "b2"].map((id) => book.reserve(grant, id, 0.75)))).toEqual([
      true,
      false,
    ]);
    expect(await book.settle(grant, "b1", 0.4)).toBe(true);
    expect(await book.settle(grant, "b1", 0.4)).toBe(true);
    expect(await book.reserve(grant, "b2.retry", 0.61)).toBe(false);
    expect(await book.reserve(grant, "b2.retry", 0.6)).toBe(true);
    expect(await book.reserve({ ...grant, key: "factory/r_test/search/a1/i2" }, "b1", 0.11)).toBe(
      false,
    );
  });
  it("rejects concurrent claims for the same bench host", async () => {
    const placement = exclusiveBenchPlacement(memoryStore(), [
      {
        hostId: "metal",
        pool: "perf",
        cpuGovernor: "performance",
        async prepare() {},
        async clean() {},
      },
    ]);
    const request = {
      runner: "bench",
      runId: "r_test",
      passId: "p1",
      pool: "perf",
      cpuPinning: true,
      cpuGovernor: "performance",
      idleTimeout: "1m",
    } as const;
    const signal = new AbortController().signal;
    const claims = await Promise.all(
      ["p1", "p2"].map((passId) => placement.acquire({ ...request, passId }, signal)),
    );
    expect(claims.map((c) => c.ok)).toEqual([true, false]);
    if (claims[0]?.ok) {
      expect(Date.parse(claims[0].lease.expiresAt) - Date.now()).toBeGreaterThan(60_000);
      await claims[0].lease.release();
    }
    expect((await placement.acquire(request, signal)).ok).toBe(true);
  });
});

it("routes a bench gate through exclusive placement and releases it when the verifier exits", async () => {
  const factory = await factoryWith();
  const base = factory.get("perf.search");
  if (!base) throw Error("Missing workflow");
  const config = {
    ...base,
    definition: {
      ...base.definition,
      spec: {
        ...base.definition.spec,
        stages: [{ id: "confirm", kind: "gate" as const, runner: "bench", gates: [] }],
      },
    },
    runners: {
      bench: {
        pool: "perf",
        exclusive: true,
        cpu_pinning: true,
        cpu_governor: "performance" as const,
        lifetime: { idle_timeout: "1m" },
      },
    },
  };
  const cleanup: string[] = [];
  const placement = exclusiveBenchPlacement(memoryStore(), [
    {
      hostId: "metal",
      pool: "perf",
      cpuGovernor: "performance",
      async prepare() {},
      async clean(id) {
        cleanup.push(id);
      },
    },
  ]);
  const t = await setup({ factory });
  const id = await t.submit({ workflow: "perf.search" });
  await t.drain();
  const view = await t.view(id);
  const change = gitChangeOf(view, view.loopResults?.search?.best?.hash);
  if (!change) throw Error("Missing selected change");
  const pass = {
    runId: id,
    stage: { id: "confirm", attempt: 1 },
    passId: "confirm1",
    workItem: view.workItem,
    gates: [],
    change,
  };
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const runner: GatePassRunner = {
    async run(request) {
      expect(request.benchLease).toMatchObject({
        hostId: "metal",
        pool: "perf",
        exclusive: true,
        passId: "confirm1",
      });
      entered.resolve();
      await finish.promise;
      return { ok: true, value: { outcome: "satisfied" } };
    },
  };
  const signal = new AbortController().signal;
  const first = dispatchGatePass(config, runner, placement, pass, signal);
  await entered.promise;
  try {
    expect(
      await dispatchGatePass(config, runner, placement, { ...pass, passId: "confirm2" }, signal),
    ).toMatchObject({ ok: false, error: { code: "bench_unavailable" } });
  } finally {
    finish.resolve();
  }
  expect((await first).ok).toBe(true);
  expect(cleanup).toHaveLength(1);
});

it("mints branch tokens under one shared reservation per iteration", async () => {
  const grants: ProxyReservation[] = [];
  const t = await setup({
    factory: await factoryWith(),
    scheduler: {
      access: {
        model: {
          async mint() {
            throw Error("Expected a capped token");
          },
          async mintReserved(lease, grant) {
            grants.push(grant);
            return { ok: true, value: { token: "test-token-capped", expiresAt: lease.expiresAt } };
          },
          async revoke() {},
        },
      },
    },
  });
  const id = await t.submit({ workflow: "perf.search" });
  await t.drain();
  expect((await t.view(id)).status).toBe("succeeded");
  expect(grants.map((g) => [g.key, g.maxUsd])).toEqual([
    [`factory/${id}/search/a1/i1`, 1],
    [`factory/${id}/search/a1/i1`, 1],
    [`factory/${id}/search/a1/i2`, 0.5],
    [`factory/${id}/search/a1/i2`, 0.5],
  ]);
});

it("reserves partition paths under each iteration's holder", async () => {
  const partitioned = {
    id: "generate",
    kind: "fanout",
    stage: fanout.stage,
    partitions: [
      { id: "parser", paths: ["src/**"] },
      { id: "docs", paths: ["docs/**"] },
    ],
    integrate: {},
  };
  const config = await workflow({ body: [partitioned] });
  const run = await simulate(
    config,
    { title: "Split the work" },
    { change: { linesChanged: 0, filesChanged: 0, paths: [] } },
  );
  expect(run.status).toBe("succeeded");
  let view: RunView | null = null;
  const held = [];
  for (const event of run.events) {
    view = foldRun(view, event);
    if (view && event.type === "fanout.started") {
      held.push(pathsToReserve(view, config, { ...event.payload.stage, branch: "b1" })?.holder);
    }
  }
  expect(held).toEqual(
    [1, 2].map((iteration) => ({
      kind: "run",
      runId: run.runId,
      branch: "b1",
      loopBranch: { runId: run.runId, loopId: "search", iteration, branch: 1 },
    })),
  );
});

it("closes an in-flight gate pass and aborts its runner when the loop deadline fires", async () => {
  const factory = await factoryWith({
    total_budget: { max_duration: "1m" },
    body: [
      { id: "implement", kind: "agent", permissions: "workspace_write", outputs: ["change"] },
      { id: "confirm", kind: "gate", input: "implement.change", gates: ["diff_limits"] },
    ],
  });
  let passId = "";
  let signal: AbortSignal | undefined;
  const t = await setup({
    factory,
    scheduler: {
      gates: {
        async run(req, active) {
          passId = req.passId;
          signal = active;
          await new Promise<void>((resolve) =>
            active.addEventListener("abort", () => resolve(), { once: true }),
          );
          return { ok: false, error: { code: "aborted", message: "Loop ended" } };
        },
      },
    },
  });
  const id = await t.submit({ workflow: "perf.search" });
  for (let i = 0; i < 100 && !signal; i++) {
    await t.scheduler.tick();
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  expect(signal?.aborted).toBe(false);
  t.clock.now += 60_000;
  await t.scheduler.tick();
  expect(signal?.aborted).toBe(true);
  await t.drain();
  const v = await t.view(id);
  expect(v.loopResults?.search?.stoppedBy).toBe("budget");
  const expired = v.passes[passId];
  if (!expired) throw Error("Missing timed-out gate pass");
  expect(expired.outcome).toBe("error");
  await t.engine.recordGateEvents(id, [
    {
      key: "late-completion",
      type: "gate.pass_completed",
      payload: {
        runId: id,
        passId: expired.passId,
        stage: expired.stage,
        artifactHash: expired.artifactHash,
        outcome: "satisfied",
      },
    },
  ]);
  expect((await t.view(id)).passes[expired.passId]?.outcome).toBe("error");
  expect((await t.checkLog()).matches).toBe(true);
});
