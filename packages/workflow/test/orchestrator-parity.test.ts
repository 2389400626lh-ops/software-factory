import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite } from "@agentrail/store";
import { describe, expect, it } from "vitest";
import { memoryStore } from "../src/memory-store.ts";
import {
  createLocalOrchestrator,
  createOrchestratorRouter,
  normalizeOrchestratorHistory,
  orchestratorActivityId,
  orchestratorExecutionId,
} from "../src/orchestrator.ts";
import { runOrchestratorParityScenario } from "../src/orchestrator-parity.ts";

describe("P5-P2 neutral Orchestrator port & local interpreter parity", () => {
  it("runs the full parity scenario with deterministic history, single timer owner, epoch fencing and crash-after-effect receipt recovery", async () => {
    const store = memoryStore();
    let epoch = 1;
    const externalReceipts = new Map<string, unknown>();
    const orchestrator = createLocalOrchestrator({
      store,
      currentEpoch: () => epoch,
      now: () => 1_760_000_000_000,
      readExternalReceipt: async (executionId, activityId, idempotencyKey) => {
        const key = JSON.stringify([executionId, activityId, idempotencyKey]);
        return externalReceipts.has(key)
          ? { found: true, result: externalReceipts.get(key) }
          : { found: false };
      },
    });

    const out = await runOrchestratorParityScenario({
      orchestrator,
      setEpoch: (next) => {
        epoch = next;
      },
      seedExternalReceipt: (executionId, activityId, idempotencyKey, result) => {
        externalReceipts.set(JSON.stringify([executionId, activityId, idempotencyKey]), result);
      },
    });

    expect(out.observations).toEqual({
      duplicateStartAccepted: true,
      versionDriftRejected: true,
      duplicateTimerRedeliveryIgnored: true,
      duplicateSignalIgnored: true,
      staleEpochSignalRejected: true,
      staleEpochActivityRejected: true,
      retriedEffectCalls: 2,
      crashRecoveredEffectCalls: 0,
      crashRecoveredReplayed: true,
    });
    expect(out.snapshot.status).toBe("succeeded");
    expect(out.snapshot.pin).toEqual({
      executionId: "sf:tenant-acme:team-core:run-parity-1",
      tenantId: "tenant-acme",
      teamId: "team-core",
      cellId: "cell-us-east-1",
      runId: "run-parity-1",
      backend: "local",
      workflowVersion: "dev.issue-to-pr@1",
    });
    expect(out.normalized.history.map((h) => h.type)).toEqual([
      "started",
      "timer_registered",
      "timer_fired",
      "signal",
      "activity_committed",
      "activity_committed",
      "completed",
    ]);
  });

  it("persists pins, timers, signals and durable receipts across SQLite reopen", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sf-p5-p2-"));
    const dbPath = join(dir, "orch.sqlite");
    const { open } = process.versions.bun
      ? await import("@agentrail/store/sqlite-bun")
      : await import("@agentrail/store/sqlite-node");
    const executionId = orchestratorExecutionId("tenant-1", "team-1", "run-restart");
    const actId = orchestratorActivityId("tenant-1", "team-1", "run-restart", "merge-pr");
    let effectExecutions = 0;

    try {
      const store1 = await openSqlite(open, dbPath);
      try {
        const orch1 = createLocalOrchestrator({ store: store1, now: () => 1_760_000_000_000 });
        const started = await orch1.start({
          tenantId: "tenant-1",
          teamId: "team-1",
          cellId: "cell-eu-1",
          runId: "run-restart",
          workflowVersion: "dev.issue-to-pr@1",
          coordinatorEpoch: 1,
          commandId: "start-1",
        });
        expect(started.ok).toBe(true);
        const slept = await orch1.sleep({
          executionId,
          timerId: "lease-1",
          kind: "lease",
          dueAtMs: 1_760_000_030_000,
          coordinatorEpoch: 1,
        });
        expect(slept.ok).toBe(true);
        const act = await orch1.retry({
          executionId,
          activityId: actId,
          idempotencyKey: "merge-idem-1",
          coordinatorEpoch: 1,
          execute: async () => {
            effectExecutions += 1;
            return { sha: "abc123" };
          },
        });
        expect(act.ok).toBe(true);
        expect(effectExecutions).toBe(1);
      } finally {
        await store1.close();
      }

      const store2 = await openSqlite(open, dbPath);
      try {
        const orch2 = createLocalOrchestrator({ store: store2, now: () => 1_760_000_040_000 });
        expect(await orch2.pin(executionId)).toMatchObject({
          backend: "local",
          workflowVersion: "dev.issue-to-pr@1",
          cellId: "cell-eu-1",
        });

        // Replaying the committed activity after restart returns the stored receipt with 0 re-executions.
        const replay = await orch2.retry({
          executionId,
          activityId: actId,
          idempotencyKey: "merge-idem-1",
          coordinatorEpoch: 2,
          execute: async () => {
            effectExecutions += 1;
            return { sha: "duplicate" };
          },
        });
        expect(replay.ok).toBe(true);
        if (replay.ok) {
          expect(replay.value.replayed).toBe(true);
          expect(replay.value.result).toEqual({ sha: "abc123" });
        }
        expect(effectExecutions).toBe(1);

        // Coordinator-owned timer fires cleanly after restart.
        const fired = await orch2.fireTimer({
          executionId,
          timerId: "lease-1",
          coordinatorEpoch: 2,
        });
        expect(fired.ok).toBe(true);
        const done = await orch2.complete({
          executionId,
          commandId: "done-1",
          outcome: "succeeded",
          coordinatorEpoch: 2,
        });
        expect(done.ok).toBe(true);
        if (done.ok) {
          expect(normalizeOrchestratorHistory(done.value).status).toBe("succeeded");
        }
      } finally {
        await store2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("pins backend per run in the router and preserves local replay when Temporal is absent", async () => {
    const store = memoryStore();
    const local = createLocalOrchestrator({ store });
    const router = createOrchestratorRouter({ store, local });

    // Local run works with Temporal completely absent.
    const started = await router.start({
      tenantId: "t1",
      teamId: "core",
      cellId: "local",
      runId: "r-local",
      workflowVersion: "dev.issue-to-pr@1",
      coordinatorEpoch: 1,
      commandId: "start-local",
    });
    expect(started.ok).toBe(true);

    // Explicitly requesting temporal when absent fails closed with backend_unavailable.
    const noTemporal = await router.start({
      tenantId: "t1",
      teamId: "core",
      cellId: "cell-1",
      runId: "r-temp",
      workflowVersion: "dev.issue-to-pr@1",
      coordinatorEpoch: 1,
      commandId: "start-temp",
      backend: "temporal",
    });
    expect(noTemporal.ok).toBe(false);
    if (!noTemporal.ok) expect(noTemporal.error.code).toBe("backend_unavailable");

    // Re-starting an already-pinned local run on temporal is rejected with backend_pin_mismatch.
    const mismatch = await router.start({
      tenantId: "t1",
      teamId: "core",
      cellId: "local",
      runId: "r-local",
      workflowVersion: "dev.issue-to-pr@1",
      coordinatorEpoch: 1,
      commandId: "start-local-2",
      backend: "temporal",
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.error.code).toBe("backend_pin_mismatch");
  });
});
