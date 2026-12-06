import { createHmac } from "node:crypto";
import { digestOf, type LiveCheckResult } from "@agentrail/workflow";

export const onCallEscalationMs = 600_000;

/** Fold the recorded approval state and timer time. Enqueue once by requestRef in the
 * notify transaction. The web inbox resolves the reference after a fresh role check. */
export function onCallEscalation(
  request: {
    tenant: string;
    team: string;
    runId: string;
    approvalId: string;
    requestedAtMs: number;
    state: "pending" | "answered" | "expired";
    escalated: boolean;
  },
  recordedAtMs: number,
  hmacKey: Uint8Array | string,
) {
  const keyLen = typeof hmacKey === "string" ? hmacKey.length : (hmacKey?.byteLength ?? 0);
  if (
    keyLen === 0 ||
    request.state !== "pending" ||
    request.escalated !== false ||
    !Number.isSafeInteger(recordedAtMs) ||
    !Number.isSafeInteger(request.requestedAtMs) ||
    request.requestedAtMs < 0 ||
    recordedAtMs - request.requestedAtMs < onCallEscalationMs ||
    !request.tenant ||
    !request.team ||
    !request.runId ||
    !request.approvalId
  )
    return undefined;
  const digest = digestOf([
    "sre.oncall_escalation.v1",
    request.tenant,
    request.team,
    request.runId,
    request.approvalId,
  ]);
  return {
    kind: "sre.oncall_escalation" as const,
    requestRef: `sha256:${createHmac("sha256", hmacKey).update(digest).digest("hex")}`,
  };
}

export interface RecoveryTarget {
  /** Pinned at mitigation: scope, effect and the definition of the observed SLO. */
  tenant: string;
  team: string;
  incident: string;
  dryRunHash: string;
  slo: string;
  appliedAtMs: number;
  maxLatencyMs: number;
}
export interface SloObservation {
  targetHash: string;
  startMs: number;
  endMs: number;
  /** Worst p99 over the complete interval. Missing buckets make the observation incomplete. */
  worstP99Ms: number;
  complete: boolean;
}

/** verify_live uses a recorded complete ten-minute interval within its 30-minute window. */
export function sloRecovered(
  target: RecoveryTarget,
  observed: SloObservation,
  recordedAtMs: number,
) {
  return (
    !!target.tenant &&
    !!target.team &&
    !!target.incident &&
    /^sha256:[0-9a-f]{64}$/.test(target.dryRunHash) &&
    target.slo === "checkout-latency-p99" &&
    Number.isFinite(target.maxLatencyMs) &&
    target.maxLatencyMs > 0 &&
    [target.appliedAtMs, observed.startMs, observed.endMs, recordedAtMs].every(
      (t) => Number.isSafeInteger(t) && t >= 0,
    ) &&
    observed.targetHash === digestOf(target) &&
    observed.complete === true &&
    observed.startMs >= target.appliedAtMs &&
    observed.endMs === recordedAtMs &&
    observed.endMs - observed.startMs >= 600_000 &&
    observed.endMs - target.appliedAtMs <= 1_800_000 &&
    Number.isFinite(observed.worstP99Ms) &&
    observed.worstP99Ms >= 0 &&
    observed.worstP99Ms <= target.maxLatencyMs
  );
}

/** The observer polls until recovery or the recorded verify_live deadline. */
export function sloRecoveryCheck(
  target: RecoveryTarget,
  observed: SloObservation | undefined,
  recordedAtMs: number,
): LiveCheckResult {
  if (observed && sloRecovered(target, observed, recordedAtMs))
    return { result: "pass", summary: "Recorded SLO recovered" };
  return recordedAtMs < target.appliedAtMs + 1_800_000
    ? { result: "pending" }
    : { result: "fail", summary: "SLO recovery window expired" };
}
