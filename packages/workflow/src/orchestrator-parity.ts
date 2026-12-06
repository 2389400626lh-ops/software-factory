/**
 * Reusable Phase 5 Wave 3 (P5-P2 / P5-11) Orchestrator parity scenario fixture.
 *
 * Drives the exact same workflow lifecycle (start with pinned version, coordinator-owned sleep
 * timer + redelivery race, duplicate approval signal, stale coordinator epoch rejection,
 * crash-after-effect receipt replay, and completion) against any `Orchestrator` implementation.
 */
import type { Orchestrator, OrchestratorRunSnapshot } from "./contract.ts";
import {
  normalizeOrchestratorHistory,
  orchestratorActivityId,
  orchestratorExecutionId,
} from "./orchestrator.ts";

export interface ParityHarnessContext {
  readonly orchestrator: Orchestrator;
  /** Advance the authoritative coordinator epoch seen by the backend under test. */
  setEpoch(epoch: number): void;
  /** Seed a committed external effect receipt to simulate crash between effect commit and activity reply. */
  seedExternalReceipt(
    executionId: string,
    activityId: string,
    idempotencyKey: string,
    result: unknown,
  ): void;
}

export interface ParityScenarioOutput {
  readonly executionId: string;
  readonly snapshot: OrchestratorRunSnapshot;
  readonly normalized: ReturnType<typeof normalizeOrchestratorHistory>;
  readonly observations: {
    readonly duplicateStartAccepted: boolean;
    readonly versionDriftRejected: boolean;
    readonly duplicateTimerRedeliveryIgnored: boolean;
    readonly duplicateSignalIgnored: boolean;
    readonly staleEpochSignalRejected: boolean;
    readonly staleEpochActivityRejected: boolean;
    readonly retriedEffectCalls: number;
    readonly crashRecoveredEffectCalls: number;
    readonly crashRecoveredReplayed: boolean;
  };
}

/**
 * Execute the canonical Phase 5 orchestration parity scenario on a single `Orchestrator` backend.
 * Call on both the local interpreter and Temporal adapter, then assert deep equality on `normalized`
 * and `observations`.
 */
export async function runOrchestratorParityScenario(
  ctx: ParityHarnessContext,
  ids: {
    readonly tenantId: string;
    readonly teamId: string;
    readonly cellId: string;
    readonly runId: string;
    readonly workflowVersion: string;
  } = {
    tenantId: "tenant-acme",
    teamId: "team-core",
    cellId: "cell-us-east-1",
    runId: "run-parity-1",
    workflowVersion: "dev.issue-to-pr@1",
  },
): Promise<ParityScenarioOutput> {
  const { orchestrator } = ctx;
  ctx.setEpoch(1);

  const executionId = orchestratorExecutionId(ids.tenantId, ids.teamId, ids.runId);
  const started = await orchestrator.start({
    ...ids,
    coordinatorEpoch: 1,
    commandId: "cmd-start-1",
    input: { repo: "acme/app" },
  });
  if (!started.ok) throw new Error(`start failed: ${started.error.code}`);

  // Idempotent duplicate start with identical commandId + version succeeds as duplicate.
  const dupStart = await orchestrator.start({
    ...ids,
    coordinatorEpoch: 1,
    commandId: "cmd-start-1",
  });
  const duplicateStartAccepted = dupStart.ok && dupStart.value.duplicate;

  // Attempting to change the pinned workflow version fails closed.
  const driftStart = await orchestrator.start({
    ...ids,
    workflowVersion: "dev.issue-to-pr@2",
    coordinatorEpoch: 1,
    commandId: "cmd-start-2",
  });
  const versionDriftRejected = !driftStart.ok && driftStart.error.code === "version_pin_mismatch";

  // Register a coordinator-owned approval deadline via sleep() and race its firing twice.
  const sleepRes = await orchestrator.sleep({
    executionId,
    timerId: "approval-deadline-1",
    kind: "approval",
    dueAtMs: 1_760_000_060_000,
    coordinatorEpoch: 1,
  });
  if (!sleepRes.ok) throw new Error(`sleep failed: ${sleepRes.error.code}`);

  const awaitingTimer = orchestrator.awaitSignal(executionId, { kind: "timer" });
  const [fireA, fireB] = await Promise.all([
    orchestrator.fireTimer({
      executionId,
      timerId: "approval-deadline-1",
      coordinatorEpoch: 1,
      firedAtMs: 1_760_000_060_000,
    }),
    orchestrator.fireTimer({
      executionId,
      timerId: "approval-deadline-1",
      coordinatorEpoch: 1,
      firedAtMs: 1_760_000_060_000,
    }),
  ]);
  if (!fireA.ok || !fireB.ok) throw new Error("timer fire failed");
  const duplicateTimerRedeliveryIgnored =
    [fireA.value.duplicate, fireB.value.duplicate].filter(Boolean).length === 1;
  const timerSignal = await awaitingTimer;
  if (!timerSignal.ok || timerSignal.value.commandId !== "timer:approval-deadline-1") {
    throw new Error("expected coordinator-owned timer signal");
  }

  // Deliver an approval signal twice with the same commandId.
  const sig1 = await orchestrator.deliverSignal({
    executionId,
    commandId: "sig-approval-1",
    kind: "approval",
    coordinatorEpoch: 1,
    payload: { approvalId: "apr-1", decision: "approve", artifactHash: "sha256:abc" },
  });
  const sig2 = await orchestrator.deliverSignal({
    executionId,
    commandId: "sig-approval-1",
    kind: "approval",
    coordinatorEpoch: 1,
    payload: { approvalId: "apr-1", decision: "approve", artifactHash: "sha256:abc" },
  });
  if (!sig1.ok || !sig2.ok) throw new Error("signal delivery failed");
  const duplicateSignalIgnored = !sig1.value.duplicate && sig2.value.duplicate;

  // Advance authoritative coordinator epoch to 2 and verify stale epoch 1 is refused.
  ctx.setEpoch(2);
  const staleSig = await orchestrator.deliverSignal({
    executionId,
    commandId: "sig-stale-1",
    kind: "action",
    coordinatorEpoch: 1,
    payload: { action: "stale" },
  });
  const staleEpochSignalRejected = !staleSig.ok && staleSig.error.code === "stale_epoch";

  const staleActId = orchestratorActivityId(ids.tenantId, ids.teamId, ids.runId, "stale-check");
  let staleActRan = false;
  const staleAct = await orchestrator.retry({
    executionId,
    activityId: staleActId,
    idempotencyKey: "stale-key-1",
    coordinatorEpoch: 1,
    execute: async () => {
      staleActRan = true;
      return { ok: true };
    },
  });
  const staleEpochActivityRejected =
    !staleAct.ok && staleAct.error.code === "stale_epoch" && !staleActRan;

  // Transient failure retried under current epoch 2, then replayed idempotently from receipt.
  const mergeActId = orchestratorActivityId(ids.tenantId, ids.teamId, ids.runId, "verify-and-prep");
  let retriedEffectCalls = 0;
  const act1 = await orchestrator.retry({
    executionId,
    activityId: mergeActId,
    idempotencyKey: "prep-key-1",
    coordinatorEpoch: 2,
    maxAttempts: 3,
    execute: async ({ attempt }) => {
      retriedEffectCalls += 1;
      if (attempt === 1) throw new Error("transient_io_timeout");
      return { preparedSha: "sha256:prepared-1" };
    },
  });
  if (!act1.ok) throw new Error(`retry failed: ${act1.error.code}`);

  // Replay the exact same activity key -> must return stored receipt without invoking execute.
  const act1Replay = await orchestrator.retry({
    executionId,
    activityId: mergeActId,
    idempotencyKey: "prep-key-1",
    coordinatorEpoch: 2,
    execute: async () => {
      retriedEffectCalls += 1;
      return { preparedSha: "should-not-run" };
    },
  });
  if (!act1Replay.ok || !act1Replay.value.replayed) {
    throw new Error("expected durable receipt replay");
  }

  // Crash-after-effect scenario: external receipt already exists before activity replay runs.
  const crashActId = orchestratorActivityId(ids.tenantId, ids.teamId, ids.runId, "apply-merge");
  ctx.seedExternalReceipt(executionId, crashActId, "merge-key-1", {
    mergedSha: "deadbeef01234567",
  });
  let crashRecoveredEffectCalls = 0;
  const crashReplay = await orchestrator.retry({
    executionId,
    activityId: crashActId,
    idempotencyKey: "merge-key-1",
    coordinatorEpoch: 2,
    execute: async () => {
      crashRecoveredEffectCalls += 1;
      return { mergedSha: "duplicate-merge" };
    },
  });
  if (!crashReplay.ok) throw new Error(`crash recovery failed: ${crashReplay.error.code}`);

  // Finalize the run with an authoritative decision.
  const completed = await orchestrator.complete({
    executionId,
    commandId: "cmd-complete-1",
    outcome: "succeeded",
    coordinatorEpoch: 2,
    detail: { mergedSha: "deadbeef01234567" },
  });
  if (!completed.ok) throw new Error(`complete failed: ${completed.error.code}`);

  return {
    executionId,
    snapshot: completed.value,
    normalized: normalizeOrchestratorHistory(completed.value),
    observations: {
      duplicateStartAccepted,
      versionDriftRejected,
      duplicateTimerRedeliveryIgnored,
      duplicateSignalIgnored,
      staleEpochSignalRejected,
      staleEpochActivityRejected,
      retriedEffectCalls,
      crashRecoveredEffectCalls,
      crashRecoveredReplayed: crashReplay.value.replayed,
    },
  };
}
