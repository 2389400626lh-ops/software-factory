/**
 * The coordinator's HTTP API v0 (packages/contracts/src/api.ts) as a Hono app.
 *
 * Runtime-neutral: it is a fetch handler. serve-node.ts and serve-bun.ts put it on a socket.
 */
import {
  API_PREFIX,
  API_ROUTES,
  type ApiError,
  EVENT_HEAD_HEADER,
  type EventId,
  type HealthResponse,
  type InboxResponse,
  type LedgerResponse,
  type MeResponse,
  type Principal,
  type RunActionRequest,
  type RunActionResponse,
  type RunDetailResponse,
  type RunsResponse,
} from "@agentrail/contracts";
import { type Context, Hono } from "hono";
import { isEventId, type ReadModelSource } from "./source.ts";
import { type SseOptions, sseHub } from "./sse.ts";
import { notBuiltPage, serveStatic } from "./static.ts";

export type ActionHandler = (
  runId: string,
  request: RunActionRequest,
) => Promise<RunActionResponse | (ApiError & { status?: number })>;

export interface AppOptions {
  source: ReadModelSource;
  version: string;
  /** The local owner, returned by GET me. */
  me: Principal;
  /** The listening port. Read per request, so port 0 works once the socket is bound. */
  port: () => number;
  /** A built web app directory (with index.html). Undefined serves a "not built" page. */
  webDir?: string | undefined;
  /** Carries out run actions. Without it, POST runs/:id/actions answers 501. */
  actions?: ActionHandler | undefined;
  sse?: SseOptions;
}

/** Content Security Policy for the built web app. React 19 hoists `<style>` elements, so styles
 * need 'unsafe-inline'; scripts never do. */
export const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

export const SECURITY_HEADERS: Record<string, string> = {
  "content-security-policy": CSP,
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
};

/** The response header naming the newest event id at the time a read began. */
/** The snapshot's last event id (api.ts, EVENT_HEAD_HEADER). */
export const HEAD_HEADER = EVENT_HEAD_HEADER;

const RUN_ID = /^r_[A-Za-z0-9]{1,40}$/;
const GATE = /^[a-z][a-z0-9_]{0,62}$/;
const MAX_ACTION_BYTES = 16 * 1024;

/**
 * Reads a request body as UTF-8, stopping (and cancelling the body) as soon as it passes `max`
 * bytes, so an oversized request costs at most `max` bytes of memory. Undefined when too large.
 */
export async function readLimited(request: Request, max: number): Promise<string | undefined> {
  const declared = request.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > max) {
    await request.body?.cancel().catch(() => {});
    return undefined;
  }
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(body);
}
const SAFE = new Set(["GET", "HEAD", "OPTIONS"]);

function error(c: Context, status: number, message: string, headers: Record<string, string> = {}) {
  const body: ApiError = { ok: false, error: message };
  return c.json(body, status as 400, headers);
}

export function createApp(options: AppOptions) {
  const { source } = options;
  const hub = sseHub(source, options.sse);
  const app = new Hono();

  app.use("*", async (c, next) => {
    await next();
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) c.res.headers.set(name, value);
    if (c.req.path.startsWith(`${API_PREFIX}/`) && !c.res.headers.has("cache-control"))
      c.res.headers.set("cache-control", "no-store");
  });

  // DNS rebinding: only our own loopback names, with our port.
  app.use("*", async (c, next) => {
    const host = c.req.header("host");
    const port = options.port();
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`)
      return error(c, 403, `host not allowed: ${host ?? "(none)"}`);
    // CSRF: state-changing requests must come from our own origin.
    if (!SAFE.has(c.req.method)) {
      const origin = c.req.header("origin");
      if (origin !== `http://${host}`)
        return error(c, 403, `origin not allowed: ${origin ?? "(none)"}`);
    }
    await next();
  });

  app.get(API_ROUTES.health, (c) => {
    const body: HealthResponse = { ok: true, version: options.version, mode: "local" };
    return c.json(body);
  });

  app.get(API_ROUTES.me, (c) => c.json(options.me satisfies MeResponse));

  app.get(API_ROUTES.runs, async (c) => {
    const head = await source.head();
    const body: RunsResponse = await source.listRuns();
    if (head) c.header(HEAD_HEADER, head);
    return c.json(body);
  });

  app.get(API_ROUTES.run, async (c) => {
    const id = c.req.param("id");
    const head = await source.head();
    const body: RunDetailResponse | undefined = RUN_ID.test(id)
      ? await source.getRun(id)
      : undefined;
    if (!body) return error(c, 404, `unknown run: ${id}`);
    if (head) c.header(HEAD_HEADER, head);
    return c.json(body);
  });

  app.get(API_ROUTES.inbox, async (c) => {
    const head = await source.head();
    const body: InboxResponse = await source.inbox();
    if (head) c.header(HEAD_HEADER, head);
    return c.json(body);
  });

  app.get(API_ROUTES.ledger, async (c) => {
    const window: { from?: string; to?: string } = {};
    for (const name of ["from", "to"] as const) {
      const value = c.req.query(name);
      if (value === undefined) continue;
      if (!isTimestamp(value)) return error(c, 400, `${name} must be an RFC 3339 timestamp`);
      window[name] = value;
    }
    const head = await source.head();
    const body: LedgerResponse = await source.ledger(window);
    if (head) c.header(HEAD_HEADER, head);
    return c.json(body);
  });

  async function events(c: Context, runId?: string) {
    const raw = c.req.header("last-event-id") ?? c.req.query("lastEventId");
    let after: EventId | undefined;
    if (raw !== undefined && raw !== "") {
      if (!isEventId(raw)) return error(c, 400, `malformed Last-Event-ID: ${raw}`);
      const known = await source.events({ after: raw, limit: 0 });
      if (!known.ok) return error(c, 410, `unknown Last-Event-ID: ${raw}; reload and reconnect`);
      after = raw;
    }
    const body = hub.stream(
      { ...(after === undefined ? {} : { after }), ...(runId === undefined ? {} : { runId }) },
      c.req.raw.signal,
    );
    return new Response(body, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        "x-accel-buffering": "no",
      },
    });
  }

  app.get(API_ROUTES.events, (c) => events(c));

  app.get(API_ROUTES.runEvents, async (c) => {
    const id = c.req.param("id");
    if (!RUN_ID.test(id) || !(await source.hasRun(id))) return error(c, 404, `unknown run: ${id}`);
    return events(c, id);
  });

  app.post(API_ROUTES.runActions, async (c) => {
    const id = c.req.param("id");
    if (!RUN_ID.test(id) || !(await source.hasRun(id))) return error(c, 404, `unknown run: ${id}`);
    const type = c.req.header("content-type") ?? "";
    if (!/^application\/json\b/i.test(type))
      return error(c, 415, "content-type must be application/json");
    const text = await readLimited(c.req.raw, MAX_ACTION_BYTES);
    if (text === undefined) return error(c, 413, "request body too large");
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return error(c, 400, "request body is not JSON");
    }
    const request = parseAction(parsed);
    if (typeof request === "string") return error(c, 400, request);
    if (!options.actions)
      return error(c, 501, "run actions are not available in this mode (verify mode adds them)");
    const result = await options.actions(id, request);
    if (!result.ok)
      return error(c, "status" in result && result.status ? result.status : 409, result.error);
    return c.json({ ok: true } satisfies RunActionResponse, 202);
  });

  // Known API paths with the wrong method.
  const allowed: [string, string][] = [
    [API_ROUTES.health, "GET, HEAD"],
    [API_ROUTES.me, "GET, HEAD"],
    [API_ROUTES.runs, "GET, HEAD"],
    [API_ROUTES.run, "GET, HEAD"],
    [API_ROUTES.inbox, "GET, HEAD"],
    [API_ROUTES.ledger, "GET, HEAD"],
    [API_ROUTES.events, "GET, HEAD"],
    [API_ROUTES.runEvents, "GET, HEAD"],
    [API_ROUTES.runActions, "POST"],
  ];
  for (const [route, allow] of allowed)
    app.all(route, (c) => error(c, 405, `method not allowed: ${c.req.method}`, { allow }));

  app.all("/api", (c) => error(c, 404, `no such route: ${c.req.method} ${c.req.path}`));
  app.all(`${API_PREFIX}/*`, (c) => error(c, 404, `no such route: ${c.req.method} ${c.req.path}`));
  app.all("/api/*", (c) => error(c, 404, `no such route: ${c.req.method} ${c.req.path}`));

  app.on(["GET", "HEAD"], "*", async (c) => {
    if (!options.webDir)
      return c.html(notBuiltPage(undefined), 404, { "cache-control": "no-cache" });
    // The raw (still percent-encoded) path: serveStatic decodes it exactly once.
    const result = await serveStatic(options.webDir, new URL(c.req.url).pathname);
    if (result.status === 404 && c.req.path === "/")
      return c.html(notBuiltPage(options.webDir), 404, { "cache-control": "no-cache" });
    return new Response(
      c.req.method === "HEAD" ? null : (result.body as Uint8Array<ArrayBuffer> | null),
      {
        status: result.status,
        headers: result.headers,
      },
    );
  });

  app.all("*", (c) => error(c, 405, `method not allowed: ${c.req.method}`, { allow: "GET, HEAD" }));

  app.onError((err, c) => {
    console.error("factory server: unhandled error", err);
    return error(c, 500, "internal error");
  });

  return {
    app,
    fetch: (request: Request) => app.fetch(request),
    /** Open SSE streams. */
    streams: () => hub.size(),
    /** Ends every SSE stream; call before closing the socket. */
    closeStreams: () => hub.closeAll(),
  };
}

const RFC3339 = /^\d{4}-\d{2}-\d{2}[Tt]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:[Zz]|[+-]\d{2}:\d{2})$/;

/** True for an RFC 3339 date-time that names a real instant. */
export function isTimestamp(value: string): boolean {
  return RFC3339.test(value) && Number.isFinite(Date.parse(value));
}

/** Validates a POST runs/:id/actions body. Returns the request, or a message for a 400. */
export function parseAction(body: unknown): RunActionRequest | string {
  if (typeof body !== "object" || body === null || Array.isArray(body))
    return "request body must be a JSON object";
  const { kind, gate, ...rest } = body as Record<string, unknown>;
  if (kind !== "rerun_gate") return `unknown action kind: ${JSON.stringify(kind)}`;
  const extra = Object.keys(rest);
  if (extra.length > 0) return `unexpected field: ${extra[0]}`;
  if (gate === undefined) return { kind };
  if (typeof gate !== "string" || !GATE.test(gate)) return "gate must be a gate name";
  return { kind, gate };
}
