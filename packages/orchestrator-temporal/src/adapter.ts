import { randomUUID } from "node:crypto";
import {
  guardSinkCall,
  type PlacementRegistry,
  type PlacementScope,
  type ResidencySinkKind,
} from "@agentrail/residency";
import type { EventStore, StoreTransaction } from "@agentrail/store";
import {
  createLocalOrchestrator,
  digestOf,
  type LocalOrchestratorOptions,
  type Orchestrator,
  type OrchestratorActivityRequest,
  type OrchestratorError,
  type OrchestratorHistoryEntry,
  type OrchestratorRunPin,
  type OrchestratorRunSnapshot,
  type OrchestratorStartRequest,
  orchestratorExecutionId,
  type Result,
} from "@agentrail/workflow";
import { TemporalFailure } from "./replay.ts";
import { decodeResponse, encodeTemporalRequest, type TemporalTransport } from "./rpc.ts";
import { createTemporalWorkerSupervisor, type TemporalWorkerOptions } from "./supervisor.ts";
import { updateCoordinatorTimers } from "./timers.ts";

export interface TemporalOrchestratorOptions
  extends Omit<LocalOrchestratorOptions, "backend" | "currentEpoch">,
    TemporalWorkerOptions {
  /** Use the supplied transaction for store-backed authority reads during admission and commit. */
  currentEpoch: (scope: PlacementScope, tx?: StoreTransaction) => number | Promise<number>;
  placement: Pick<PlacementRegistry, "lookup">;
  /** The supplied transport owns its lifecycle. The default Node supervisor is closed by close(). */
  transport?: TemporalTransport;
}
type Entry = OrchestratorHistoryEntry;
type WithoutSeq<T> = T extends Entry ? Omit<T, "seq"> : never;
type Proposal = WithoutSeq<Entry>;
type Candidate = (snapshot: OrchestratorRunSnapshot | undefined) => Proposal | null;
let nextId = 0;

function unavailable(error: unknown): OrchestratorError {
  return {
    code: error instanceof TemporalFailure ? error.code : "backend_unavailable",
    message: error instanceof Error ? error.message : "Temporal endpoint unavailable",
  };
}
async function result<T>(
  work: () => Promise<Result<T, OrchestratorError>>,
): Promise<Result<T, OrchestratorError>> {
  try {
    return await work();
  } catch (error) {
    return { ok: false, error: unavailable(error) };
  }
}
function boundStore(tx: StoreTransaction): EventStore {
  return { transaction: (fn) => fn(tx), close: async () => {} };
}
function scopeOf(id: string) {
  const [prefix, tenantId, teamId, runId, ...rest] = id.split(":");
  if (
    prefix !== "sf" ||
    !tenantId ||
    !teamId ||
    !runId ||
    rest.length ||
    orchestratorExecutionId(tenantId, teamId, runId) !== id
  )
    throw new TemporalFailure("not_found", "Invalid execution ID");
  return { tenantId, teamId };
}

export function createTemporalOrchestrator(
  options: TemporalOrchestratorOptions,
): Orchestrator & { close(): Promise<void> } {
  const owned = createTemporalWorkerSupervisor(options);
  const worker = options.transport ?? owned;
  const waiters = new Map<string, Set<() => void>>();
  let closed = false;
  function notify(id: string) {
    for (const wake of waiters.get(id) ?? []) wake();
  }
  function fence(scope: PlacementScope, cellId: string) {
    const home = options.placement.lookup(scope);
    if (!home || home.cellId !== cellId || options.cellId !== cellId)
      throw new TemporalFailure(
        "placement_mismatch",
        "Execution is outside the configured home cell",
      );
    return {
      tenantId: scope.tenantId,
      cellId,
      region: options.region,
      generation: home.generation,
    };
  }
  async function guard<T>(
    scope: PlacementScope,
    target: ReturnType<typeof fence>,
    sink: Exclude<ResidencySinkKind, "push_delivery">,
    fn: () => Promise<T>,
  ) {
    if (closed) throw new TemporalFailure("backend_unavailable", "Temporal orchestrator closed");
    const decision = await guardSinkCall(options.placement, scope, { fence: target, sink }, fn);
    if (!decision.ok) throw new TemporalFailure("placement_mismatch", decision.reason);
    return decision.value;
  }

  // The coordinator serializes replay, decision and checkpoint publication on the same store cut.
  // Activity I/O happens between transactions. Each attempt and its later commit re-enter this fence.
  function scoped(id: string, candidate: Candidate, start?: OrchestratorStartRequest) {
    const scope = scopeOf(id);
    const target = fence(scope, start?.cellId ?? options.cellId);
    const sealKey = `temporal/replay/v1/${id}`;
    async function exchange(
      pin: OrchestratorRunPin,
      history: readonly Entry[],
      entry: Entry | null,
      tx: StoreTransaction,
    ) {
      if (worker.cellId !== pin.cellId || worker.region !== target.region)
        throw new TemporalFailure("placement_mismatch", "Foreign worker endpoint");
      const epoch = await options.currentEpoch(scope, tx);
      if (!Number.isSafeInteger(epoch) || epoch < 1 || (entry && entry.coordinatorEpoch !== epoch))
        throw new TemporalFailure("stale_epoch", "Coordinator epoch changed");
      const rpcId = ++nextId;
      const line = encodeTemporalRequest(rpcId, {
        pin,
        history,
        candidate: entry,
        currentEpoch: epoch,
      });
      const response = decodeResponse(
        await guard(scope, target, "worker", () => worker.exchange(line)),
      );
      if (response.id !== rpcId) throw new Error("Unexpected RPC response ID");
      if (response.error) throw response.error;
      if ((entry === null) !== (response.result === "replayed"))
        throw new Error("Unexpected worker verdict");
      return response.result;
    }

    const store: EventStore = {
      close: async () => {},
      transaction: (fn) =>
        guard(scope, target, "temporal_history", () =>
          options.store.transaction(async (tx) => {
            const reader = createLocalOrchestrator({ store: boundStore(tx) });
            const before = await guard(scope, target, "database", () => reader.inspect(id));
            if (before && before.pin.backend !== "temporal")
              throw new TemporalFailure(
                "backend_pin_mismatch",
                "Execution belongs to the local backend",
              );
            const pin =
              before?.pin ??
              (start && {
                executionId: id,
                ...scope,
                runId: start.runId,
                cellId: start.cellId,
                workflowVersion: start.workflowVersion,
                backend: "temporal" as const,
              });
            if (!pin) throw new TemporalFailure("not_found", "Unknown execution");
            if (pin.cellId !== target.cellId)
              throw new TemporalFailure(
                "placement_mismatch",
                "Execution is pinned to another cell",
              );
            if (start && start.workflowVersion !== pin.workflowVersion)
              throw new TemporalFailure(
                "version_pin_mismatch",
                "Execution is pinned to another workflow version",
              );
            const history = before?.history ?? [];
            if (before && (await tx.get("checkpoint", sealKey)) !== digestOf(before))
              throw new Error("Persisted Temporal history differs from its committed digest");
            const proposal = candidate(before);
            const entry = proposal && { ...proposal, seq: history.length + 1 };
            const verdict = await exchange(pin, history, entry, tx);
            if (
              entry?.type === "activity_committed" &&
              (verdict === "duplicate") !==
                Boolean(
                  before?.receipts.some(
                    (r) =>
                      r.activityId === entry.activityId &&
                      r.idempotencyKey === entry.idempotencyKey,
                  ),
                )
            ) {
              throw new Error("Worker verdict conflicts with coordinator activity receipts");
            }
            const assertEpoch = async () => {
              if (entry && (await options.currentEpoch(scope, tx)) !== entry.coordinatorEpoch)
                throw new TemporalFailure(
                  "stale_epoch",
                  "Coordinator epoch changed during dispatch",
                );
            };
            await assertEpoch();
            const value = await guard(scope, target, "database", () => fn(tx));
            const after = await reader.inspect(id);
            if (after && after.history.length !== history.length) {
              const committed = after.history[history.length];
              if (
                !committed ||
                verdict !== "accepted" ||
                after.history.length !== history.length + 1
              )
                throw new Error("Worker and coordinator decisions diverged");
              await exchange(pin, after.history, null, tx);
              await guard(scope, target, "queue", () =>
                updateCoordinatorTimers(tx, id, committed, before),
              );
              await guard(scope, target, "temporal_history", () =>
                tx.put("checkpoint", sealKey, digestOf(after)),
              );
            }
            await assertEpoch();
            await guard(scope, target, "database", async () => {});
            return value;
          }),
        ),
    };
    // Each coordinator transaction above already checks the authoritative epoch before and
    // after running the shared port implementation. Its internal epoch floor also uses run history.
    const reader = options.readExternalReceipt;
    return {
      ...createLocalOrchestrator({
        ...(options.now && { now: options.now }),
        store,
        ...(reader && {
          readExternalReceipt: (run: string, activity: string, key: string) =>
            guard(scope, target, "database", () => reader(run, activity, key)),
        }),
        backend: "temporal",
      }),
      transaction: store.transaction,
    };
  }
  async function inspect(id: string) {
    try {
      return await scoped(id, () => null).inspect(id);
    } catch (e) {
      if (e instanceof TemporalFailure && e.code === "not_found") return undefined;
      throw e;
    }
  }

  const active = new Map<string, Promise<unknown>>();
  return {
    backend: "temporal",
    start: (r) =>
      result(async () => {
        const id = orchestratorExecutionId(r.tenantId, r.teamId, r.runId);
        return scoped(
          id,
          () => ({
            type: "started",
            commandId: r.commandId,
            workflowVersion: r.workflowVersion,
            coordinatorEpoch: r.coordinatorEpoch,
          }),
          r,
        ).start(r);
      }),
    deliverSignal: (r) =>
      result(async () => {
        const answer = await scoped(r.executionId, () => ({
          type: "signal",
          kind: r.kind,
          commandId: r.commandId,
          payload: r.payload ?? {},
          coordinatorEpoch: r.coordinatorEpoch,
        })).deliverSignal(r);
        if (answer.ok) notify(r.executionId);
        return answer;
      }),
    awaitSignal: (id, filter) =>
      result(async () => {
        // Subscribe before reading to avoid a missed wake between lookup and suspension.
        for (;;) {
          let wake!: () => void;
          const changed = new Promise<void>((resolve) => {
            wake = resolve;
          });
          const set = waiters.get(id) ?? new Set<() => void>();
          set.add(wake);
          waiters.set(id, set);
          try {
            const snap = await inspect(id);
            if (!snap) throw new TemporalFailure("not_found", "Unknown execution");
            const signal = snap.signals.find(
              (s) =>
                (filter?.kind === undefined || filter.kind === s.kind) &&
                s.seq > (filter?.afterSeq ?? 0) &&
                (filter?.commandId === undefined || filter.commandId === s.commandId),
            );
            if (signal) return { ok: true, value: signal };
            if (snap.status !== "running")
              throw new TemporalFailure("already_terminal", "Execution is terminal");
            // A different coordinator client can commit the signal. Poll its durable history as
            // a fallback to local notification. This never registers or fires a workflow deadline.
            const poll = setTimeout(wake, 1000);
            try {
              await changed;
            } finally {
              clearTimeout(poll);
            }
          } finally {
            set.delete(wake);
            if (!set.size) waiters.delete(id);
          }
        }
      }),
    sleep: (r) =>
      result(() =>
        scoped(r.executionId, () => ({
          type: "timer_registered",
          timerId: r.timerId,
          kind: r.kind,
          dueAtMs: r.dueAtMs,
          coordinatorEpoch: r.coordinatorEpoch,
        })).sleep(r),
      ),
    fireTimer: (r) =>
      result(async () => {
        const answer = await scoped(r.executionId, (snap) => {
          const timer = snap?.timers.find((t) => t.timerId === r.timerId);
          return {
            type: "timer_fired",
            timerId: r.timerId,
            kind: timer?.kind ?? "sleep",
            commandId: `timer:${r.timerId}`,
            coordinatorEpoch: r.coordinatorEpoch,
          };
        }).fireTimer(r);
        if (answer.ok) notify(r.executionId);
        return answer;
      }),
    retry<T>(r: OrchestratorActivityRequest<T>) {
      const key = JSON.stringify([r.executionId, r.activityId, r.idempotencyKey]);
      const previous = active.get(key);
      const work = result(async () => {
        await previous;
        const scope = scopeOf(r.executionId);
        const target = fence(scope, options.cellId);
        const orch = scoped(r.executionId, () => ({
          type: "activity_committed",
          activityId: r.activityId,
          idempotencyKey: r.idempotencyKey,
          coordinatorEpoch: r.coordinatorEpoch,
          result: null,
        }));
        const claimKey = `temporal/activity/v1/${key}`;
        const owner = randomUUID();
        let claimed = false;
        let failure: TemporalFailure | undefined;
        try {
          const response = await orch.retry({
            ...r,
            execute: async (ctx) => {
              if (failure) throw failure;
              try {
                // An earlier attempt may have published the receipt and then lost its reply.
                const readReceipt = options.readExternalReceipt;
                if (ctx.attempt > 1 && readReceipt) {
                  const cached = await guard(scope, target, "database", () =>
                    readReceipt(r.executionId, r.activityId, r.idempotencyKey),
                  );
                  if (cached.found) return cached.result as T;
                }
                const cached = await orch.transaction(async (tx) => {
                  const reader = createLocalOrchestrator({ store: boundStore(tx) });
                  const snapshot = await reader.inspect(r.executionId);
                  const existing = snapshot?.receipts.find(
                    (receipt) =>
                      receipt.activityId === r.activityId &&
                      receipt.idempotencyKey === r.idempotencyKey,
                  );
                  if (existing) return existing;
                  const raw = await tx.get("checkpoint", claimKey);
                  if (raw) {
                    const claim = JSON.parse(raw);
                    if (claim.owner !== owner && claim.epoch >= ctx.coordinatorEpoch)
                      throw new TemporalFailure(
                        "activity_failed",
                        "Activity already claimed at this coordinator epoch",
                      );
                  }
                  await tx.put(
                    "checkpoint",
                    claimKey,
                    JSON.stringify({ owner, epoch: ctx.coordinatorEpoch }),
                  );
                  claimed = true;
                });
                if (cached) return cached.result as T;
                if ((await options.currentEpoch(scope)) !== ctx.coordinatorEpoch)
                  throw new TemporalFailure("stale_epoch", "Activity epoch changed");
                return await guard(scope, target, "worker", () => r.execute(ctx));
              } catch (e) {
                if (e instanceof TemporalFailure) failure = e;
                throw e;
              }
            },
          });
          if (failure) throw failure;
          return response;
        } finally {
          if (claimed)
            await guard(scope, target, "database", () =>
              options.store.transaction(async (tx) => {
                const raw = await tx.get("checkpoint", claimKey);
                if (raw && JSON.parse(raw).owner === owner)
                  await tx.put("checkpoint", claimKey, "");
              }),
            );
        }
      });
      active.set(key, work);
      return work.finally(() => {
        if (active.get(key) === work) active.delete(key);
      });
    },
    complete: (r) =>
      result(async () => {
        const answer = await scoped(r.executionId, () => ({
          type: "completed",
          commandId: r.commandId,
          outcome: r.outcome,
          coordinatorEpoch: r.coordinatorEpoch,
          ...(r.detail && { detail: r.detail }),
        })).complete(r);
        if (answer.ok) notify(r.executionId);
        return answer;
      }),
    inspect,
    pin: async (id) => (await inspect(id))?.pin,
    history: async (id) => (await inspect(id))?.history ?? [],
    async close() {
      closed = true;
      for (const id of waiters.keys()) notify(id);
      await owned.close();
    },
  };
}
