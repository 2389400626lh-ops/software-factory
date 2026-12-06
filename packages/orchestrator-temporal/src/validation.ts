import type { OrchestratorHistoryEntry, OrchestratorRunPin } from "@agentrail/workflow";

export function requireValue(
  condition: unknown,
  message = "Invalid Temporal RPC frame",
): asserts condition {
  if (!condition) throw new TypeError(message);
}

export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
export function fields(
  value: unknown,
  required: string[],
  optional: string[] = [],
): asserts value is Record<string, unknown> {
  requireValue(
    record(value) &&
      required.every((k) => Object.hasOwn(value, k)) &&
      Object.keys(value).every((k) => required.includes(k) || optional.includes(k)),
  );
}
export const token = (v: unknown): v is string => typeof v === "string" && v.length > 0;
export const positive = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v > 0;
export function validatePin(pin: unknown): asserts pin is OrchestratorRunPin {
  fields(pin, [
    "executionId",
    "tenantId",
    "teamId",
    "runId",
    "backend",
    "cellId",
    "workflowVersion",
  ]);
  requireValue(
    pin.backend === "temporal" &&
      token(pin.workflowVersion) &&
      token(pin.cellId) &&
      [pin.tenantId, pin.teamId, pin.runId].every((v) => token(v) && /^[a-zA-Z0-9._-]+$/.test(v)) &&
      pin.executionId === `sf:${pin.tenantId}:${pin.teamId}:${pin.runId}`,
  );
}

export function validateEntry(v: unknown): asserts v is OrchestratorHistoryEntry {
  requireValue(record(v) && positive(v.seq) && positive(v.coordinatorEpoch));
  const base = ["seq", "coordinatorEpoch", "type"];
  const timerKinds = ["approval", "lease", "budget", "sleep"];
  switch (v.type) {
    case "started":
      fields(v, [...base, "commandId", "workflowVersion"]);
      requireValue(token(v.commandId) && token(v.workflowVersion));
      break;
    case "signal":
      fields(v, [...base, "commandId", "kind", "payload"]);
      requireValue(
        token(v.commandId) &&
          token(v.kind) &&
          ["approval", "action", "cancel", "effect_receipt", "timer"].includes(v.kind) &&
          record(v.payload),
      );
      break;
    case "timer_registered":
      fields(v, [...base, "timerId", "kind", "dueAtMs"]);
      requireValue(
        token(v.timerId) &&
          token(v.kind) &&
          timerKinds.includes(v.kind) &&
          Number.isSafeInteger(v.dueAtMs),
      );
      break;
    case "timer_fired":
      fields(v, [...base, "timerId", "kind", "commandId"]);
      requireValue(
        token(v.timerId) &&
          v.commandId === `timer:${v.timerId}` &&
          token(v.kind) &&
          timerKinds.includes(v.kind),
      );
      break;
    case "activity_committed":
      fields(v, [...base, "activityId", "idempotencyKey", "result"]);
      requireValue(token(v.activityId) && token(v.idempotencyKey));
      break;
    case "completed":
      fields(v, [...base, "commandId", "outcome"], ["detail"]);
      requireValue(
        token(v.commandId) &&
          token(v.outcome) &&
          ["succeeded", "failed", "canceled"].includes(v.outcome) &&
          (!Object.hasOwn(v, "detail") || record(v.detail)),
      );
      break;
    default:
      throw new TypeError("Unknown history entry");
  }
}
