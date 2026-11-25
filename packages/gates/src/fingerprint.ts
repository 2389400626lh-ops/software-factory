/**
 * Failure fingerprints (§5.5 "When a gate fails", step 4): the stable identity of a failure.
 * Retries are capped, and when the same fingerprint appears twice in a row the run stops early
 * instead of burning budget. Every failure also goes into the ledger under its fingerprint.
 */
import type { GateFinding, GateOutcome } from "./contract.ts";
import { canonicalJson, sha256Hex } from "./hash.ts";

/**
 * A fingerprint from the gate that failed and what failed in it: test names, paths, the limit
 * that was exceeded. The parts are sorted and de-duplicated, so their order doesn't matter.
 * Leave out anything that changes between two runs of the same failure, such as counts, line
 * numbers or timings.
 */
export async function failureFingerprint(gate: string, parts: readonly string[]): Promise<string> {
  const unique = [...new Set(parts)].sort();
  return (await sha256Hex(canonicalJson({ gate, parts: unique }))).slice(0, 32);
}

const findingIdentity = (finding: GateFinding) => finding.test ?? finding.path ?? finding.message;

/**
 * The fingerprint the engine gives a result whose evaluator set none: the gate, the result, and
 * its failing tests or paths. With no findings it falls back to the summary with the numbers
 * blanked, so "3 tests failed" and "4 tests failed" still differ from "build failed".
 */
export function fallbackFingerprint(
  gate: string,
  outcome: Pick<GateOutcome, "result" | "summary" | "findings">,
  timedOut = false,
): Promise<string> {
  if (timedOut) return failureFingerprint(gate, ["timeout"]);
  const findings = outcome.findings ?? [];
  const parts =
    findings.length > 0 ? findings.map(findingIdentity) : [outcome.summary.replace(/\d+/g, "#")];
  return failureFingerprint(gate, [`result:${outcome.result}`, ...parts]);
}

/**
 * The fingerprint of a whole pass: the gates that blocked it, each with its own fingerprint.
 * Undefined when nothing blocked.
 */
export async function passFingerprint(
  blocking: ReadonlyArray<{ gate: string; fingerprint: string }>,
): Promise<string | undefined> {
  if (blocking.length === 0) return undefined;
  const pairs = blocking.map((b) => `${b.gate}=${b.fingerprint}`);
  return failureFingerprint("pass", pairs);
}

/**
 * True when two passes in a row failed the same way. The caller stops retrying then, even if
 * `max_gate_retries` isn't used up.
 */
export function isRepeatedFailure(
  previous: { fingerprint?: string | undefined } | undefined,
  current: { fingerprint?: string | undefined },
): boolean {
  return (
    previous?.fingerprint !== undefined &&
    current.fingerprint !== undefined &&
    previous.fingerprint === current.fingerprint
  );
}
