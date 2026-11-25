/**
 * What a verify-only run's own events say about it: whether it exists, its status, its artifact
 * versions, which heads were verified and with what outcome, and the waivers and decisions that
 * people recorded. Read before each verification, so the next events continue the lifecycle.
 */
import type { FactoryEvent, RunStatus } from "@agentrail/contracts";
import type { GatePassOutcome, GateWaiver, InconclusiveResolution } from "@agentrail/gates";

export const FINAL: ReadonlySet<RunStatus> = new Set([
  "succeeded",
  "no_op",
  "rejected",
  "failed",
  "expired",
  "canceled",
  "rolled_back",
]);

export type RunState = {
  created: boolean;
  /** Undefined until run.created. */
  status: RunStatus | undefined;
  /** Artifact hashes in the order they were recorded. */
  artifacts: string[];
  /** The last completed pass's outcome per artifact hash. */
  verified: Map<string, GatePassOutcome>;
  passes: number;
  stageStarts: number;
  waivers: GateWaiver[];
  resolutions: InconclusiveResolution[];
};

export function runStateOf(events: readonly FactoryEvent[]): RunState {
  const state: RunState = {
    created: false,
    status: undefined,
    artifacts: [],
    verified: new Map(),
    passes: 0,
    stageStarts: 0,
    waivers: [],
    resolutions: [],
  };
  for (const e of events) {
    switch (e.type) {
      case "run.created":
        state.created = true;
        state.status ??= "queued";
        break;
      case "run.status_changed":
        state.status = e.payload.to;
        break;
      case "artifact.recorded":
        if (!state.artifacts.includes(e.payload.manifest.hash))
          state.artifacts.push(e.payload.manifest.hash);
        break;
      case "stage.started":
        state.stageStarts++;
        break;
      case "gate.pass_started":
        state.passes++;
        break;
      case "gate.pass_completed":
        state.verified.set(e.payload.artifactHash, e.payload.outcome);
        break;
      case "gate.waived":
        state.waivers.push({
          gate: e.payload.gate,
          artifactHash: e.payload.artifactHash,
          by: { kind: "user", id: e.actor.kind === "user" ? e.actor.id : "unknown" },
          reason: e.payload.reason,
          at: e.occurredAt,
        });
        break;
      case "gate.inconclusive_resolved":
        state.resolutions.push({
          gate: e.payload.gate,
          artifactHash: e.payload.artifactHash,
          resolution: e.payload.resolution,
          reason: e.payload.reason,
        });
        break;
      default:
        break;
    }
  }
  return state;
}
