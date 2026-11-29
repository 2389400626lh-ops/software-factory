import type { Usage } from "@agentrail/contracts";
import type { AgentStageExecutor, AgentStageOutcome, AgentStageRequest } from "@agentrail/workflow";
import { within } from "./deadline.ts";
import { DEFAULT_TTL_MS, SETUP_MARGIN_MS } from "./sandbox-spec.ts";

export const CLEANUP_BOUND_MS = 60_000;
const DEFAULT_WALL_MS = DEFAULT_TTL_MS - SETUP_MARGIN_MS;
export const wallMs = (request: AgentStageRequest) =>
  request.limits?.maxMinutes === undefined
    ? DEFAULT_WALL_MS
    : Math.max(0, Math.ceil(request.limits.maxMinutes * 60_000));

export class AttemptTimeout extends Error {
  readonly code: string;

  constructor(code: string, step: string) {
    super(`Timed out during ${step}`);
    this.code = code;
  }
}
const MIN_HEARTBEAT_MS = 10;
export type Progress = { stage: AgentStageRequest["stage"]; step: string; usage?: () => Usage };
const activeAttempts = new Map<string, Progress>();
export const requestProgress = new WeakMap<AgentStageRequest, Progress>();

/** In-process diagnostics. The step names are factory-owned and contain no dependency output. */
export function agentAttemptProgress(runId: string) {
  const active = activeAttempts.get(runId);
  return active && { stage: active.stage, step: active.step };
}

/** Keep one renewal loop around the entire worker operation, including its outer network lane. */
export function leasedExecutor(
  run: AgentStageExecutor["run"],
  marginMs = SETUP_MARGIN_MS,
): AgentStageExecutor {
  return {
    async run(request, hooks) {
      const lost = new AbortController();
      const watchdog = new AbortController();
      const progress: Progress = { stage: request.stage, step: "prepare sandbox network lane" };
      requestProgress.set(request, progress);
      activeAttempts.set(request.runId, progress);
      const startedAt = Date.now();
      const signal = AbortSignal.any([hooks.signal, lost.signal, watchdog.signal]);
      let pending: Promise<void> | undefined;
      function renew() {
        if (signal.aborted) return;
        pending ??= within(
          CLEANUP_BOUND_MS,
          () => hooks.heartbeat(),
          () => new AttemptTimeout("lease_timeout", "renew lease"),
        )
          .then(
            (alive) => {
              if (!alive) lost.abort();
            },
            () => lost.abort(),
          )
          .finally(() => {
            pending = undefined;
          });
        return pending;
      }
      const timer = setInterval(renew, Math.max(MIN_HEARTBEAT_MS, hooks.heartbeatMs));
      try {
        if (hooks.signal.aborted) return { kind: "canceled", usage: { costUsd: 0 } };
        let outcome: AgentStageOutcome;
        try {
          outcome = await within(
            wallMs(request) + marginMs,
            async () => {
              const result = await run(request, { ...hooks, signal });
              progress.step = "renew lease before reporting outcome";
              await renew();
              return result;
            },
            () => {
              const error = new AttemptTimeout("attempt_timeout", progress.step);
              watchdog.abort(error);
              return error;
            },
          );
        } catch (error) {
          if (!(error instanceof AttemptTimeout) || error.code !== "attempt_timeout") throw error;
          return {
            kind: "failed",
            error: { code: error.code, message: error.message },
            retryable: true,
            usage: progress.usage?.() ?? { costUsd: 0, activeMs: Date.now() - startedAt },
          };
        }
        if (lost.signal.aborted && outcome.kind !== "canceled") {
          const notes = [...(outcome.notes ?? [])];
          if (outcome.kind === "failed" && outcome.error.code === "push_refused")
            notes.push(outcome.error.message);
          return { kind: "canceled", usage: outcome.usage, ...(notes.length ? { notes } : {}) };
        }
        return outcome;
      } finally {
        clearInterval(timer);
        requestProgress.delete(request);
        if (activeAttempts.get(request.runId) === progress) activeAttempts.delete(request.runId);
      }
    },
  };
}
