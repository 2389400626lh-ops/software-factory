import type { Fence } from "@agentrail/core";
import { expect, it } from "vitest";
import type {
  AgentStageHooks,
  AgentStageOutcome,
  AttemptAssignment,
  WorkerService,
} from "../src/contract.ts";
import { createWorkerRunner } from "../src/worker.ts";

const fence: Fence = { stream: "run:r_1", holder: "box", epoch: 1, generation: 1 };
const leaseId = "r_1:work:1:g1e1";
const ttlMs = 30_000;
const finishOutcome: AgentStageOutcome = {
  kind: "failed",
  error: { code: "fixture", message: "fixture" },
  retryable: false,
  usage: { costUsd: 0 },
};

for (const reason of ["report", "release", "expire", "cancel", "restart"] as const) {
  it(`unpublishes before processing the terminal worker action after ${reason}`, async () => {
    let time = 100;
    let authorityEpoch = 1;
    let transientFailure = false;
    let refreshes = 0;
    const timers = new Map<object, () => void>();
    const running = Promise.withResolvers<AgentStageHooks>();
    const finish = Promise.withResolvers<AgentStageOutcome>();
    const ended = Promise.withResolvers<void>();
    const calls: string[] = [];
    const service: WorkerService = {
      async hello() {
        return {
          ok: true,
          value: {
            coordinator: "coordinator",
            epoch: 1,
            pools: [],
            tags: [],
            leaseTtlMs: ttlMs,
            heartbeatMs: 10_000,
            serverTime: time,
          },
        };
      },
      async claim(_worker, claim) {
        const assignment = {
          claimId: claim.claimId,
          lease: {
            leaseId,
            fence,
            expiresAt: time + ttlMs,
            ttlMs,
            remainingMs: ttlMs,
            heartbeatMs: 10_000,
          },
          request: { runId: "r_1", stage: { id: "work", attempt: 1 } },
          access: {},
        } as unknown as AttemptAssignment;
        return { ok: true, value: assignment };
      },
      async renew() {
        if (transientFailure) return { ok: false, error: { code: "unavailable", message: "busy" } };
        return authorityEpoch === fence.epoch
          ? { ok: true, value: { leaseId, expiresAt: time + ttlMs, ttlMs } }
          : { ok: false, error: { code: "stale_fence", message: "old epoch" } };
      },
      async pushes() {
        throw new Error("Unexpected push evidence request");
      },
      async previewOpened(_worker, held, preview) {
        expect(held).toEqual(fence);
        expect(preview).toEqual({ port: 3000, url: "http://preview.test:7400" });
        calls.push("open");
        return { ok: true, value: { previewId: `pv:${leaseId}:3000` } };
      },
      async report() {
        calls.push("report");
        ended.resolve();
        return { ok: true, value: { leaseId, duplicate: false } };
      },
      async release() {
        calls.push("release");
        ended.resolve();
        return { ok: true, value: { leaseId } };
      },
    };
    let renewal: (() => number) | undefined;
    const worker = createWorkerRunner({
      service,
      worker: "box",
      hello: {
        protocol: 1,
        version: "test",
        pools: [],
        providers: [],
        harnesses: [],
        capacity: { agents: 1 },
      },
      clocks: { wall: () => time, monotonic: () => time },
      timers: {
        set(fn) {
          const handle = {};
          timers.set(handle, fn);
          return handle;
        },
        clear(handle) {
          timers.delete(handle as object);
        },
      },
      previews: async (options) => {
        renewal = options.renewal;
        return {
          url: "http://preview.test:7400",
          async renewed() {
            refreshes++;
          },
          async close() {
            calls.push("unpublish");
          },
        };
      },
      executor: {
        async run(_request, hooks) {
          hooks.signal.addEventListener(
            "abort",
            () => {
              finish.resolve({ kind: "canceled", usage: { costUsd: 0 } });
            },
            { once: true },
          );
          await hooks.session?.preview?.(3000, new URL("http://127.0.0.1:3000"));
          running.resolve(hooks);
          return finish.promise;
        },
      },
    });
    try {
      expect(await worker.poll()).toBe(true);
      const hooks = await running.promise;
      if (reason === "report") {
        const before = renewal?.();
        expect(await hooks.heartbeat()).toBe(true);
        expect(renewal?.()).not.toBe(before);
        const afterSuccess = renewal?.();
        transientFailure = true;
        expect(await hooks.heartbeat()).toBe(true);
        expect(renewal?.()).not.toBe(afterSuccess);
        expect(refreshes).toBe(1);
        finish.resolve(finishOutcome);
      }
      if (reason === "release") await worker.stop();
      if (reason === "cancel") worker.abort(leaseId);
      if (reason === "expire") {
        time += ttlMs;
        for (const fire of [...timers.values()]) fire();
      }
      if (reason === "restart") {
        authorityEpoch++;
        expect(await hooks.heartbeat()).toBe(false);
      }
      await ended.promise;
      expect(calls).toEqual(["open", "unpublish", reason === "release" ? "release" : "report"]);
    } finally {
      await worker.stop();
    }
  });
}
