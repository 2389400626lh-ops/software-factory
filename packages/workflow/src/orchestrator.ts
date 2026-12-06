/**
 * Phase 5 Wave 3 (P5-P2, ADR-0027): Neutral Orchestrator port helpers, local interpreter adapter,
 * and per-run pinned backend router.
 *
 * The local adapter persists execution pins, signals, coordinator-owned timers, durable activity
 * receipts, and normalized history inside `@agentrail/store` checkpoints so runs survive restart
 * and produce deterministic histories comparable against `@agentrail/orchestrator-temporal`.
 */
import type { EventStore, StoreTransaction } from "@agentrail/store";
import type {
  CoordinatorTimerFire,
  Orchestrator,
  OrchestratorActivityReceipt,
  OrchestratorActivityRequest,
  OrchestratorBackend,
  OrchestratorCompleteRequest,
  OrchestratorError,
  OrchestratorHandle,
  OrchestratorHistoryEntry,
  OrchestratorRunPin,
  OrchestratorRunSnapshot,
  OrchestratorSignal,
  OrchestratorSignalFilter,
  OrchestratorSignalInput,
  OrchestratorSignalReceipt,
  OrchestratorSleepReceipt,
  OrchestratorSleepRequest,
  OrchestratorStartRequest,
  OrchestratorTimerRecord,
  Result,
} from "./contract.ts";

const STATE_PREFIX = "orchestrator/v1/run/";
const RECEIPT_PREFIX = "orchestrator/v1/receipt/";
const PIN_PREFIX = "orchestrator/v1/pin/";

const SCOPE_TOKEN = /^[a-zA-Z0-9._-]+$/;

function assertScopeToken(label: string, value: string): void {
  if (!value || !SCOPE_TOKEN.test(value)) {
    throw new TypeError(`Invalid orchestrator ${label}: ${JSON.stringify(value)}`);
  }
}

/** Stable workflow execution ID scoped to tenant, team, and run (ADR-0027). */
export function orchestratorExecutionId(tenantId: string, teamId: string, runId: string): string {
  assertScopeToken("tenantId", tenantId);
  assertScopeToken("teamId", teamId);
  assertScopeToken("runId", runId);
  return `sf:${tenantId}:${teamId}:${runId}`;
}

/** Stable activity ID scoped to tenant, team, run, and activity name (ADR-0027). */
export function orchestratorActivityId(
  tenantId: string,
  teamId: string,
  runId: string,
  activityName: string,
): string {
  assertScopeToken("activityName", activityName);
  return `${orchestratorExecutionId(tenantId, teamId, runId)}:${activityName}`;
}

function err(code: OrchestratorError["code"], message: string): Result<never, OrchestratorError> {
  return { ok: false, error: { code, message } };
}

function ok<T>(value: T): Result<T, OrchestratorError> {
  return { ok: true, value };
}

interface StoredTimer {
  executionId: string;
  timerId: string;
  kind: OrchestratorTimerRecord["kind"];
  dueAtMs: number;
  coordinatorEpoch: number;
  status: "pending" | "fired" | "canceled";
  firedAt?: string;
  signalCommandId?: string;
}

interface StoredRun {
  pin: OrchestratorRunPin;
  startCommandId: string;
  startedAt: string;
  status: "running" | "succeeded" | "failed" | "canceled";
  lastEpoch: number;
  signals: OrchestratorSignal[];
  timers: StoredTimer[];
  receipts: {
    activityId: string;
    idempotencyKey: string;
    coordinatorEpoch: number;
    attempts: number;
    result: unknown;
    committedAt: string;
  }[];
  history: OrchestratorHistoryEntry[];
  finalDecision?: {
    outcome: "succeeded" | "failed" | "canceled";
    commandId: string;
    detail?: Record<string, unknown>;
  };
}

function stateKey(executionId: string): string {
  return `${STATE_PREFIX}${executionId}`;
}

function receiptKey(executionId: string, activityId: string, idempotencyKey: string): string {
  return `${RECEIPT_PREFIX}${JSON.stringify([executionId, activityId, idempotencyKey])}`;
}

function pinKey(executionId: string): string {
  return `${PIN_PREFIX}${executionId}`;
}

async function loadRun(tx: StoreTransaction, executionId: string): Promise<StoredRun | undefined> {
  const raw = await tx.get("checkpoint", stateKey(executionId));
  return raw ? (JSON.parse(raw) as StoredRun) : undefined;
}

async function saveRun(tx: StoreTransaction, run: StoredRun): Promise<void> {
  await tx.put("checkpoint", stateKey(run.pin.executionId), JSON.stringify(run));
}

function matchesSignal(signal: OrchestratorSignal, filter?: OrchestratorSignalFilter): boolean {
  if (!filter) return true;
  if (filter.kind !== undefined && signal.kind !== filter.kind) return false;
  if (filter.afterSeq !== undefined && signal.seq <= filter.afterSeq) return false;
  if (filter.commandId !== undefined && signal.commandId !== filter.commandId) return false;
  return true;
}

function toSnapshot(run: StoredRun): OrchestratorRunSnapshot {
  return {
    pin: structuredClone(run.pin),
    status: run.status,
    lastEpoch: run.lastEpoch,
    signals: structuredClone(run.signals),
    timers: structuredClone(run.timers),
    receipts: run.receipts.map((r) => ({
      activityId: r.activityId,
      idempotencyKey: r.idempotencyKey,
      coordinatorEpoch: r.coordinatorEpoch,
      result: structuredClone(r.result),
    })),
    history: structuredClone(run.history),
    ...(run.finalDecision && { finalDecision: structuredClone(run.finalDecision) }),
  };
}

/**
 * Normalize an orchestrator run snapshot for backend-to-backend parity assertions.
 * Strips backend-specific wall timestamps while preserving every decision, pin, timer, signal,
 * receipt, and history ordering invariant.
 */
export function normalizeOrchestratorHistory(snapshot: OrchestratorRunSnapshot) {
  return {
    executionId: snapshot.pin.executionId,
    tenantId: snapshot.pin.tenantId,
    teamId: snapshot.pin.teamId,
    cellId: snapshot.pin.cellId,
    runId: snapshot.pin.runId,
    workflowVersion: snapshot.pin.workflowVersion,
    status: snapshot.status,
    lastEpoch: snapshot.lastEpoch,
    finalDecision: snapshot.finalDecision ?? null,
    timers: snapshot.timers.map((t) => ({
      timerId: t.timerId,
      kind: t.kind,
      dueAtMs: t.dueAtMs,
      status: t.status,
      signalCommandId: t.signalCommandId ?? null,
    })),
    receipts: snapshot.receipts.map((r) => ({
      activityId: r.activityId,
      idempotencyKey: r.idempotencyKey,
      coordinatorEpoch: r.coordinatorEpoch,
      result: r.result,
    })),
    history: snapshot.history,
  };
}

export interface LocalOrchestratorOptions {
  /** Durable store shared with the coordinator so receipts and pins survive restart. */
  store: EventStore;
  /** Optional override for the authoritative current coordinator epoch (fails stale calls closed). */
  currentEpoch?: () => number | Promise<number>;
  /** Optional clock for deterministic timestamps in tests. */
  now?: () => number;
  /** Optional backend label (defaults to `"local"`). */
  backend?: OrchestratorBackend;
  /** Optional external durable receipt reader (for crash-after-effect replay before receipt commit). */
  readExternalReceipt?: (
    executionId: string,
    activityId: string,
    idempotencyKey: string,
  ) => Promise<{ found: true; result: unknown } | { found: false }>;
}

/** Local interpreter implementation of the neutral Orchestrator port. */
export function createLocalOrchestrator(options: LocalOrchestratorOptions): Orchestrator {
  const backend: OrchestratorBackend = options.backend ?? "local";
  const nowMs = options.now ?? (() => Date.now());
  const nowIso = () => new Date(nowMs()).toISOString();
  const waiters = new Map<
    string,
    Set<{
      filter: OrchestratorSignalFilter | undefined;
      resolve: (signal: OrchestratorSignal) => void;
    }>
  >();

  async function checkAuthoritativeEpoch(
    epoch: number,
    runEpoch: number,
  ): Promise<Result<number, OrchestratorError>> {
    if (!Number.isInteger(epoch) || epoch < 1) {
      return err("stale_epoch", `Coordinator epoch must be a positive integer (got ${epoch})`);
    }
    const authoritative = options.currentEpoch ? await options.currentEpoch() : runEpoch;
    const floor = Math.max(runEpoch, authoritative);
    if (epoch < floor || (options.currentEpoch && epoch > authoritative)) {
      return err(
        "stale_epoch",
        `Coordinator epoch ${epoch} does not match authoritative epoch ${authoritative}`,
      );
    }
    return ok(epoch);
  }

  function notifyWaiters(executionId: string, signal: OrchestratorSignal): void {
    const set = waiters.get(executionId);
    if (!set) return;
    for (const waiter of [...set]) {
      if (matchesSignal(signal, waiter.filter)) {
        set.delete(waiter);
        waiter.resolve(structuredClone(signal));
      }
    }
    if (set.size === 0) waiters.delete(executionId);
  }

  async function recordSignal(
    tx: StoreTransaction,
    run: StoredRun,
    input: OrchestratorSignalInput,
    extraHistory?: () => void,
  ): Promise<Result<OrchestratorSignalReceipt, OrchestratorError>> {
    const existing = run.signals.find((s) => s.commandId === input.commandId);
    if (existing) {
      return ok({ signal: structuredClone(existing), duplicate: true });
    }
    const epochCheck = await checkAuthoritativeEpoch(input.coordinatorEpoch, run.lastEpoch);
    if (!epochCheck.ok) return epochCheck;
    if (run.status !== "running") {
      return err("already_terminal", `Execution ${run.pin.executionId} is already ${run.status}`);
    }
    const seq = run.signals.length + 1;
    const signal: OrchestratorSignal = {
      executionId: run.pin.executionId,
      commandId: input.commandId,
      kind: input.kind,
      seq,
      coordinatorEpoch: input.coordinatorEpoch,
      receivedAt: nowIso(),
      payload: structuredClone(input.payload ?? {}),
    };
    run.lastEpoch = Math.max(run.lastEpoch, input.coordinatorEpoch);
    run.signals.push(signal);
    if (extraHistory) {
      extraHistory();
    } else {
      run.history.push({
        seq: run.history.length + 1,
        type: "signal",
        commandId: signal.commandId,
        kind: signal.kind,
        coordinatorEpoch: signal.coordinatorEpoch,
        payload: structuredClone(signal.payload),
      });
    }
    await saveRun(tx, run);
    return ok({ signal: structuredClone(signal), duplicate: false });
  }

  return {
    backend,

    async start(request: OrchestratorStartRequest) {
      const executionId = orchestratorExecutionId(request.tenantId, request.teamId, request.runId);
      const authoritative = options.currentEpoch ? await options.currentEpoch() : 1;
      if (
        !Number.isInteger(request.coordinatorEpoch) ||
        request.coordinatorEpoch < authoritative ||
        (options.currentEpoch && request.coordinatorEpoch > authoritative)
      ) {
        return err(
          "stale_epoch",
          `Coordinator epoch ${request.coordinatorEpoch} does not match authoritative epoch ${authoritative}`,
        );
      }
      return options.store.transaction(async (tx) => {
        const existing = await loadRun(tx, executionId);
        if (existing) {
          if (existing.pin.backend !== backend) {
            return err(
              "backend_pin_mismatch",
              `Execution ${executionId} is pinned to backend ${existing.pin.backend}, not ${backend}`,
            );
          }
          if (existing.pin.workflowVersion !== request.workflowVersion) {
            return err(
              "version_pin_mismatch",
              `Execution ${executionId} is pinned to workflow version ${existing.pin.workflowVersion}, not ${request.workflowVersion}`,
            );
          }
          if (existing.pin.cellId !== request.cellId) {
            return err(
              "placement_mismatch",
              `Execution ${executionId} is pinned to cell ${existing.pin.cellId}, not ${request.cellId}`,
            );
          }
          if (existing.startCommandId === request.commandId) {
            return ok({
              pin: structuredClone(existing.pin),
              commandId: existing.startCommandId,
              startedAt: existing.startedAt,
              duplicate: true,
            });
          }
          return err("already_started", `Execution ${executionId} was already started`);
        }

        const pin: OrchestratorRunPin = {
          executionId,
          tenantId: request.tenantId,
          teamId: request.teamId,
          cellId: request.cellId,
          runId: request.runId,
          backend,
          workflowVersion: request.workflowVersion,
        };
        const startedAt = nowIso();
        const stored: StoredRun = {
          pin,
          startCommandId: request.commandId,
          startedAt,
          status: "running",
          lastEpoch: request.coordinatorEpoch,
          signals: [],
          timers: [],
          receipts: [],
          history: [
            {
              seq: 1,
              type: "started",
              commandId: request.commandId,
              workflowVersion: request.workflowVersion,
              coordinatorEpoch: request.coordinatorEpoch,
            },
          ],
        };
        await saveRun(tx, stored);
        return ok({
          pin: structuredClone(pin),
          commandId: request.commandId,
          startedAt,
          duplicate: false,
        });
      });
    },

    async deliverSignal(input: OrchestratorSignalInput) {
      if (input.kind === "timer" || input.commandId.startsWith("timer:")) {
        return err("timer_not_found", "Timer signals belong to the coordinator timer owner");
      }
      const result = await options.store.transaction(async (tx) => {
        const run = await loadRun(tx, input.executionId);
        if (!run) return err("not_found", `Unknown execution ${input.executionId}`);
        return recordSignal(tx, run, input);
      });
      if (result.ok && !result.value.duplicate) {
        notifyWaiters(input.executionId, result.value.signal);
      }
      return result;
    },

    async awaitSignal(executionId: string, filter?: OrchestratorSignalFilter) {
      const existing = await options.store.transaction(async (tx) => {
        const run = await loadRun(tx, executionId);
        if (!run) return { kind: "missing" as const };
        const found = run.signals.find((s) => matchesSignal(s, filter));
        if (found) return { kind: "found" as const, signal: structuredClone(found) };
        if (run.status !== "running") return { kind: "terminal" as const, status: run.status };
        return { kind: "wait" as const };
      });
      if (existing.kind === "missing") return err("not_found", `Unknown execution ${executionId}`);
      if (existing.kind === "found") return ok(existing.signal);
      if (existing.kind === "terminal") {
        return err("already_terminal", `Execution ${executionId} is already ${existing.status}`);
      }
      return new Promise<Result<OrchestratorSignal, OrchestratorError>>((resolve) => {
        const set = waiters.get(executionId) ?? new Set();
        const entry = {
          filter,
          resolve: (signal: OrchestratorSignal) => resolve(ok(signal)),
        };
        set.add(entry);
        waiters.set(executionId, set);
      });
    },

    async sleep(request: OrchestratorSleepRequest) {
      return options.store.transaction(async (tx) => {
        const run = await loadRun(tx, request.executionId);
        if (!run) return err("not_found", `Unknown execution ${request.executionId}`);
        const existing = run.timers.find((t) => t.timerId === request.timerId);
        if (existing) {
          return ok({ timer: structuredClone(existing), duplicate: true });
        }
        const epochCheck = await checkAuthoritativeEpoch(request.coordinatorEpoch, run.lastEpoch);
        if (!epochCheck.ok) return epochCheck;
        if (run.status !== "running") {
          return err(
            "already_terminal",
            `Execution ${request.executionId} is already ${run.status}`,
          );
        }
        const timer: OrchestratorTimerRecord = {
          executionId: request.executionId,
          timerId: request.timerId,
          kind: request.kind,
          dueAtMs: request.dueAtMs,
          coordinatorEpoch: request.coordinatorEpoch,
          status: "pending",
        };
        run.lastEpoch = Math.max(run.lastEpoch, request.coordinatorEpoch);
        run.timers.push(timer);
        run.history.push({
          seq: run.history.length + 1,
          type: "timer_registered",
          timerId: timer.timerId,
          kind: timer.kind,
          dueAtMs: timer.dueAtMs,
          coordinatorEpoch: timer.coordinatorEpoch,
        });
        await saveRun(tx, run);
        return ok({ timer: structuredClone(timer), duplicate: false });
      });
    },

    async fireTimer(timer: CoordinatorTimerFire) {
      const commandId = `timer:${timer.timerId}`;
      const result = await options.store.transaction(async (tx) => {
        const run = await loadRun(tx, timer.executionId);
        if (!run) return err("not_found", `Unknown execution ${timer.executionId}`);
        const record = run.timers.find((t) => t.timerId === timer.timerId);
        if (!record) return err("timer_not_found", `Unknown timer ${timer.timerId}`);
        if (record.status === "fired" && record.signalCommandId) {
          const existing = run.signals.find((s) => s.commandId === record.signalCommandId);
          if (existing) return ok({ signal: structuredClone(existing), duplicate: true });
        }
        const epochCheck = await checkAuthoritativeEpoch(timer.coordinatorEpoch, run.lastEpoch);
        if (!epochCheck.ok) return epochCheck;
        if (run.status !== "running") {
          return err("already_terminal", `Execution ${timer.executionId} is already ${run.status}`);
        }
        const firedAt = new Date(timer.firedAtMs ?? nowMs()).toISOString();
        return recordSignal(
          tx,
          run,
          {
            executionId: timer.executionId,
            commandId,
            kind: "timer",
            coordinatorEpoch: timer.coordinatorEpoch,
            payload: { timerId: record.timerId, kind: record.kind, dueAtMs: record.dueAtMs },
          },
          () => {
            record.status = "fired";
            record.firedAt = firedAt;
            record.signalCommandId = commandId;
            run.history.push({
              seq: run.history.length + 1,
              type: "timer_fired",
              timerId: record.timerId,
              kind: record.kind,
              commandId,
              coordinatorEpoch: timer.coordinatorEpoch,
            });
          },
        );
      });
      if (result.ok && !result.value.duplicate) {
        notifyWaiters(timer.executionId, result.value.signal);
      }
      return result;
    },

    async retry<T>(
      request: OrchestratorActivityRequest<T>,
    ): Promise<Result<OrchestratorActivityReceipt<T>, OrchestratorError>> {
      const preflight = await options.store.transaction(async (tx) => {
        const run = await loadRun(tx, request.executionId);
        if (!run) return err("not_found", `Unknown execution ${request.executionId}`);
        const cachedRaw = await tx.get(
          "checkpoint",
          receiptKey(request.executionId, request.activityId, request.idempotencyKey),
        );
        if (cachedRaw) {
          const cached = JSON.parse(cachedRaw) as OrchestratorActivityReceipt<T>;
          return ok({ kind: "replayed" as const, receipt: { ...cached, replayed: true } });
        }
        const epochCheck = await checkAuthoritativeEpoch(request.coordinatorEpoch, run.lastEpoch);
        if (!epochCheck.ok) return epochCheck;
        if (run.status !== "running") {
          return err(
            "already_terminal",
            `Execution ${request.executionId} is already ${run.status}`,
          );
        }
        return ok({ kind: "execute" as const, runEpoch: run.lastEpoch });
      });

      if (!preflight.ok) return preflight;
      if (preflight.value.kind === "replayed") return ok(preflight.value.receipt);

      // Crash-after-effect recovery: check external durable receipt store before re-executing.
      if (options.readExternalReceipt) {
        const recovered = await options.readExternalReceipt(
          request.executionId,
          request.activityId,
          request.idempotencyKey,
        );
        if (recovered.found) {
          return options.store.transaction(async (tx) => {
            const run = await loadRun(tx, request.executionId);
            if (!run) return err("not_found", `Unknown execution ${request.executionId}`);
            const receipt: OrchestratorActivityReceipt<T> = {
              executionId: request.executionId,
              activityId: request.activityId,
              idempotencyKey: request.idempotencyKey,
              coordinatorEpoch: request.coordinatorEpoch,
              attempts: 0,
              replayed: true,
              result: structuredClone(recovered.result) as T,
              committedAt: nowIso(),
            };
            await tx.put(
              "checkpoint",
              receiptKey(request.executionId, request.activityId, request.idempotencyKey),
              JSON.stringify(receipt),
            );
            if (
              !run.receipts.some(
                (r) =>
                  r.activityId === request.activityId &&
                  r.idempotencyKey === request.idempotencyKey,
              )
            ) {
              run.receipts.push({
                activityId: receipt.activityId,
                idempotencyKey: receipt.idempotencyKey,
                coordinatorEpoch: receipt.coordinatorEpoch,
                attempts: receipt.attempts,
                result: structuredClone(receipt.result),
                committedAt: receipt.committedAt,
              });
              run.history.push({
                seq: run.history.length + 1,
                type: "activity_committed",
                activityId: receipt.activityId,
                idempotencyKey: receipt.idempotencyKey,
                coordinatorEpoch: receipt.coordinatorEpoch,
                result: structuredClone(receipt.result),
              });
              await saveRun(tx, run);
            }
            return ok(receipt);
          });
        }
      }

      const maxAttempts = Math.max(1, request.maxAttempts ?? 1);
      let lastError: unknown;
      let attempts = 0;
      let resultValue: T | undefined;
      let succeeded = false;

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        // Re-check authoritative epoch before every attempt.
        const current = await checkAuthoritativeEpoch(
          request.coordinatorEpoch,
          preflight.value.runEpoch,
        );
        if (!current.ok) return current;
        attempts = attempt;
        try {
          resultValue = await request.execute({
            executionId: request.executionId,
            activityId: request.activityId,
            idempotencyKey: request.idempotencyKey,
            attempt,
            coordinatorEpoch: request.coordinatorEpoch,
          });
          succeeded = true;
          break;
        } catch (error) {
          lastError = error;
        }
      }

      if (!succeeded) {
        return err(
          "activity_failed",
          lastError instanceof Error ? lastError.message : String(lastError),
        );
      }

      return options.store.transaction(async (tx) => {
        const run = await loadRun(tx, request.executionId);
        if (!run) return err("not_found", `Unknown execution ${request.executionId}`);
        const existingRaw = await tx.get(
          "checkpoint",
          receiptKey(request.executionId, request.activityId, request.idempotencyKey),
        );
        if (existingRaw) {
          const existing = JSON.parse(existingRaw) as OrchestratorActivityReceipt<T>;
          return ok({ ...existing, replayed: true });
        }
        const epochCheck = await checkAuthoritativeEpoch(request.coordinatorEpoch, run.lastEpoch);
        if (!epochCheck.ok) return epochCheck;
        if (run.status !== "running") {
          return err(
            "already_terminal",
            `Execution ${request.executionId} is already ${run.status}`,
          );
        }
        const receipt: OrchestratorActivityReceipt<T> = {
          executionId: request.executionId,
          activityId: request.activityId,
          idempotencyKey: request.idempotencyKey,
          coordinatorEpoch: request.coordinatorEpoch,
          attempts,
          replayed: false,
          result: structuredClone(resultValue) as T,
          committedAt: nowIso(),
        };
        await tx.put(
          "checkpoint",
          receiptKey(request.executionId, request.activityId, request.idempotencyKey),
          JSON.stringify(receipt),
        );
        run.lastEpoch = Math.max(run.lastEpoch, request.coordinatorEpoch);
        run.receipts.push({
          activityId: receipt.activityId,
          idempotencyKey: receipt.idempotencyKey,
          coordinatorEpoch: receipt.coordinatorEpoch,
          attempts: receipt.attempts,
          result: structuredClone(receipt.result),
          committedAt: receipt.committedAt,
        });
        run.history.push({
          seq: run.history.length + 1,
          type: "activity_committed",
          activityId: receipt.activityId,
          idempotencyKey: receipt.idempotencyKey,
          coordinatorEpoch: receipt.coordinatorEpoch,
          result: structuredClone(receipt.result),
        });
        await saveRun(tx, run);
        return ok(receipt);
      });
    },

    async complete(request: OrchestratorCompleteRequest) {
      return options.store.transaction(async (tx) => {
        const run = await loadRun(tx, request.executionId);
        if (!run) return err("not_found", `Unknown execution ${request.executionId}`);
        if (run.finalDecision && run.finalDecision.commandId === request.commandId) {
          return ok(toSnapshot(run));
        }
        if (run.status !== "running") {
          return err(
            "already_terminal",
            `Execution ${request.executionId} is already ${run.status}`,
          );
        }
        const epochCheck = await checkAuthoritativeEpoch(request.coordinatorEpoch, run.lastEpoch);
        if (!epochCheck.ok) return epochCheck;
        run.lastEpoch = Math.max(run.lastEpoch, request.coordinatorEpoch);
        run.status = request.outcome;
        run.finalDecision = {
          outcome: request.outcome,
          commandId: request.commandId,
          ...(request.detail && { detail: structuredClone(request.detail) }),
        };
        for (const timer of run.timers) {
          if (timer.status === "pending") timer.status = "canceled";
        }
        run.history.push({
          seq: run.history.length + 1,
          type: "completed",
          commandId: request.commandId,
          outcome: request.outcome,
          coordinatorEpoch: request.coordinatorEpoch,
          ...(request.detail && { detail: structuredClone(request.detail) }),
        });
        await saveRun(tx, run);
        return ok(toSnapshot(run));
      });
    },

    async pin(executionId: string) {
      return options.store.transaction(async (tx) => {
        const run = await loadRun(tx, executionId);
        return run ? structuredClone(run.pin) : undefined;
      });
    },

    async inspect(executionId: string) {
      return options.store.transaction(async (tx) => {
        const run = await loadRun(tx, executionId);
        return run ? toSnapshot(run) : undefined;
      });
    },

    async history(executionId: string) {
      return options.store.transaction(async (tx) => {
        const run = await loadRun(tx, executionId);
        return run ? structuredClone(run.history) : [];
      });
    },
  };
}

export interface OrchestratorRouterOptions {
  /** Durable store for per-run backend and version pin records. */
  store: EventStore;
  /** Local interpreter backend (always available, default). */
  local: Orchestrator;
  /** Optional Temporal backend (only consulted when a run selects `"temporal"` or is pinned to it). */
  temporal?: Orchestrator;
  /** Default backend when a run does not explicitly choose one (defaults to `"local"`). */
  defaultBackend?: OrchestratorBackend;
}

/**
 * Per-run orchestrator backend router (ADR-0027): pins `(backend, workflowVersion, cellId)` on
 * start and routes every subsequent operation for that execution to its pinned backend.
 * Disabling Temporal drains already-pinned runs without switching them mid-flight.
 */
export function createOrchestratorRouter(options: OrchestratorRouterOptions) {
  const defaultBackend = options.defaultBackend ?? "local";

  function backendFor(kind: OrchestratorBackend): Orchestrator | undefined {
    return kind === "local" ? options.local : options.temporal;
  }

  async function resolvePin(executionId: string): Promise<OrchestratorRunPin | undefined> {
    const raw = await options.store.transaction((tx) => tx.get("checkpoint", pinKey(executionId)));
    if (raw) return JSON.parse(raw) as OrchestratorRunPin;
    // Fallback for pre-Phase-5 / local-only histories created directly on the local interpreter.
    const localPin = await options.local.pin(executionId);
    if (localPin) return localPin;
    return options.temporal ? options.temporal.pin(executionId) : undefined;
  }

  async function targetFor(executionId: string): Promise<Result<Orchestrator, OrchestratorError>> {
    const pin = await resolvePin(executionId);
    if (!pin) return err("not_found", `Unknown execution ${executionId}`);
    const adapter = backendFor(pin.backend);
    if (!adapter) {
      return err(
        "backend_unavailable",
        `Pinned backend ${pin.backend} is not configured for execution ${executionId}`,
      );
    }
    return ok(adapter);
  }

  return {
    async start(
      request: OrchestratorStartRequest & { readonly backend?: OrchestratorBackend },
    ): Promise<Result<OrchestratorHandle, OrchestratorError>> {
      const executionId = orchestratorExecutionId(request.tenantId, request.teamId, request.runId);
      const requestedBackend = request.backend ?? defaultBackend;
      const existing = await resolvePin(executionId);
      if (existing) {
        if (existing.backend !== requestedBackend) {
          return err(
            "backend_pin_mismatch",
            `Execution ${executionId} is pinned to backend ${existing.backend}, not ${requestedBackend}`,
          );
        }
        if (existing.workflowVersion !== request.workflowVersion) {
          return err(
            "version_pin_mismatch",
            `Execution ${executionId} is pinned to workflow version ${existing.workflowVersion}, not ${request.workflowVersion}`,
          );
        }
      }
      const adapter = backendFor(requestedBackend);
      if (!adapter) {
        return err(
          "backend_unavailable",
          `Orchestrator backend ${requestedBackend} is not configured`,
        );
      }
      const started = await adapter.start(request);
      if (!started.ok) return started;
      await options.store.transaction((tx) =>
        tx.put("checkpoint", pinKey(executionId), JSON.stringify(started.value.pin)),
      );
      return started;
    },

    async deliverSignal(signal: OrchestratorSignalInput) {
      const target = await targetFor(signal.executionId);
      return target.ok ? target.value.deliverSignal(signal) : target;
    },

    async awaitSignal(executionId: string, filter?: OrchestratorSignalFilter) {
      const target = await targetFor(executionId);
      return target.ok ? target.value.awaitSignal(executionId, filter) : target;
    },

    async sleep(request: OrchestratorSleepRequest) {
      const target = await targetFor(request.executionId);
      return target.ok ? target.value.sleep(request) : target;
    },

    async fireTimer(timer: CoordinatorTimerFire) {
      const target = await targetFor(timer.executionId);
      return target.ok ? target.value.fireTimer(timer) : target;
    },

    async retry<T>(request: OrchestratorActivityRequest<T>) {
      const target = await targetFor(request.executionId);
      return target.ok ? target.value.retry(request) : target;
    },

    async complete(request: OrchestratorCompleteRequest) {
      const target = await targetFor(request.executionId);
      return target.ok ? target.value.complete(request) : target;
    },

    pin: resolvePin,

    async inspect(executionId: string) {
      const target = await targetFor(executionId);
      return target.ok ? target.value.inspect(executionId) : undefined;
    },

    async history(executionId: string) {
      const target = await targetFor(executionId);
      return target.ok ? target.value.history(executionId) : [];
    },
  };
}
