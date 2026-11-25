/**
 * The `AgentStageExecutor` `factory up --agents` hands the scheduler: P1-19's executor, built per
 * attempt over that attempt's egress lane.
 *
 * For each attempt it takes the run's model-proxy token (issued once per run, with the run's
 * limits), opens a lane from the `AgentSandboxes` seam (the sandbox providers, the model proxy as
 * those boxes see it, the egress decision), runs the attempt, and always closes the lane. The
 * token goes to the lane only, never into a request, an event or the sandbox.
 */
import {
  type AgentStageDeps,
  createAgentStageExecutor,
  defaultHarnesses,
  type HarnessFactory,
} from "@agentrail/agent-stage";
import type { Limits } from "@agentrail/contracts";
import type { CatalogEntry } from "@agentrail/judge";
import type {
  AgentStageExecutor,
  AgentStageOutcome,
  AgentStageRequest,
  CompiledWorkflow,
} from "@agentrail/workflow";
import { type RunTokens, workflowModels } from "./up-model-proxy.ts";
import type { AgentSandboxes } from "./up-sandboxes.ts";

export type LaneExecutorOptions = {
  sandboxes: AgentSandboxes;
  tokens: RunTokens;
  /** The model proxy on loopback. */
  modelProxyUrl: string;
  /** The run's own limits (the workflow's and the factory's defaults), for its token's budget. */
  runConfig(runId: string): Promise<{ limits: Limits; workflow: CompiledWorkflow }>;
  judgeCatalog?: readonly CatalogEntry[];
  /** Everything the executor needs that doesn't depend on the lane. */
  deps: Omit<AgentStageDeps, "sandboxes" | "modelProxyUrl" | "egress" | "harnesses">;
  /** Harness drivers for an attempt. Default: Claude Code and Codex (`defaultHarnesses`). */
  harnesses?: (request: AgentStageRequest) => Readonly<Record<string, HarnessFactory>>;
};

const failed = (code: string, message: string, retryable: boolean): AgentStageOutcome => ({
  kind: "failed",
  error: { code, message },
  retryable,
  usage: { costUsd: 0 },
});

export function laneExecutor(options: LaneExecutorOptions): AgentStageExecutor {
  const harnesses = options.harnesses ?? (() => defaultHarnesses());
  return {
    async run(request, hooks) {
      let token: string;
      try {
        const { limits, workflow } = await options.runConfig(request.runId);
        token = await options.tokens.tokenFor(request.runId, limits, workflowModels(workflow, options.judgeCatalog));
      } catch (error) {
        return failed(
          "model_proxy_token",
          `no model proxy token for the run: ${error instanceof Error ? error.message : String(error)}`,
          false,
        );
      }
      let lane: Awaited<ReturnType<AgentSandboxes["open"]>>;
      try {
        lane = await options.sandboxes.open(
          {
            runId: request.runId,
            stage: request.stage,
            pool: request.pool,
            runToken: token,
            modelProxyUrl: options.modelProxyUrl,
          },
          hooks.signal,
        );
      } catch (error) {
        return failed(
          "sandbox_lane_failed",
          `can't prepare the sandbox network: ${error instanceof Error ? error.message : String(error)}`,
          true,
        );
      }
      if (!lane.ok) return failed(lane.error.code, lane.error.message, false);
      const { value } = lane;
      try {
        const executor = createAgentStageExecutor({
          ...options.deps,
          sandboxes: value.sandboxes,
          modelProxyUrl: value.modelProxyUrl,
          ...(value.egress ? { egress: value.egress } : {}),
          harnesses: harnesses(request),
        });
        return await executor.run(request, hooks);
      } finally {
        await value.close();
      }
    },
  };
}
