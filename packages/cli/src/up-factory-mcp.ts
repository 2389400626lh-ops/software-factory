import type { ContextService } from "@agentrail/context";
import type { FactoryMcpSessionResponse } from "@agentrail/contracts";
import {
  type ClaimRun,
  factoryMcpHandler,
  factorySessions,
  sessionRequest,
} from "@agentrail/factory-mcp";
import {
  type Dispatcher,
  isTerminal,
  type LeaseAccess,
  type WorkerGrant,
  type WorkflowEngine,
} from "@agentrail/workflow";

type GitAccess = NonNullable<LeaseAccess["git"]>;

/** Solo mode's in-process executor opens its own git session. Only the untrusted MCP
 * worker needs the dispatcher to open one and retain push evidence for its report. */
export function factoryMcpGitAccess(
  proxy: GitAccess["proxy"],
  credential: GitAccess["credential"],
) {
  return {
    proxy,
    credential,
    reach: () => "loopback" as const,
    enabledFor: (worker: WorkerGrant) => !worker.trusted,
  };
}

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
    async issueSession(body: unknown): Promise<Response> {
      const parsed = sessionRequest.safeParse(body);
      if (!parsed.success)
        return Response.json({ ok: false, error: "Invalid run, scopes or TTL" }, { status: 400 });
      const { runId, ttlSeconds } = parsed.data;
      const view = await engine.view(runId);
      if (!view || isTerminal(view))
        return Response.json({ ok: false, error: "Unknown or finished run" }, { status: 404 });
      const scopes = [...new Set(parsed.data.scopes)];
      const expiresAt = engine.clock() + ttlSeconds * 1000;
      const token = await sessions.issue({ runId, scopes, expiresAt });
      const issued: FactoryMcpSessionResponse = {
        url: new URL("/mcp", opts.origin).href,
        token,
        scopes,
        expiresAt: new Date(expiresAt).toISOString(),
      };
      return Response.json(issued, { status: 201, headers: { "cache-control": "no-store" } });
    },
  };
}
