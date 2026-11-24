import { modelMatches, type Reservation, type RunRegistry } from "./registry.ts";
import type { Outcome, Provider, Usage, UsageRecord } from "./types.ts";
import { extractUsage, SseUsageTracker, totalTokens, ZERO_USAGE } from "./usage.ts";

type WebBody = NonNullable<ConstructorParameters<typeof Response>[0]>;

export interface Upstream {
  /** For example `https://api.anthropic.com`. No trailing path. */
  baseUrl: string;
  /** The real key. It lives only in the proxy's memory. */
  apiKey: string;
}

export interface ProxyOptions {
  upstreams: Partial<Record<Provider, Upstream>>;
  registry: RunRegistry;
  /** Called once per request, answered or refused. */
  onUsage?: (record: UsageRecord) => void;
  fetch?: typeof fetch;
  now?: () => number;
  /** Largest request body accepted. Default 32 MiB. */
  maxBodyBytes?: number;
  /** Used to reserve budget when a request does not say how much output it wants. */
  defaultMaxOutputTokens?: number;
  /** Rough size of a token in request bytes, used to reserve input budget. Default 3. */
  bytesPerToken?: number;
}

interface Route {
  method: "GET" | "POST";
  pattern: RegExp;
  needsModel: boolean;
}

/** Only these upstream paths are reachable. Everything else (files, admin, batches) is refused. */
const ROUTES: Record<Provider, Route[]> = {
  anthropic: [
    { method: "POST", pattern: /^\/v1\/messages$/, needsModel: true },
    { method: "POST", pattern: /^\/v1\/messages\/count_tokens$/, needsModel: true },
    { method: "GET", pattern: /^\/v1\/models(\/[A-Za-z0-9._-]+)?$/, needsModel: false },
  ],
  openai: [
    { method: "POST", pattern: /^\/v1\/responses$/, needsModel: true },
    { method: "POST", pattern: /^\/v1\/chat\/completions$/, needsModel: true },
    { method: "GET", pattern: /^\/v1\/models(\/[A-Za-z0-9._:-]+)?$/, needsModel: false },
  ],
};

const SAFE_PATH = /^\/[A-Za-z0-9._~\-/:]*$/;

const STRIP_REQUEST_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "content-length",
  "authorization",
  "x-api-key",
  "cookie",
  "accept-encoding",
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
]);

const STRIP_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-encoding",
  "content-length",
  "set-cookie",
  "trailer",
  "upgrade",
]);

function jsonError(status: number, type: string, message: string): Response {
  return new Response(JSON.stringify({ type: "error", error: { type, message } }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Anthropic clients send `x-api-key`; OpenAI clients send a bearer token. Either is accepted on both. */
function clientToken(headers: Headers, provider: Provider): string | undefined {
  const key = headers.get("x-api-key") ?? undefined;
  const auth = headers.get("authorization");
  const bearer = auth ? /^Bearer\s+(\S+)$/i.exec(auth)?.[1] : undefined;
  return provider === "anthropic" ? (key ?? bearer) : (bearer ?? key);
}

async function readBounded(req: Request, max: number): Promise<Uint8Array | "too_large"> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) return "too_large";
  if (!req.body) return new Uint8Array(0);
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return "too_large";
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

function requestedOutput(body: Record<string, unknown>, fallback: number): number {
  for (const key of ["max_tokens", "max_completion_tokens", "max_output_tokens"]) {
    const v = body[key];
    if (typeof v === "number" && Number.isFinite(v) && v > 0) return Math.ceil(v);
  }
  return fallback;
}

/**
 * Builds the request handler. It uses web-standard Request and Response, so it runs on Node 24
 * and Bun. `serveProxy` in server.ts wraps it in an HTTP listener.
 *
 * What it does for each request:
 * 1. Reads the run token from `x-api-key` or `Authorization: Bearer` and looks it up.
 * 2. Checks the provider, the path and the model against the run's grant.
 * 3. Reserves budget for the worst case, or refuses.
 * 4. Replaces the client's credentials with the real key and forwards the request.
 * 5. Streams the response back byte for byte, counting usage as it passes.
 */
export function createModelProxy(opts: ProxyOptions): (req: Request) => Promise<Response> {
  const doFetch = opts.fetch ?? fetch;
  const now = opts.now ?? (() => Date.now());
  const maxBody = opts.maxBodyBytes ?? 32 * 1024 * 1024;
  const defaultOut = opts.defaultMaxOutputTokens ?? 16_384;
  const bytesPerToken = opts.bytesPerToken ?? 3;

  return async function handle(req: Request): Promise<Response> {
    const started = now();
    const url = new URL(req.url);
    const record = (r: Partial<UsageRecord> & { status: number; outcome: Outcome }): void => {
      opts.onUsage?.({
        ts: started,
        runId: null,
        provider: null,
        model: null,
        path: url.pathname,
        streamed: false,
        usage: ZERO_USAGE,
        durationMs: now() - started,
        ...r,
      });
    };

    const seg = /^\/(anthropic|openai)(\/.*)?$/.exec(url.pathname);
    if (!seg) {
      record({ status: 404, outcome: "refused_path" });
      return jsonError(404, "not_found", "unknown route");
    }
    const provider = seg[1] as Provider;
    const subPath = (seg[2] ?? "").replace(/\/+$/, "") || "/";

    const token = clientToken(req.headers, provider);
    if (!token) {
      record({ status: 401, outcome: "refused_auth", provider });
      return jsonError(401, "authentication_error", "missing run token");
    }
    const found = await opts.registry.lookup(token);
    if (!found.ok) {
      record({ status: 401, outcome: "refused_auth", provider });
      return jsonError(401, "authentication_error", "invalid or expired run token");
    }
    const { runId, grant } = found;
    const base = { runId, provider };

    if (!grant.providers.includes(provider)) {
      record({ ...base, status: 403, outcome: "refused_provider" });
      return jsonError(403, "permission_error", `run may not use ${provider}`);
    }
    const upstream = opts.upstreams[provider];
    if (!upstream) {
      record({ ...base, status: 503, outcome: "refused_unconfigured" });
      return jsonError(503, "api_error", `${provider} is not configured on the proxy`);
    }

    const route =
      SAFE_PATH.test(subPath) && !subPath.split("/").some((s) => s === ".." || s === ".")
        ? ROUTES[provider].find((r) => r.method === req.method && r.pattern.test(subPath))
        : undefined;
    if (!route) {
      record({ ...base, status: 403, outcome: "refused_path" });
      return jsonError(403, "permission_error", "path or method not allowed");
    }

    let bodyBytes: Uint8Array | undefined;
    let model: string | null = null;
    let reservation: Reservation | undefined;

    if (req.method === "POST") {
      const raw = await readBounded(req, maxBody);
      if (raw === "too_large") {
        record({ ...base, status: 413, outcome: "refused_body" });
        return jsonError(413, "request_too_large", "request body too large");
      }
      bodyBytes = raw;
      let parsed: Record<string, unknown>;
      try {
        const v: unknown = JSON.parse(new TextDecoder().decode(raw));
        if (typeof v !== "object" || v === null || Array.isArray(v))
          throw new Error("not an object");
        parsed = v as Record<string, unknown>;
      } catch {
        record({ ...base, status: 400, outcome: "refused_body" });
        return jsonError(400, "invalid_request_error", "body must be a JSON object");
      }
      if (route.needsModel) {
        model = typeof parsed.model === "string" ? parsed.model : null;
        if (!model || !modelMatches(grant.models, model)) {
          record({ ...base, model, status: 403, outcome: "refused_model" });
          return jsonError(403, "permission_error", "model not allowed for this run");
        }
        const reserved = opts.registry.reserve(
          runId,
          model,
          Math.ceil(raw.byteLength / bytesPerToken),
          requestedOutput(parsed, defaultOut),
        );
        if (!reserved.ok) {
          record({ ...base, model, status: 402, outcome: "refused_budget" });
          return jsonError(402, "budget_exceeded", `run budget: ${reserved.reason}`);
        }
        reservation = reserved.reservation;
      }
    }

    const headers = new Headers();
    for (const [k, v] of req.headers) {
      if (!STRIP_REQUEST_HEADERS.has(k.toLowerCase())) headers.set(k, v);
    }
    headers.set("accept-encoding", "identity");
    if (provider === "anthropic") headers.set("x-api-key", upstream.apiKey);
    else headers.set("authorization", `Bearer ${upstream.apiKey}`);

    const abort = new AbortController();
    req.signal.addEventListener("abort", () => abort.abort(), { once: true });

    let finished = false;
    const finish = (status: number, outcome: Outcome, usage: Usage, streamed: boolean): void => {
      if (finished) return;
      finished = true;
      if (reservation) opts.registry.settle(reservation, model, usage);
      record({ ...base, model, status, outcome, streamed, usage });
    };

    const target = `${upstream.baseUrl.replace(/\/+$/, "")}${subPath}${url.search}`;
    let res: Response;
    try {
      // Never follow redirects: a redirect would carry the real key to whatever host it names.
      const init: RequestInit = {
        method: req.method,
        headers,
        signal: abort.signal,
        redirect: "manual",
      };
      if (bodyBytes) init.body = bodyBytes as unknown as WebBody;
      res = await doFetch(target, init);
    } catch {
      finish(502, "upstream_error", ZERO_USAGE, false);
      return jsonError(502, "api_error", "upstream unreachable");
    }

    const outHeaders = new Headers();
    for (const [k, v] of res.headers) {
      if (!STRIP_RESPONSE_HEADERS.has(k.toLowerCase())) outHeaders.set(k, v);
    }
    const isSse = (res.headers.get("content-type") ?? "").includes("text/event-stream");

    if (!res.body) {
      finish(res.status, "ok", ZERO_USAGE, false);
      return new Response(null, { status: res.status, headers: outHeaders });
    }

    if (!isSse) {
      const buf = new Uint8Array(await res.arrayBuffer());
      let usage = ZERO_USAGE;
      try {
        usage = extractUsage(provider, JSON.parse(new TextDecoder().decode(buf))) ?? ZERO_USAGE;
      } catch {
        // Not JSON: nothing to count.
      }
      finish(res.status, "ok", usage, false);
      return new Response(buf as unknown as WebBody, { status: res.status, headers: outHeaders });
    }

    // Streaming: pass bytes through untouched, watching usage on the side.
    const tracker = new SseUsageTracker(provider);
    const reader = res.body.getReader();
    const settledBefore = opts.registry.settledTokens(runId);
    const limit = opts.registry.maxTokens(runId);
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            finish(res.status, "ok", tracker.usage, true);
            controller.close();
            return;
          }
          tracker.push(value);
          controller.enqueue(value);
          if (settledBefore + totalTokens(tracker.usage) > limit) {
            const msg = `event: error\ndata: ${JSON.stringify({
              type: "error",
              error: { type: "budget_exceeded", message: "run budget used up" },
            })}\n\n`;
            controller.enqueue(new TextEncoder().encode(msg));
            abort.abort();
            finish(res.status, "cut_budget", tracker.usage, true);
            controller.close();
          }
        } catch (err) {
          finish(res.status, "upstream_error", tracker.usage, true);
          controller.error(err);
        }
      },
      cancel() {
        abort.abort();
        finish(res.status, "client_closed", tracker.usage, true);
      },
    });
    return new Response(stream, { status: res.status, headers: outHeaders });
  };
}
