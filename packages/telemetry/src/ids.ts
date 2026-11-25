/**
 * Deterministic W3C Trace Context id derivation from run ids and event ids.
 *
 * Uses SHA-256 via `node:crypto` (supported identically on Node 24 and Bun). Replaying the same
 * event log always yields the exact same trace ids and span ids.
 */

import { createHash } from "node:crypto";

const ZERO_TRACE_ID = "0".repeat(32);
const ZERO_SPAN_ID = "0".repeat(16);

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

/** Derives a 32-char lowercase hex trace id (16 bytes, never all zeros) from a run id. */
export function traceIdForRun(runId: string): string {
  const hex = sha256Hex(`agentrail:trace:${runId}`).slice(0, 32);
  return hex === ZERO_TRACE_ID ? `${"0".repeat(31)}1` : hex;
}

/**
 * Derives a 16-char lowercase hex span id (8 bytes, never all zeros) from an event id and span
 * role. Including the role guarantees distinct ids if one event ever opens more than one span.
 */
export function spanIdForEvent(eventId: string, role: string): string {
  const hex = sha256Hex(`agentrail:span:${role}:${eventId}`).slice(0, 16);
  return hex === ZERO_SPAN_ID ? `${"0".repeat(15)}1` : hex;
}
