import type {
  OrchestratorErrorCode,
  OrchestratorHistoryEntry,
  OrchestratorRunPin,
} from "@agentrail/workflow";
import { requireValue, validateEntry, validatePin } from "./validation.ts";

type Entry = OrchestratorHistoryEntry;
/** Version-specific deterministic compatibility checks run on both old and proposed events. */
export type TemporalVersionRegistry = ReadonlyMap<
  string,
  (entry: Entry, pin: OrchestratorRunPin) => void
>;
export function temporalVersions(names: readonly string[]): TemporalVersionRegistry {
  return new Map(names.map((name) => [name, () => {}]));
}
export class TemporalFailure extends Error {
  readonly code: OrchestratorErrorCode;
  constructor(code: OrchestratorErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}
export interface TemporalTask {
  pin: OrchestratorRunPin;
  history: readonly Entry[];
  candidate: Entry | null;
  currentEpoch: number;
}

/** Pure fold. A committed history must consist entirely of first deliveries. */
function fold(
  pin: OrchestratorRunPin,
  history: readonly Entry[],
  registry: TemporalVersionRegistry,
) {
  validatePin(pin);
  const validateVersion = registry.get(pin.workflowVersion);
  if (!validateVersion)
    throw new TemporalFailure(
      "version_pin_mismatch",
      "Worker does not host the pinned workflow version",
    );
  const signals = new Set<string>();
  const timers = new Map<string, string>();
  const activities = new Set<string>();
  let start: string | undefined;
  let completion: Extract<Entry, { type: "completed" }> | undefined;
  let epoch = 0;
  let seq = 0;
  const accept = (entry: Entry) => {
    validateEntry(entry);
    requireValue(entry.seq === seq + 1 && entry.coordinatorEpoch >= epoch, "Non-monotonic history");
    validateVersion(entry, pin);
    if (entry.type === "started") {
      if (entry.workflowVersion !== pin.workflowVersion)
        throw new TemporalFailure("version_pin_mismatch", "Version changed during execution");
      if (start === entry.commandId) return "duplicate";
      if (start) throw new TemporalFailure("already_started", "Execution already started");
      start = entry.commandId;
    } else {
      requireValue(start, "History missing start");
      if (entry.type === "completed" && completion?.commandId === entry.commandId)
        return "duplicate";
      switch (entry.type) {
        case "signal":
          requireValue(
            entry.kind !== "timer" && !entry.commandId.startsWith("timer:"),
            "Timer signals belong to coordinator",
          );
          if (signals.has(entry.commandId)) return "duplicate";
          signals.add(entry.commandId);
          break;
        case "timer_registered":
          if (timers.has(entry.timerId)) return "duplicate";
          timers.set(entry.timerId, entry.kind);
          break;
        case "timer_fired":
          if (!timers.has(entry.timerId))
            throw new TemporalFailure("timer_not_found", "Unknown coordinator timer");
          requireValue(timers.get(entry.timerId) === entry.kind, "Timer kind changed");
          if (signals.has(entry.commandId)) return "duplicate";
          signals.add(entry.commandId);
          break;
        case "activity_committed": {
          const prefix = `${pin.executionId}:`;
          requireValue(
            entry.activityId.startsWith(prefix) &&
              /^[a-zA-Z0-9._-]+$/.test(entry.activityId.slice(prefix.length)),
            "Foreign activity ID",
          );
          const key = JSON.stringify([entry.activityId, entry.idempotencyKey]);
          if (activities.has(key)) return "duplicate";
          activities.add(key);
          break;
        }
      }
      if (completion) throw new TemporalFailure("already_terminal", "Execution is terminal");
      if (entry.type === "completed") completion = entry;
    }
    epoch = entry.coordinatorEpoch;
    seq++;
    return "accepted";
  };
  for (const entry of history)
    requireValue(accept(entry) === "accepted", "Duplicate transition in persisted history");
  return { accept, epoch, completion };
}

export function replayTemporalHistory(
  pin: OrchestratorRunPin,
  history: readonly Entry[],
  registry: TemporalVersionRegistry,
) {
  const replay = fold(pin, history, registry);
  requireValue(history.length > 0, "History missing start");
  return {
    lastEpoch: replay.epoch,
    status: replay.completion?.outcome ?? "running",
    finalDecision: replay.completion,
  };
}

export function decideTemporalTask(task: TemporalTask, registry: TemporalVersionRegistry) {
  const state = fold(task.pin, task.history, registry);
  if (!task.candidate) {
    requireValue(task.history.length > 0);
    return "replayed";
  }
  if (task.candidate.coordinatorEpoch !== task.currentEpoch || task.currentEpoch < state.epoch)
    throw new TemporalFailure(
      "stale_epoch",
      "Command does not carry the authoritative coordinator epoch",
    );
  return state.accept(task.candidate);
}
