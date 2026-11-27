import type { ContextService } from "@agentrail/context";
import { type ClaimRun, factoryMcpHandler, factorySessions } from "@agentrail/factory-mcp";
import type { Dispatcher, WorkflowEngine } from "@agentrail/workflow";

/** Mount handle at POST /mcp. Keep the issuer on the coordinator side of the gateway. */
export function wireFactoryMcp(opts: {
  origin: string;
  engine: WorkflowEngine;
  context: ContextService;
  dispatcher: Dispatcher;
  claimRun: ClaimRun;
}) {
  const { engine } = opts;
  const sessions = factorySessions(engine.options.store, engine.clock);
  return {
    sessions,
    handle: factoryMcpHandler({ ...opts, sessions }),
  };
}

/**
 * `/mcp` while the dispatcher can't claim one run's attempt (P2-39): 503, so a client retries
 * later instead of taking the factory MCP for absent. TODO(P2-37, lead): unused once
 * `Dispatcher.claimRun` exists (up-agents.ts, `claimRun`).
 */
export async function factoryMcpUnavailable(request: Request): Promise<Response> {
  await request.body?.cancel().catch(() => undefined);
  return new Response(null, { status: 503, headers: { "retry-after": "3600" } });
}
