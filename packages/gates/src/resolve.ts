/** Turns a gate spec into the ResolvedGate the engine runs. */
import type { GateSpec, ResolvedGate } from "./contract.ts";
import { parseDuration } from "./duration.ts";
import { definitionDigest } from "./hash.ts";

/** Used when a gate's spec sets no `timeout`. */
export const DEFAULT_GATE_TIMEOUT_MS = 10 * 60_000;

export type ResolveGateResult =
  | { ok: true; gate: ResolvedGate }
  | { ok: false; error: { gate: string; message: string } };

/**
 * Resolves one gate: its definition digest, and its timeout from `spec.timeout` or the default.
 * The spec should already have passed schema validation; this only rejects a `timeout` that is
 * not a Duration.
 */
export async function resolveGate(
  name: string,
  spec: GateSpec,
  options: { defaultTimeoutMs?: number } = {},
): Promise<ResolveGateResult> {
  let timeoutMs = options.defaultTimeoutMs ?? DEFAULT_GATE_TIMEOUT_MS;
  if (spec.timeout !== undefined) {
    const parsed = parseDuration(spec.timeout);
    if (parsed === undefined) {
      return {
        ok: false,
        error: {
          gate: name,
          message: `timeout ${JSON.stringify(spec.timeout)} is not a duration such as "10m"`,
        },
      };
    }
    timeoutMs = parsed;
  }
  return {
    ok: true,
    gate: {
      name,
      spec,
      definitionDigest: await definitionDigest(spec),
      timeoutMs,
      ...(spec.kind === "builtin.bench_compare" &&
      "fresh_measurements" in spec &&
      spec.fresh_measurements
        ? { fresh: true }
        : {}),
    },
  };
}
