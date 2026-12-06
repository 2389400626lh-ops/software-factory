import type { OrchestratorErrorCode } from "@agentrail/workflow";
import {
  decideTemporalTask,
  TemporalFailure,
  type TemporalTask,
  type TemporalVersionRegistry,
} from "./replay.ts";
import { fields, positive, requireValue, token, validateEntry, validatePin } from "./validation.ts";

export interface TemporalTransport {
  readonly cellId: string;
  readonly region: string;
  /** Exchange exactly one NDJSON frame with this cell's endpoint. */
  exchange(frame: string): Promise<string>;
}
export const MAX_FRAME_BYTES = 4 * 1024 * 1024;
export function encodeFrame(value: unknown): string {
  const line = `${JSON.stringify(value, (_key, v: unknown) => {
    requireValue(
      v !== undefined &&
        typeof v !== "function" &&
        typeof v !== "symbol" &&
        (typeof v !== "number" || Number.isFinite(v)),
      "Expected JSON value",
    );
    return v;
  })}\n`;
  requireValue(Buffer.byteLength(line) <= MAX_FRAME_BYTES, "RPC frame too large");
  return line;
}
function parse(line: string): unknown {
  requireValue(
    line.endsWith("\n") &&
      !line.slice(0, -1).includes("\n") &&
      Buffer.byteLength(line) <= MAX_FRAME_BYTES,
  );
  return JSON.parse(line, (_key, v: unknown) => {
    requireValue(typeof v !== "number" || Number.isFinite(v));
    return v;
  });
}
/** Bound buffering even when the peer never sends a newline. */
export function frameReader(onFrame: (line: string) => void) {
  let fragments: Buffer[] = [],
    size = 0;
  return (chunk: Buffer) => {
    let offset = 0;
    while (offset < chunk.length) {
      const nl = chunk.indexOf(10, offset);
      const end = nl < 0 ? chunk.length : nl + 1;
      size += end - offset;
      requireValue(size <= MAX_FRAME_BYTES, "RPC frame too large");
      fragments.push(chunk.subarray(offset, end));
      if (nl >= 0) {
        const line = new TextDecoder("utf-8", { fatal: true }).decode(
          Buffer.concat(fragments, size),
        );
        fragments = [];
        size = 0;
        onFrame(line);
      }
      offset = end;
    }
  };
}
export function decodeRequest(line: string) {
  const frame = parse(line);
  fields(frame, ["jsonrpc", "id", "method", "params"]);
  requireValue(frame.jsonrpc === "2.0" && frame.method === "decide" && positive(frame.id));
  const p = frame.params;
  fields(p, ["pin", "history", "candidate", "currentEpoch"]);
  validatePin(p.pin);
  requireValue(positive(p.currentEpoch) && Array.isArray(p.history));
  for (const entry of p.history) validateEntry(entry);
  if (p.candidate !== null) validateEntry(p.candidate);
  return { id: frame.id, task: p as unknown as TemporalTask };
}
/** Validate the exact serialized task before a pluggable endpoint receives it. */
export function encodeTemporalRequest(id: number, task: TemporalTask): string {
  const frame = encodeFrame({ jsonrpc: "2.0", id, method: "decide", params: task });
  decodeRequest(frame);
  return frame;
}
const errorCodes: readonly OrchestratorErrorCode[] = [
  "backend_unavailable",
  "backend_pin_mismatch",
  "version_pin_mismatch",
  "placement_mismatch",
  "already_started",
  "already_terminal",
  "stale_epoch",
  "timer_not_found",
  "not_found",
  "activity_failed",
];
export function decodeResponse(line: string) {
  const frame = parse(line);
  fields(frame, ["jsonrpc", "id"], ["error", "result"]);
  requireValue(
    frame.jsonrpc === "2.0" &&
      positive(frame.id) &&
      Object.hasOwn(frame, "error") !== Object.hasOwn(frame, "result"),
  );
  if (Object.hasOwn(frame, "error")) {
    const e = frame.error;
    fields(e, ["code", "message", "data"]);
    requireValue(
      e.code === -32000 && token(e.message) && errorCodes.some((code) => code === e.data),
    );
    return { id: frame.id, error: new TemporalFailure(e.data as OrchestratorErrorCode, e.message) };
  }
  requireValue(
    frame.result === "accepted" || frame.result === "duplicate" || frame.result === "replayed",
  );
  return { id: frame.id, result: frame.result };
}
export function handleTemporalFrame(
  line: string,
  cellId: string,
  versions: TemporalVersionRegistry,
): string {
  const { id, task } = decodeRequest(line);
  try {
    if (task.pin.cellId !== cellId)
      throw new TemporalFailure("placement_mismatch", "Worker belongs to another cell");
    return encodeFrame({ jsonrpc: "2.0", id, result: decideTemporalTask(task, versions) });
  } catch (e) {
    return encodeFrame({
      jsonrpc: "2.0",
      id,
      error: {
        code: -32000,
        message: e instanceof Error ? e.message : "Invalid workflow history",
        data: e instanceof TemporalFailure ? e.code : "backend_unavailable",
      },
    });
  }
}
export function createInProcessTemporalTransport(
  cellId: string,
  region: string,
  versions: TemporalVersionRegistry,
): TemporalTransport {
  return { cellId, region, exchange: async (line) => handleTemporalFrame(line, cellId, versions) };
}
