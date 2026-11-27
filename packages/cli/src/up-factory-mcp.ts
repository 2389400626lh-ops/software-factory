import type { ContextService } from "@agentrail/context";
import { type ClaimRun, factoryMcpHandler, factorySessions } from "@agentrail/factory-mcp";
import type { Dispatcher, WorkflowEngine } from "@agentrail/workflow";

/** Mount handle at POST /mcp. Keep the issuer on the coordinator side of the gateway. */
export function wireFactoryMcp(opts: {
  origin: string;
  engine: WorkflowEngine;
  context: ContextService;
  dispatcher: Dispatcher;
  /** Default: the dispatcher's own `claimRun` (P2-32b). */
  claimRun?: ClaimRun;
}) {
  const { engine } = opts;
  const sessions = factorySessions(engine.options.store, engine.clock);
  return {
    sessions,
    handle: factoryMcpHandler({ ...opts, sessions }),
  };
}
