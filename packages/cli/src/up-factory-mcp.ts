import type { ContextService } from "@agentrail/context";
import type { FactoryMcpSessionResponse } from "@agentrail/contracts";
import {
  type ClaimRun,
  factoryMcpHandler,
  factorySessions,
  sessionMismatch,
  sessionRequest,
  sessionRevoke,
} from "@agentrail/factory-mcp";
import type { Dispatcher, LeaseAccess, WorkerGrant, WorkflowEngine } from "@agentrail/workflow";

import metadata from "../package.json" with { type: "json" };
import { type CoordinatorTools, coordinatorMcpHandler } from "./up-factory-mcp-tools.ts";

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
  coordinator?: CoordinatorTools;
  /** Default: the dispatcher's own `claimRun` (P2-32b). */
  claimRun?: ClaimRun;
}) {
  const { engine } = opts;
  const sessions = factorySessions(engine.options.store, engine.clock, (view) =>
    sessionMismatch(opts.dispatcher, view),
  );
  return {
    sessions,
    heldFor: sessions.heldFor,
    handle: opts.coordinator
      ? coordinatorMcpHandler({ ...opts, sessions, version: metadata.version }, opts.coordinator)
      : factoryMcpHandler({ ...opts, sessions }),
    async issueSession(body: unknown): Promise<Response> {
      const parsed = sessionRequest.safeParse(body);
      if (!parsed.success)
        return Response.json({ ok: false, error: "Invalid run, scopes or TTL" }, { status: 400 });
      const { runId, ttlSeconds } = parsed.data;
      const scopes = [...new Set(parsed.data.scopes)];
      const expiresAt = engine.clock() + ttlSeconds * 1000;
      const result = await sessions.issueHeld({ runId, scopes, expiresAt });
      if (!result.ok) {
        if (result.error === "ineligible")
          return Response.json({ ok: false, error: result.message }, { status: 422 });
        if (result.error === "already_held")
          return Response.json(
            { ok: false, error: "Another session holds this run" },
            { status: 409 },
          );
        return Response.json({ ok: false, error: "Unknown or finished run" }, { status: 404 });
      }
      const issued: FactoryMcpSessionResponse = {
        url: new URL("/mcp", opts.origin).href,
        token: result.token,
        scopes,
        expiresAt: new Date(expiresAt).toISOString(),
      };
      return Response.json(issued, { status: 201, headers: { "cache-control": "no-store" } });
    },
    async revokeSession(body: unknown): Promise<Response> {
      const parsed = sessionRevoke.safeParse(body);
      if (!parsed.success)
        return Response.json({ ok: false, error: "Expected a session token" }, { status: 400 });
      await sessions.revoke(parsed.data.token);
      return new Response(null, { status: 204 });
    },
  };
}
