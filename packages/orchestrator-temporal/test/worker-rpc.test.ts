import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
  createTemporalOrchestrator,
  createTemporalWorkerSupervisor,
  decodeRequest,
  decodeResponse,
  encodeFrame,
  frameReader,
  MAX_FRAME_BYTES,
} from "../src/index.ts";
import { executionId, fixture, request } from "./fixture.ts";

const node = spawnSync("node", ["--version"], { encoding: "utf8" });
const live = Number(node.stdout?.match(/^v(\d+)/)?.[1]) >= 24 ? it : it.skip;
live(
  "Node 24 worker fences activities, races redelivery, and recovers an external receipt after SIGKILL",
  async () => {
    const options = fixture(),
      worker = createTemporalWorkerSupervisor({
        ...options,
        versionRegistryPath: fileURLToPath(new URL("./version-registry.ts", import.meta.url)),
      });
    let epoch = 1;
    const receiptKey = "test-effect";
    let effects = 0;
    const orch = createTemporalOrchestrator({
      ...options,
      transport: worker,
      currentEpoch: () => epoch,
      readExternalReceipt: async () => {
        const receipt = await options.store.transaction((tx) => tx.get("receipt", receiptKey));
        return receipt ? { found: true, result: receipt } : { found: false };
      },
    });
    const timer = { executionId, timerId: "approval", coordinatorEpoch: 1 };
    const signal = {
      executionId,
      commandId: "approval",
      kind: "approval" as const,
      coordinatorEpoch: 1,
    };
    const activity = {
      executionId,
      activityId: `${executionId}:apply`,
      idempotencyKey: receiptKey,
    };
    try {
      expect(await orch.start(request)).toMatchObject({ ok: true });
      expect(await orch.sleep({ ...timer, kind: "approval", dueAtMs: 0 })).toMatchObject({
        ok: true,
      });
      expect((await orch.inspect(executionId))?.signals).toHaveLength(0);
      const fired = await Promise.all([orch.fireTimer(timer), orch.fireTimer(timer)]);
      expect(fired.map((f) => f.ok && f.value.duplicate).sort()).toEqual([false, true]);
      expect(await orch.deliverSignal(signal)).toMatchObject({
        ok: true,
        value: { duplicate: false },
      });
      expect(await orch.deliverSignal(signal)).toMatchObject({
        ok: true,
        value: { duplicate: true },
      });
      epoch++;
      for (const stale of [
        orch.deliverSignal(signal),
        orch.fireTimer(timer),
        orch.sleep({ ...timer, kind: "approval", dueAtMs: 0 }),
        orch.complete({ executionId, commandId: "done", outcome: "failed", coordinatorEpoch: 1 }),
        orch.retry({ ...activity, coordinatorEpoch: 1, execute: async () => ++effects }),
      ]) {
        expect(await stale).toMatchObject({ ok: false, error: { code: "stale_epoch" } });
      }
      expect(effects).toBe(0);
      const pid = worker.pid;
      if (!pid) throw new Error("Missing worker PID");
      const interrupted = await orch.retry({
        ...activity,
        coordinatorEpoch: 2,
        execute: async () => {
          effects++;
          await options.store.transaction((tx) => tx.put("receipt", receiptKey, "landed"));
          process.kill(pid, "SIGKILL");
          return "landed";
        },
      });
      expect(interrupted).toMatchObject({ ok: false, error: { code: "backend_unavailable" } });
      await worker.restart();
      expect(worker.pid).not.toBe(pid);
      const recovered = await orch.retry({
        ...activity,
        coordinatorEpoch: 2,
        execute: async () => ++effects,
      });
      expect(recovered).toMatchObject({
        ok: true,
        value: { replayed: true, result: "landed", attempts: 0 },
      });
      expect(effects).toBe(1);
      expect(
        await orch.complete({
          executionId,
          commandId: "done",
          outcome: "succeeded",
          coordinatorEpoch: 2,
        }),
      ).toMatchObject({ ok: true, value: { status: "succeeded" } });
      const v2 = await orch.start({
        ...request,
        runId: "another",
        workflowVersion: "workflow@2",
        coordinatorEpoch: 2,
      });
      if (!v2.ok) throw new Error(v2.error.message);
      const finish = {
        executionId: v2.value.pin.executionId,
        commandId: "done",
        coordinatorEpoch: 2,
        outcome: "succeeded" as const,
      };
      expect(await orch.complete(finish)).toMatchObject({ ok: false });
      expect(await orch.complete({ ...finish, detail: { review: "approved" } })).toMatchObject({
        ok: true,
      });
      const newPid = worker.pid;
      if (!newPid) throw new Error("Missing restarted worker PID");
      await worker.close();
      expect(() => process.kill(newPid, 0)).toThrow();
    } finally {
      await orch.close();
      await worker.close();
      await options.store.close();
    }
  },
);

it("rejects unknown methods, malformed envelopes, invalid UTF-8 and unterminated oversized frames", () => {
  expect(() =>
    decodeRequest(encodeFrame({ jsonrpc: "2.0", id: 1, method: "unknown", params: {} })),
  ).toThrow();
  for (const value of [
    { id: "1", result: "accepted" },
    { id: 1, result: {} },
    { id: 1, result: "accepted", error: {} },
    { id: 1, error: { code: -32000, data: "unknown", message: "test" } },
  ]) {
    expect(() => decodeResponse(encodeFrame({ jsonrpc: "2.0", ...value }))).toThrow();
  }
  const receive = frameReader(() => {});
  expect(() => receive(Buffer.from([0xff, 10]))).toThrow();
  expect(() => frameReader(() => {})(Buffer.alloc(MAX_FRAME_BYTES + 1))).toThrow();
});
