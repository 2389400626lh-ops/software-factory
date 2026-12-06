import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openSqlite } from "@agentrail/store";
import {
  createLocalOrchestrator,
  createOrchestratorRouter,
  type OrchestratorRunPin,
} from "@agentrail/workflow";
import { expect, it } from "vitest";
import {
  createInProcessTemporalTransport,
  createTemporalOrchestrator,
  replayTemporalHistory,
  temporalVersions,
} from "../src/index.ts";
import { executionId, fixture, ids, request } from "./fixture.ts";
import { workflowVersions as registry } from "./version-registry.ts";

it("reopens a v1 SQLite history after adding v2, preserving its decision and receipt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-p5-11-")),
    path = join(dir, "temporal.sqlite");
  const { open } = process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node");
  const options = fixture(),
    pin: OrchestratorRunPin = { ...ids, executionId, backend: "temporal" };
  const v1 = temporalVersions(["workflow@1"]),
    both = temporalVersions(options.workflowVersions);
  let store = await openSqlite(open, path);
  const activity = {
    executionId,
    activityId: `${executionId}:merge`,
    idempotencyKey: "merge",
    coordinatorEpoch: 1,
  };
  let effects = 0;
  try {
    const old = createTemporalOrchestrator({
      ...options,
      store,
      transport: createInProcessTemporalTransport(ids.cellId, "eu", v1),
    });
    expect(await old.start(request)).toMatchObject({ ok: true });
    expect(await old.retry({ ...activity, execute: async () => ++effects })).toMatchObject({
      ok: true,
    });
    expect(
      await old.complete({
        executionId,
        commandId: "approved",
        outcome: "succeeded",
        coordinatorEpoch: 1,
      }),
    ).toMatchObject({ ok: true });
    const history = await old.history(executionId);
    const decision = replayTemporalHistory(pin, history, v1);
    await old.close();
    await store.close();
    store = await openSqlite(open, path);
    const upgraded = createTemporalOrchestrator({ ...options, store });
    expect(await upgraded.history(executionId)).toStrictEqual(history);
    expect(replayTemporalHistory(pin, history, both)).toStrictEqual(decision);
    expect(await upgraded.retry({ ...activity, execute: async () => ++effects })).toMatchObject({
      ok: true,
      value: { replayed: true, result: 1 },
    });
    expect(effects).toBe(1);
    expect(() =>
      replayTemporalHistory({ ...pin, workflowVersion: "workflow@2" }, history, both),
    ).toThrow();
    expect(() => replayTemporalHistory(pin, [...history, ...history], both)).toThrow();
    expect(await upgraded.start({ ...request, workflowVersion: "workflow@2" })).toMatchObject({
      ok: false,
      error: { code: "version_pin_mismatch" },
    });
    expect(
      await upgraded.start({ ...request, runId: "new", workflowVersion: "workflow@2" }),
    ).toMatchObject({ ok: true });
    await upgraded.close();
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("rejects a foreign endpoint, foreign start, and suspended placement before dispatch", async () => {
  const options = fixture();
  let calls = 0;
  const worker = {
    ...options.transport,
    cellId: "foreign",
    exchange: (line: string) => {
      calls++;
      return options.transport.exchange(line);
    },
  };
  const orch = createTemporalOrchestrator({ ...options, transport: worker });
  for (const op of [orch.start(request), orch.start({ ...request, cellId: "foreign" })])
    expect(await op).toMatchObject({ ok: false, error: { code: "placement_mismatch" } });
  options.placement.suspendCell(ids.cellId);
  expect(await orch.start(request)).toMatchObject({
    ok: false,
    error: { code: "placement_mismatch" },
  });
  expect(calls).toBe(0);
});

it("leaves solo routing usable with the worker absent and refuses to adopt a local execution", async () => {
  const bin = fileURLToPath(new URL("../../../packages/cli/src/bin.ts", import.meta.url));
  const help = spawnSync(process.execPath, [bin, "--help"], {
    encoding: "utf8",
    timeout: 20_000,
    env: { ...process.env, TEMPORAL_ADDRESS: "127.0.0.1:1" },
  });
  expect(help.status).toBe(0);
  expect(help.stdout).toContain("factory: the software factory CLI");
  const options = fixture(),
    local = createLocalOrchestrator(options);
  const solo = createOrchestratorRouter({ store: options.store, local });
  expect(await solo.start(request)).toMatchObject({
    ok: true,
    value: { pin: { backend: "local" } },
  });
  expect(await solo.start({ ...request, runId: "remote", backend: "temporal" })).toMatchObject({
    ok: false,
    error: { code: "backend_unavailable" },
  });
  expect(await createTemporalOrchestrator(options).start(request)).toMatchObject({
    ok: false,
    error: { code: "backend_pin_mismatch" },
  });
});

it("rolls back a transition if the worker reply is malformed or belongs to another request", async () => {
  for (const response of [
    '{"jsonrpc":"2.0","id":1,"result":42}\n',
    '{"jsonrpc":"2.0","id":1,"result":"accepted"}\n',
  ]) {
    const options = fixture();
    const orch = createTemporalOrchestrator({
      ...options,
      transport: { ...options.transport, exchange: async () => response },
    });
    expect(await orch.start(request)).toMatchObject({
      ok: false,
      error: { code: "backend_unavailable" },
    });
    expect(await createLocalOrchestrator(options).pin(executionId)).toBeUndefined();
  }
});

it("serializes activity admission across clients on the same store", async () => {
  const options = fixture(),
    first = createTemporalOrchestrator(options),
    second = createTemporalOrchestrator(options);
  await first.start(request);
  const r = {
    executionId,
    activityId: `${executionId}:merge`,
    idempotencyKey: "merge",
    coordinatorEpoch: 1,
  };
  let enter!: () => void, finish!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let effects = 0;
  const work = first.retry({
    ...r,
    execute: async () => {
      effects++;
      enter();
      await blocked;
      return "landed";
    },
  });
  try {
    await entered;
    expect(await second.retry({ ...r, execute: async () => ++effects })).toMatchObject({
      ok: false,
      error: { code: "activity_failed" },
    });
  } finally {
    finish();
  }
  expect(await work).toMatchObject({ ok: true });
  expect(await second.retry({ ...r, execute: async () => ++effects })).toMatchObject({
    ok: true,
    value: { replayed: true },
  });
  expect(effects).toBe(1);
});

it("owns one durable coordinator queue row per pending deadline and cancels it at completion", async () => {
  const options = fixture(),
    orch = createTemporalOrchestrator(options);
  await orch.start(request);
  const sleep = {
    executionId,
    timerId: "sleep",
    dueAtMs: 300,
    coordinatorEpoch: 1,
    kind: "sleep" as const,
  };
  await Promise.all([orch.sleep(sleep), orch.sleep(sleep)]);
  const due = () =>
    options.store.transaction(async (tx) => (await tx.due?.("timer", 300, 10, 0)) ?? []);
  expect(await due()).toHaveLength(1);
  expect(JSON.parse((await due())[0]?.body ?? "null")).toMatchObject({
    executionId,
    timerId: "sleep",
  });
  await orch.fireTimer(sleep);
  expect(await due()).toHaveLength(0);
  await orch.sleep({ ...sleep, timerId: "other" });
  await orch.complete({ executionId, commandId: "done", coordinatorEpoch: 1, outcome: "canceled" });
  expect(await due()).toHaveLength(0);
});

it("dispatches persisted decisions to their pinned implementation after a version upgrade", async () => {
  const options = fixture();
  const orch = createTemporalOrchestrator({
    ...options,
    transport: createInProcessTemporalTransport(ids.cellId, "eu", registry),
  });
  await orch.start(request);
  await orch.complete({
    executionId,
    coordinatorEpoch: 1,
    commandId: "done",
    outcome: "succeeded",
  });
  const old = await orch.inspect(executionId);
  expect(old?.finalDecision?.outcome).toBe("succeeded");
  const upgraded = await orch.start({ ...request, runId: "v2", workflowVersion: "workflow@2" });
  if (!upgraded.ok) throw new Error(upgraded.error.message);
  const complete = {
    executionId: upgraded.value.pin.executionId,
    commandId: "done",
    coordinatorEpoch: 1,
    outcome: "succeeded" as const,
  };
  expect(await orch.complete(complete)).toMatchObject({ ok: false });
  expect(await orch.complete({ ...complete, detail: { review: "approved" } })).toMatchObject({
    ok: true,
  });
  // A syntactically valid substitution still differs from the coordinator's committed digest.
  await options.store.transaction(async (tx) => {
    const key = `orchestrator/v1/run/${executionId}`;
    const durable = JSON.parse((await tx.get("checkpoint", key)) ?? "null");
    durable.history.at(-1).outcome = "failed";
    await tx.put("checkpoint", key, JSON.stringify(durable));
  });
  await expect(orch.inspect(executionId)).rejects.toThrow("committed digest");
});
