import { type RawResponse, send } from "./transport.ts";
import {
  ERROR_HEADER,
  type ExposeRequest,
  type Exposure,
  type NetError,
  REMOTE_ADDR_HEADER,
  type Result,
  type Status,
  type WhoIs,
} from "./types.ts";

export interface NetClientOptions {
  /** factory-net's API socket, e.g. `<state-dir>/factory-net.sock`. */
  socketPath: string;
  /** Per-request timeout. Default 10 s. */
  timeoutMs?: number;
}

export interface ProxyInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
}

/** A response from a tailnet peer, relayed through factory-net. */
export interface ProxyResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
  text(): string;
}

export interface WaitOptions {
  timeoutMs?: number;
  intervalMs?: number;
}

export interface NetClient {
  status(): Promise<Result<Status>>;
  /** Who owns a tailnet address. Pass `ip` or `ip:port`. */
  whois(addr: string): Promise<Result<WhoIs>>;
  listExposed(): Promise<Result<Exposure[]>>;
  /** Serve a local HTTP server on a tailnet port. */
  expose(req: ExposeRequest): Promise<Result<Exposure>>;
  unexpose(port: number): Promise<Result<void>>;
  /**
   * Call a tailnet peer through this node, e.g. `http://worker-1/runs`.
   * The host is a MagicDNS name, short hostname or tailnet IP. Any HTTP
   * status the peer returns is `ok: true`; `ok: false` means factory-net
   * could not deliver the request (policy, offline peer, bad target).
   */
  fetch(url: string, init?: ProxyInit): Promise<Result<ProxyResponse>>;
  /** Poll /status until the node is on the tailnet. */
  waitForRunning(opts?: WaitOptions): Promise<Result<Status>>;
}

const decoder = new TextDecoder();

export function createNetClient(opts: NetClientOptions): NetClient {
  const timeoutMs = opts.timeoutMs ?? 10_000;

  async function call(method: string, path: string, body?: string): Promise<Result<RawResponse>> {
    const r = await send({
      socketPath: opts.socketPath,
      method,
      path,
      timeoutMs,
      ...(body === undefined ? {} : { body, headers: { "content-type": "application/json" } }),
    });
    if (!r.ok) return r;
    if (r.value.status >= 400) return { ok: false, error: apiError(r.value) };
    return r;
  }

  async function json<T>(
    method: string,
    path: string,
    check: (v: unknown) => v is T,
    body?: string,
  ): Promise<Result<T>> {
    const r = await call(method, path, body);
    if (!r.ok) return r;
    let v: unknown;
    try {
      v = JSON.parse(decoder.decode(r.value.body));
    } catch {
      return badResponse(path, "body is not JSON", r.value.status);
    }
    if (!check(v)) return badResponse(path, "unexpected shape", r.value.status);
    return { ok: true, value: v };
  }

  const client: NetClient = {
    status: () => json("GET", "/status", isStatus),

    whois: (addr) => json("GET", `/whois?addr=${encodeURIComponent(addr)}`, isWhoIs),

    listExposed: () =>
      json("GET", "/expose", (v): v is Exposure[] => Array.isArray(v) && v.every(isExposure)),

    expose: (req) => json("POST", "/expose", isExposure, JSON.stringify(req)),

    async unexpose(port) {
      const r = await call("DELETE", `/expose/${port}`);
      return r.ok ? { ok: true, value: undefined } : r;
    },

    async fetch(url, init = {}) {
      let u: URL;
      try {
        u = new URL(url);
      } catch {
        return { ok: false, error: { code: "bad_request", message: `invalid URL: ${url}` } };
      }
      if (u.protocol !== "http:" && u.protocol !== "https:") {
        return { ok: false, error: { code: "bad_request", message: `want http or https: ${url}` } };
      }
      const scheme = u.protocol.slice(0, -1);
      const path = `/proxy/${scheme}/${u.host}${u.pathname}${u.search}`;
      const r = await send({
        socketPath: opts.socketPath,
        method: init.method ?? "GET",
        path,
        timeoutMs,
        ...(init.headers === undefined ? {} : { headers: init.headers }),
        ...(init.body === undefined ? {} : { body: init.body }),
      });
      if (!r.ok) return r;
      // factory-net marks its own errors; anything else came from the peer.
      if (r.value.headers[ERROR_HEADER] !== undefined) {
        return { ok: false, error: apiError(r.value) };
      }
      const { status, headers, body } = r.value;
      return { ok: true, value: { status, headers, body, text: () => decoder.decode(body) } };
    },

    async waitForRunning({ timeoutMs: total = 30_000, intervalMs = 200 } = {}) {
      const deadline = Date.now() + total;
      let last: Result<Status> | undefined;
      while (Date.now() < deadline) {
        last = await client.status();
        if (last.ok && last.value.backendState === "Running") return last;
        await new Promise((r) => setTimeout(r, intervalMs));
      }
      const state = last?.ok ? last.value.backendState : last?.error.message;
      return {
        ok: false,
        error: { code: "timeout", message: `node not Running after ${total} ms (last: ${state})` },
      };
    },
  };
  return client;
}

/**
 * The caller's tailnet `ip:port` on a request factory-net forwarded to an
 * exposed server. Pass it to `whois`. Undefined if the request did not come
 * through factory-net. Accepts Fetch `Headers` or Node's header object.
 */
export function callerAddress(
  headers: Headers | Record<string, string | string[] | undefined>,
): string | undefined {
  const v =
    typeof (headers as Headers).get === "function"
      ? (headers as Headers).get(REMOTE_ADDR_HEADER)
      : (headers as Record<string, string | string[] | undefined>)[REMOTE_ADDR_HEADER];
  if (Array.isArray(v)) return undefined; // forwarded requests carry exactly one
  return v ?? undefined;
}

function apiError(res: RawResponse): NetError {
  try {
    const v = JSON.parse(decoder.decode(res.body)) as {
      error?: { code?: unknown; message?: unknown };
    };
    if (typeof v.error?.code === "string" && typeof v.error.message === "string") {
      return { code: v.error.code, message: v.error.message, status: res.status };
    }
  } catch {
    // fall through
  }
  return {
    code: "bad_response",
    message: `HTTP ${res.status} without an error body`,
    status: res.status,
  };
}

function badResponse<T>(path: string, why: string, status: number): Result<T> {
  return { ok: false, error: { code: "bad_response", message: `${path}: ${why}`, status } };
}

// Shape checks at the edge. They check what callers rely on, not every field.

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === "string");
}

function isNode(v: unknown): boolean {
  return (
    isObject(v) &&
    typeof v.id === "string" &&
    typeof v.dnsName === "string" &&
    typeof v.hostName === "string" &&
    isStringArray(v.tailscaleIPs) &&
    isStringArray(v.tags) &&
    typeof v.online === "boolean"
  );
}

function isExposure(v: unknown): v is Exposure {
  return (
    isObject(v) &&
    typeof v.port === "number" &&
    typeof v.target === "string" &&
    (v.tls === "none" || v.tls === "tailnet-cert")
  );
}

export function isStatus(v: unknown): v is Status {
  return (
    isObject(v) &&
    typeof v.backendState === "string" &&
    typeof v.version === "string" &&
    typeof v.tailscaleVersion === "string" &&
    typeof v.controlURL === "string" &&
    (v.self === undefined || isNode(v.self)) &&
    Array.isArray(v.peers) &&
    v.peers.every(isNode) &&
    isStringArray(v.certDomains) &&
    isStringArray(v.health) &&
    Array.isArray(v.exposed) &&
    v.exposed.every(isExposure)
  );
}

export function isWhoIs(v: unknown): v is WhoIs {
  if (!isObject(v) || !isObject(v.node) || !isObject(v.capMap) || !isStringArray(v.tags)) {
    return false;
  }
  const n = v.node;
  if (typeof n.id !== "string" || typeof n.name !== "string" || !isStringArray(n.tailscaleIPs)) {
    return false;
  }
  if (!Object.values(v.capMap).every(Array.isArray)) return false;
  if (v.kind === "tagged") return v.user === null && v.tags.length > 0;
  if (v.kind === "user") {
    const u = v.user;
    return (
      isObject(u) &&
      typeof u.loginName === "string" &&
      typeof u.id === "string" &&
      v.tags.length === 0
    );
  }
  return false;
}
