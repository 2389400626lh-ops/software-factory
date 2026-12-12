import { type ContextService, idFor, RECORD_LIMITS, SEARCH_LIMITS } from "@agentrail/context";
import {
  BLACKBOARD_NOTE_CHARS,
  BLACKBOARD_PAGE_MAX,
  type Dispatcher,
  resolveAgent,
  type WorkflowEngine,
} from "@agentrail/workflow";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import metadata from "../package.json" with { type: "json" };
import { type ExtensionOptions, extensionTools } from "./extensions.ts";
import { peerTools } from "./peers.ts";
import { canonicalMcpOrigin } from "./session-request.ts";
import type { factorySessions, Scope, Session, SessionPeer } from "./sessions.ts";
import { key, leaseId, tool } from "./tool.ts";
import { type ClaimRun, output, type SessionRelay, sessionWork } from "./work.ts";

export type FactoryMcpOptions = ExtensionOptions & {
  version?: string;
  publicOrigin?: string;
  sessionRelay?: SessionRelay;
  /** Obtained from the ingress transport on this exact Request. */
  verifiedPeer?: (request: Request) => SessionPeer | undefined;
  /** Additional public endpoint origins. An Origin header must match the request URL. */
  allowedOrigins?: readonly string[];
  origin: string;
  sessions: ReturnType<typeof factorySessions>;
  context: ContextService;
  engine: WorkflowEngine;
  dispatcher: Dispatcher;
  /** Default: the dispatcher's own `claimRun`. */
  claimRun?: ClaimRun;
};
const paths = z.array(z.string().min(1).max(256)).min(1).max(64);
const revision = z.string().regex(/^sha256:[0-9a-f]{64}$/);
function tools(opts: FactoryMcpOptions, s: Session, bearer: string) {
  const { context } = opts;
  const peers = peerTools(opts, s, bearer);
  const work = sessionWork(
    opts.dispatcher,
    opts.claimRun ?? opts.dispatcher.claimRun,
    s,
    opts.engine,
    bearer,
    async () => !!(await opts.sessions.forWorker(s.worker)),
    opts.sessionRelay,
  );
  const by = (op: Scope, k: string) => ({
    key: JSON.stringify([s.worker, op, k]),
    actor: { kind: "agent" as const, runId: s.runId, harness: "factory-mcp" },
    correlationId: s.runId,
  });
  const holder = { kind: "run" as const, runId: s.runId };
  const item = async () => {
    const v = await opts.engine.view(s.runId);
    if (!v) throw new Error("unknown_run");
    return v.workItem;
  };
  const repo = async () => {
    const name = (await item()).repo;
    if (!name) throw new Error("no_repository");
    return name;
  };
  const note = async (op: Scope, k: string, title: string, body: string) =>
    context.create(by(op, k), {
      kind: "note",
      content: {
        title,
        body,
        runId: s.runId,
        scope: { level: "repository", repository: await repo() },
      },
    });
  return [
    ...extensionTools(opts, s),
    ...peers.tools,
    tool("work.get", "Read this session's work item.", z.strictObject({}), item),
    tool(
      "work.claim",
      "Lease a ready attempt of this run (in a fanout, one branch per claim). Retry with the same key.",
      z.strictObject({ key }),
      ({ key }, signal) => work.claim(key, signal),
    ),
    tool(
      "progress",
      "Renew the claim and receive pending human guidance. Acknowledge each handled id in delivered. A progress note requires context.record.",
      z.strictObject({
        leaseId,
        key,
        message: z.string().min(1).max(2048).optional(),
        delivered: z
          .array(
            z.strictObject({
              id: key,
              outcome: z.enum(["interrupted", "next_turn", "injected", "unsupported"]),
            }),
          )
          .min(1)
          .max(64)
          .optional(),
      }),
      async ({ leaseId, key, message, delivered }) => {
        if (message !== undefined && !s.scopes.includes("context.record"))
          return { ok: false, error: "scope_required", scope: "context.record" };
        const renewed = await work.heartbeat(leaseId, delivered);
        if (!renewed.ok) return renewed;
        if (message !== undefined) {
          const recorded = await note("progress", key, "Progress", message);
          if (!recorded.ok) return recorded;
        }
        const peerUpdates = await peers.updates(leaseId);
        return peerUpdates.length ? { ...renewed, peerUpdates } : renewed;
      },
    ),
    tool(
      "submit",
      "Report the declared outputs of a leased attempt to the workflow for verification.",
      z.strictObject({
        leaseId,
        outputs: z.array(output).max(64),
        summary: z.string().max(4096).optional(),
      }),
      ({ leaseId, outputs, summary }) => work.submit(leaseId, outputs, summary),
    ),
    tool(
      "context.search",
      "Search applicable team and repository context, one page at a time.",
      z.strictObject({
        text: z.string().max(SEARCH_LIMITS.text).optional(),
        cursor: key.optional(),
        limit: z.int().positive().max(SEARCH_LIMITS.maxLimit).optional(),
      }),
      async ({ text, cursor, limit }) => {
        const repository = (await item()).repo;
        return context.search({
          ...(repository ? { repository } : { level: "team" }),
          ...(text && { text }),
          ...(cursor && { cursor }),
          ...(limit && { limit }),
        });
      },
    ),
    tool(
      "context.get",
      "Read an applicable context record.",
      z.strictObject({ id: key }),
      async ({ id }) => {
        const repository = (await item()).repo;
        const r = await context.get(id);
        return r && (r.content.scope.level === "team" || r.content.scope.repository === repository)
          ? r
          : { ok: false, error: "unknown_record" };
      },
    ),
    tool(
      "context.pack",
      "Assemble a bounded context pack for this work item.",
      z.strictObject({ tokens: z.int().min(1).max(8192) }),
      async ({ tokens }) => {
        const { engine } = opts;
        const view = await engine.view(s.runId);
        if (!view || !(await engine.loadConfig(view.configDigest)))
          return { ok: false, error: "no_configuration" };
        const config = engine.config(view.configDigest);
        if (!config) return { ok: false, error: "no_configuration" };
        const { current, workItem: w } = view;
        const stage =
          current.kind === "agent"
            ? config.definition.spec.stages.find((stage) => stage.id === current.stage.id)
            : undefined;
        const profile =
          stage?.kind === "agent"
            ? resolveAgent(view, config, engine.deps, stage).profile
            : undefined;
        const budget = profile ? config.profiles[profile]?.context.budget_tokens : undefined;
        return context.pack({
          budget: { tokens: Math.min(tokens, budget ?? tokens) },
          ...(w.repo && { repository: w.repo }),
          text: w.title.slice(0, 256),
          pinned: [{ id: w.id, title: w.title, text: (w.body ?? w.title).slice(0, 65536) }],
        });
      },
    ),
    tool(
      "context.record",
      "Write a run-attributed repository note.",
      z.strictObject({
        key,
        title: z.string().min(1).max(RECORD_LIMITS.title),
        body: z.string().max(RECORD_LIMITS.body),
      }),
      ({ key, title, body }) => note("context.record", key, title, body),
    ),
    tool(
      "blackboard.read",
      "Read a page of notes under this session's fanout-branch lease. Pass the returned next cursor as after to continue. Use the board's digest when appending.",
      z.strictObject({
        leaseId,
        after: key.optional(),
        limit: z.int().min(1).max(BLACKBOARD_PAGE_MAX).optional(),
      }),
      ({ leaseId, after, limit }) =>
        work.board(leaseId, {
          ...(after !== undefined && { after }),
          ...(limit !== undefined && { limit }),
        }),
    ),
    tool(
      "blackboard.append",
      "Append a note to the run's blackboard under this session's fanout-branch lease, naming the revision read (omit it for an empty board). Retrying the same note lands it once.",
      z.strictObject({
        leaseId,
        text: z.string().min(1).max(BLACKBOARD_NOTE_CHARS),
        previousDigest: revision.optional(),
      }),
      ({ leaseId, text, previousDigest }) => work.note(leaseId, text, previousDigest),
    ),
    tool(
      "paths.reserve",
      "Reserve advisory path globs for this session.",
      z.strictObject({ key, paths, ttlMs: z.int().min(1000).max(3600000).optional() }),
      async ({ key, paths, ttlMs }) =>
        context.reserve(by("paths.reserve", key), {
          reservationId: `${s.worker}.${idFor("rsv", key)}`,
          repository: await repo(),
          holder,
          paths,
          ...(ttlMs && { ttlMs }),
        }),
    ),
    tool(
      "paths.release",
      "Release a reservation issued to this session.",
      z.strictObject({ key, reservationId: key }),
      async ({ key, reservationId }) =>
        reservationId.startsWith(`${s.worker}.`)
          ? context.release(by("paths.release", key), {
              repository: await repo(),
              holder,
              reservationId,
            })
          : { ok: false, error: "unknown_reservation" },
    ),
  ].filter((t) => s.scopes.includes(t.definition.name));
}

/** Stateless MCP Streamable HTTP endpoint. Authenticate each POST, including list and call. */
export function factoryMcpHandler(opts: FactoryMcpOptions) {
  const origins = new Set([
    new URL(opts.origin).origin,
    ...(opts.allowedOrigins ?? []).map(canonicalMcpOrigin),
    ...(opts.publicOrigin ? [canonicalMcpOrigin(opts.publicOrigin)] : []),
  ]);
  return async (request: Request) => {
    const url = new URL(request.url);
    if (request.url !== `${url.origin}/mcp`) return new Response(null, { status: 404 });
    const from = request.headers.get("origin");
    if (
      request.headers.has("forwarded") ||
      request.headers.has("x-forwarded-host") ||
      (request.headers.has("host") && request.headers.get("host") !== url.host) ||
      !origins.has(url.origin) ||
      (from !== null && from !== url.origin)
    )
      return new Response(null, { status: 403 });
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(
      request.headers.get("authorization") ?? "",
    )?.[1];
    const s = token && (await opts.sessions.authenticate(token));
    if (!s) return new Response(null, { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
    const peer = opts.verifiedPeer?.(request);
    const remote =
      url.protocol !== "http:" || !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
    if (
      (remote || s.peer || peer) &&
      (!remote || !peer || peer.transport !== s.peer?.transport || peer.key !== s.peer.key)
    )
      return new Response(null, { status: 403 });
    if (request.method !== "POST")
      return new Response(null, { status: 405, headers: { Allow: "POST" } });
    const available = tools(opts, s, token);
    const server = new Server(
      { name: "factory", version: opts.version ?? metadata.version },
      { capabilities: { tools: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: available.map((t) => t.definition),
    }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
      const t = available.find((t) => t.definition.name === params.name);
      if (!t || opts.engine.clock() >= s.expiresAt)
        throw new McpError(ErrorCode.InvalidParams, "Tool unavailable");
      return t.call(params.arguments ?? {}, extra.signal);
    });
    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse: true,
      // 64 half-MiB outputs and room for their JSON-RPC envelope. The SDK checks both the
      // declared length and bytes actually read before parsing a POST.
      maxRequestBodySize: 33 * 1024 * 1024,
    });
    await server.connect(transport);
    try {
      return await transport.handleRequest(request);
    } finally {
      await server.close();
    }
  };
}
