import { expect, it } from "vitest";
import { leasedExecutor } from "../../agent-stage/src/executor.ts";
import { type AgentStageRequest, compileFactory, createScheduler } from "../src/index.ts";
import { factoryYaml, loadAgent, runnerYaml, setup } from "./fixture.ts";

it("queues four labelled issues within the global and routed pool caps and spends only active time", async () => {
  const pool = (n: number) => ({
    max_concurrent_runs: n,
    providers: [{ type: "local", isolation: "direct" }],
  });
  const factory = await compileFactory(
    [
      factoryYaml({
        pools: { small: pool(1), large: pool(3) },
        routing: [
          { when: 'work.labels.exists(l, l == "small")', pool: "small" },
          { default: "large" },
        ],
      }),
      runnerYaml,
    ],
    { loadAgent },
  );
  if (!factory.ok) throw Error(JSON.stringify(factory.error));
  const t = await setup({ factory: factory.value });
  const running = new Map<string, () => void>();
  const requests: AgentStageRequest[] = [];
  const scheduler = createScheduler({
    engine: t.engine,
    gates: t.gates,
    effectors: t.effectors,
    workerId: "capacity",
    leaseTtlMs: 24 * 3_600_000,
    resolveRepo: async (slug) => ({
      ok: true,
      value: { cloneUrl: slug, baseRef: "main", baseSha: "a".repeat(40) },
    }),
    executor: {
      async run(req) {
        requests.push(req);
        await new Promise<void>((resolve) => running.set(req.runId, resolve));
        running.delete(req.runId);
        return { kind: "no_op", reason: "Already fixed.", usage: { costUsd: 0, activeMs: 10 } };
      },
    },
  });
  const ids = [];
  for (const [i, label] of ["small", "small", "large", "large"].entries()) {
    ids.push(
      await t.submit({
        dedupeKey: `acme/app#${i + 1}`,
        labels: ["factory", label],
        source: {
          type: "github.issue_labeled",
          externalId: String(i + 1),
          deliveryId: `label-${i}`,
        },
      }),
    );
  }
  const [first, second, third, fourth] = ids as [string, string, string, string];
  const tick = async () => {
    await Promise.all([scheduler.tick(), scheduler.tick()]);
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  await tick();
  expect([...running.keys()]).toEqual([first, third]);
  for (const id of [second, fourth]) {
    expect(await t.view(id)).toMatchObject({
      status: "queued",
      reason: "waiting_for_agent_slot",
      usage: [],
    });
    const events = await t.events(id);
    expect(events.some((e) => e.type === "stage.started")).toBe(false);
    expect(events.find((e) => e.type === "run.status_changed")?.payload).toMatchObject({
      detail: "Waiting for a free agent slot.",
    });
  }
  // Longer than the workflow's entire 60-minute allowance, and within the running attempts' hard
  // cap (their 60 minutes and ten more, ADR-0018), which ends a lease however long its TTL (P2-F38).
  t.clock.now += 65 * 60_000;
  running.get(third)?.();
  await tick();
  await tick();
  expect([...running.keys()]).toEqual([first, fourth]);
  running.get(first)?.();
  await tick();
  await tick();
  expect([...running.keys()]).toEqual([fourth, second]);
  expect(requests.map((r) => [r.pool.name, r.limits.maxMinutes])).toEqual([
    ["small", 60],
    ["large", 60],
    ["large", 60],
    ["small", 60],
  ]);
  for (const finish of running.values()) finish();
  await scheduler.drain();
  for (const id of ids) expect((await t.view(id)).status).toBe("no_op");
  expect((await t.checkLog()).matches).toBe(true);
});

it("releases the agent slot after a watchdog abort and retries the failed attempt", async () => {
  const t = await setup();
  const attempts: number[] = [];
  let firstSignal: AbortSignal | undefined;
  const executor = leasedExecutor(async (request, hooks) => {
    attempts.push(request.stage.attempt);
    if (request.stage.attempt === 1) {
      firstSignal = hooks.signal;
      await new Promise<never>(() => {});
    }
    expect(hooks.signal.aborted).toBe(false);
    return { kind: "no_op", reason: "Already fixed.", usage: { costUsd: 0 } };
  }, 40);
  const scheduler = createScheduler({
    engine: t.engine,
    gates: t.gates,
    effectors: t.effectors,
    maxConcurrent: 1,
    workerId: "watchdog",
    resolveRepo: async (slug) => ({
      ok: true,
      value: { cloneUrl: slug, baseRef: "main", baseSha: "a".repeat(40) },
    }),
    executor: {
      run: (request, hooks) => executor.run({ ...request, limits: { maxMinutes: 0 } }, hooks),
    },
  });
  const id = await t.submit();
  await scheduler.drain();
  expect(attempts).toEqual([1, 2]);
  expect(firstSignal?.aborted).toBe(true);
  expect(scheduler.inFlight()).toBe(0);
  expect((await t.view(id)).status).toBe("no_op");
  expect(await t.events(id)).toContainEqual(
    expect.objectContaining({
      type: "stage.completed",
      payload: expect.objectContaining({
        outcome: "failed",
        error: {
          code: "attempt_timeout",
          message: expect.stringContaining("prepare sandbox network lane"),
        },
      }),
    }),
  );
});
