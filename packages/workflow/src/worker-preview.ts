import { chmod, rm } from "node:fs/promises";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  request,
  type ServerResponse,
} from "node:http";
import type { Socket } from "node:net";
import { join } from "node:path";
import type { NodeId, TailnetIdentity } from "@agentrail/contracts";
import { isLocalPreviewTarget } from "../../sandbox/src/local.ts";
import { makePreviewDirectory } from "../../sandbox/src/preview.ts";
import type { LeaseGrant, Result, WorkerService } from "./contract.ts";

const remoteAddrHeader = "factory-net-remote-addr";
const ownerCookie = "factory_owner";
const cacheMs = 60_000;
const maxCachedViewers = 512;

export type PreviewMode =
  | { kind: "solo" }
  | {
      kind: "tailnet";
      whois(address: string): Promise<TailnetIdentity | null>;
      expose(port: number, socket: string): Promise<Result<{ url: string }>>;
      unexpose(port: number): Promise<void>;
    };

export type PreviewPublication = {
  url: string;
  /** Reauthorize viewers with open WebSockets after a successful lease renewal. */
  renewed?(): Promise<void>;
  close(): Promise<void>;
};

export type PreviewPublisher = (options: {
  port: number;
  target: URL;
  signal: AbortSignal;
  alive(): boolean;
  viewer(identity: TailnetIdentity): Promise<boolean>;
  /**
   * The lease's heartbeat. A cached admission is used only within one heartbeat of the
   * coordinator's last confirmation that the lease is live (RT4-02); past it the gate asks again.
   * Without it, the cache's own 60 seconds bound the answer.
   */
  heartbeatMs?: number;
  /** Number of completed renewal attempts, including transient failures. */
  renewal?(): number;
}) => Promise<PreviewPublication>;

type GateOptions = Parameters<PreviewPublisher>[0];

const hopHeaders = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

function forwarded(headers: IncomingHttpHeaders, response: boolean, upgrade = false) {
  const out: OutgoingHttpHeaders = { ...headers };
  const nominated =
    headers.connection
      ?.toLowerCase()
      .split(",")
      .map((name) => name.trim()) ?? [];
  for (const name of Object.keys(out)) {
    if (name.startsWith("factory-net-") || hopHeaders.includes(name) || nominated.includes(name))
      delete out[name];
  }
  if (response) {
    if (out["set-cookie"]) {
      const cookies = (headers["set-cookie"] ?? []).filter((line) => !isOwnerCookie(line));
      if (cookies.length) out["set-cookie"] = cookies;
      else delete out["set-cookie"];
    }
    // CSP accepts a list of independently enforced policies.
    const existing = out["content-security-policy"];
    out["content-security-policy"] = existing
      ? `${existing}, frame-ancestors 'none'`
      : "frame-ancestors 'none'";
  } else if (out.cookie) {
    const cookies = String(out.cookie)
      .split(";")
      .filter((line) => !isOwnerCookie(line));
    if (cookies.length) out.cookie = cookies.join(";").trim();
    else delete out.cookie;
  }
  if (upgrade) {
    out.connection = "Upgrade";
    out.upgrade = "websocket";
  }
  return out;
}

function isOwnerCookie(line: string) {
  return line.split("=", 1)[0]?.trim() === ownerCookie;
}

/** Shared with the executor's readiness check. Targets are provider-local origins or sockets. */
export function previewTarget(target: URL) {
  if (
    target.protocol === "unix:" &&
    target.pathname.startsWith("/") &&
    !target.host &&
    !target.search &&
    !target.hash
  ) {
    return { socketPath: decodeURIComponent(target.pathname) };
  }
  if (
    target.protocol === "http:" &&
    target.hostname === "127.0.0.1" &&
    !target.username &&
    !target.password &&
    target.pathname === "/" &&
    !target.search &&
    !target.hash
  ) {
    return { hostname: target.hostname, port: target.port || "80" };
  }
  throw new Error("Preview target must be a worker-local loopback origin or Unix socket");
}

const viewerKey = (identity: TailnetIdentity) => JSON.stringify([identity.id, identity.login]);

function gate(mode: PreviewMode, options: GateOptions, now: () => number) {
  const upstream = previewTarget(options.target);
  const cache = new Map<string, { allowed: boolean; until: number; renewal: number | undefined }>();
  /**
   * When the coordinator last confirmed the lease live: the time it was asked for an answer that
   * admitted a viewer (it admits only under the live lease). ADR-0020 §3 keeps an answer "never
   * past the lease", and the lease can end at the coordinator (a cancel, a reclaim) before the
   * worker's next renewal says so; so a cached admission holds for one heartbeat after the last
   * confirmation at most, and the gate then asks the coordinator again (RT4-02).
   */
  let confirmed = Number.NEGATIVE_INFINITY;
  const heartbeatMs = Math.min(options.heartbeatMs ?? cacheMs, cacheMs);
  let host: string | undefined;
  const live = () => host !== undefined && !options.signal.aborted && options.alive();
  // Solo admission has no viewer identity. Tailnet admission retains the identity for upgrades.
  async function admits(req: IncomingMessage): Promise<boolean | TailnetIdentity> {
    if (!live() || req.headers.host?.toLowerCase() !== host) return false;
    if (mode.kind === "solo") return true;
    // The Unix socket is private and factory-net overwrites this header on its public listener.
    const addr = req.headers[remoteAddrHeader];
    if (typeof addr !== "string" || !addr || addr.includes(",")) return false;
    const identity = await mode.whois(addr);
    if (!identity || !live()) return false;
    const key = viewerKey(identity);
    const cached = cache.get(key);
    const at = now();
    const renewal = options.renewal?.();
    // A refusal may be kept its full time; an admission only while the lease is confirmed.
    if (
      cached &&
      at < cached.until &&
      (!cached.allowed || (cached.renewal === renewal && at < confirmed + heartbeatMs))
    )
      return cached.allowed && live() && identity;
    const allowed = await options.viewer(identity);
    // A reply from before a renewal cannot authorize a viewer after it.
    if (renewal !== options.renewal?.()) return false;
    if (allowed) confirmed = Math.max(confirmed, at);
    if (cache.size >= maxCachedViewers) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(key, { allowed, until: at + cacheMs, renewal });
    return allowed && live() && identity;
  }

  async function serve(req: IncomingMessage, res: ServerResponse) {
    if (!req.url?.startsWith("/") || !(await admits(req))) {
      res.writeHead(403).end();
      return;
    }
    const origin = request(
      {
        ...upstream,
        agent: false,
        method: req.method,
        path: req.url,
        headers: forwarded(req.headers, false),
      },
      (response) => {
        if (res.destroyed) {
          response.destroy();
          return;
        }
        res.writeHead(response.statusCode ?? 502, forwarded(response.headers, true));
        response.on("error", () => res.destroy());
        response.pipe(res);
      },
    );
    origin.on("error", () => {
      if (!res.headersSent) res.writeHead(502).end();
      else res.destroy();
    });
    res.on("close", () => origin.destroy());
    req.on("error", () => origin.destroy());
    req.pipe(origin);
  }

  const server = createServer({ requestTimeout: 30_000, headersTimeout: 10_000 }, (req, res) => {
    void serve(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(403).end();
      else res.destroy();
    });
  });

  const viewers = new Map<string, { identity: TailnetIdentity; sockets: Set<Socket> }>();

  function track(identity: TailnetIdentity, client: Socket) {
    const key = viewerKey(identity);
    const viewer = viewers.get(key) ?? { identity, sockets: new Set<Socket>() };
    viewers.set(key, viewer);
    viewer.sockets.add(client);
    client.once("close", () => {
      viewer.sockets.delete(client);
      if (!viewer.sockets.size) viewers.delete(key);
    });
  }

  async function renewed() {
    await Promise.all(
      Array.from(viewers.values(), async ({ identity, sockets }) => {
        // Only these connections relied on the old admission. New ones check the new generation.
        const previous = [...sockets];
        try {
          if (live() && (await options.viewer(identity))) return;
        } catch {
          // A failed check cannot authorize an open connection.
        }
        for (const socket of previous) socket.destroy();
      }),
    );
  }

  async function upgrade(req: IncomingMessage, client: Socket, head: Buffer) {
    // Node hands the upgraded socket over without an error listener.
    client.on("error", () => client.destroy());
    const generation = options.renewal?.();
    const admitted =
      req.url?.startsWith("/") &&
      req.headers.upgrade?.toLowerCase() === "websocket" &&
      (await admits(req));
    if (!admitted) {
      if (client.writable) client.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    if (!client.writable) return;
    const origin = request({
      ...upstream,
      agent: false,
      method: req.method,
      path: req.url,
      headers: forwarded(req.headers, false, true),
    });
    client.on("close", () => origin.destroy());
    origin.on("error", () => client.destroy());
    origin.on("response", (response) => {
      response.destroy();
      if (client.writable) client.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
    });
    origin.on("upgrade", (response, app, first) => {
      app.on("error", () => client.destroy());
      if (
        !client.writable ||
        !live() ||
        (admitted !== true && generation !== options.renewal?.())
      ) {
        app.destroy();
        client.destroy();
        return;
      }
      if (admitted !== true) track(admitted, client);
      client.on("close", () => app.destroy());
      app.on("close", () => client.destroy());
      const headers = Object.entries(forwarded(response.headers, true, true)).flatMap(
        ([key, value]) =>
          (Array.isArray(value) ? value : [value]).map((item) => `${key}: ${item}\r\n`),
      );
      client.write(`HTTP/1.1 101 Switching Protocols\r\n${headers.join("")}\r\n`);
      if (first.length) client.write(first);
      if (head.length) app.write(head);
      client.pipe(app).pipe(client);
    });
    origin.end();
  }
  server.on("upgrade", (req, socket, head) => {
    void upgrade(req, socket as Socket, head).catch(() => socket.destroy());
  });
  const sockets = new Set<Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  return {
    server,
    renewed,
    enable(url: string) {
      host = new URL(url).host.toLowerCase();
    },
    close() {
      host = undefined;
      for (const socket of sockets) socket.destroy();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export function createPreviewPublisher(config: {
  mode: PreviewMode;
  ports: readonly number[];
  now?: () => number;
}): PreviewPublisher {
  const { mode } = config;
  const used = new Set<number>();
  return async (options) => {
    options.signal.throwIfAborted();
    if (mode.kind !== "solo" && isLocalPreviewTarget(options.target))
      throw new Error("Local sandbox previews are available only in solo mode");
    const proxy = gate(mode, options, config.now ?? (() => performance.now()));
    const dir = mode.kind === "tailnet" ? await makePreviewDirectory() : undefined;
    const socket = dir ? join(dir, "gate.sock") : undefined;
    let published: number | undefined;
    let reserved: number | undefined;
    let closing: Promise<void> | undefined;
    const stop = () => {
      void close().catch(() => {});
    };
    function close() {
      closing ??= (async () => {
        options.signal.removeEventListener("abort", stop);
        try {
          await proxy.close();
          if (published !== undefined && mode.kind === "tailnet") await mode.unexpose(published);
        } finally {
          if (reserved !== undefined) used.delete(reserved);
          if (dir) await rm(dir, { recursive: true, force: true });
        }
      })();
      return closing;
    }
    try {
      const listen = (port: number) =>
        new Promise<void>((resolve, reject) => {
          const server = proxy.server;
          const error = (err: Error) => {
            server.off("listening", listening);
            reject(err);
          };
          const listening = () => {
            server.off("error", error);
            resolve();
          };
          server.once("error", error);
          server.once("listening", listening);
          if (socket) server.listen(socket);
          else server.listen(port, "127.0.0.1");
        });
      if (socket) {
        await listen(0);
        await chmod(socket, 0o600);
      }
      for (const port of config.ports) {
        if (
          used.has(port) ||
          (mode.kind === "solo" && (port === options.port || String(port) === options.target.port))
        )
          continue;
        used.add(port);
        reserved = port;
        options.signal.throwIfAborted();
        let url: string;
        if (mode.kind === "tailnet" && socket) {
          const exposed = await mode.expose(port, socket);
          if (!exposed.ok) {
            used.delete(port);
            reserved = undefined;
            if (exposed.error.code === "conflict") continue;
            throw new Error(exposed.error.message);
          }
          published = port;
          url = exposed.value.url;
        } else {
          try {
            await listen(port);
          } catch (error) {
            used.delete(port);
            reserved = undefined;
            if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") continue;
            throw error;
          }
          url = `http://127.0.0.1:${port}`;
        }
        options.signal.throwIfAborted();
        proxy.enable(url);
        options.signal.addEventListener("abort", stop, { once: true });
        return { url, close, renewed: proxy.renewed };
      }
      throw new Error("No free port in the worker preview range");
    } catch (error) {
      await close();
      throw error;
    }
  };
}

/** The host-side lifetime of one attempt's published preview. */
export function attemptPreview(options: {
  publish: PreviewPublisher;
  service: WorkerService;
  worker: NodeId;
  lease: LeaseGrant;
  signal: AbortSignal;
  alive(): boolean;
  renewal?(): number;
  onError(error: unknown): void;
}) {
  const { service, worker, lease, alive, onError } = options;
  const { fence, leaseId } = lease;
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, options.signal]);
  let opening: Promise<Result<{ url: string }>> | undefined;
  let publication: PreviewPublication | undefined;
  let closingPublication: Promise<void> | undefined;
  let closed = false;
  let previewId: string | undefined;
  let failureReported = false;

  async function close() {
    closed = true;
    abort.abort();
    // If publication is still waiting for the coordinator, stop serving immediately.
    closingPublication ??= publication?.close();
    await closingPublication;
  }

  async function reportFailure(port: number, detail: string) {
    const id = `pv:${leaseId}:${port}`;
    if (failureReported || !alive() || !service.previewClosed) return;
    failureReported = true;
    try {
      const result = await service.previewClosed(worker, fence, { previewId: id, detail });
      if (!result.ok && result.error.code !== "stale_fence") onError(result.error);
    } catch (error) {
      onError(error);
    }
  }

  async function open(port: number, target: URL): Promise<Result<{ url: string }>> {
    const id = `pv:${leaseId}:${port}`;
    try {
      if (!service.previewOpened || closed || !alive())
        throw new Error("Preview lease is not live");
      publication = await options.publish({
        port,
        target,
        signal,
        heartbeatMs: lease.heartbeatMs,
        ...(options.renewal ? { renewal: options.renewal } : {}),
        alive: () => !closed && previewId !== undefined && alive(),
        async viewer(identity) {
          if (!service.previewViewer) return false;
          const answer = await service.previewViewer(worker, fence, { previewId: id, identity });
          return answer.ok && answer.value.allowed;
        },
      });
      if (closed || !alive()) throw new Error("Preview lease is not live");
      const opened = await service.previewOpened(worker, fence, { port, url: publication.url });
      if (!opened.ok) throw new Error(opened.error.message);
      if (opened.value.previewId !== id) throw new Error("Preview id differs from the lease's id");
      if (closed || !alive()) throw new Error("Preview lease is not live");
      previewId = id;
      return { ok: true, value: { url: publication.url } };
    } catch {
      const message = "The worker could not publish this preview.";
      // On a lost open receipt, close the same deterministic preview id.
      const shouldReport = !closed;
      await close().catch(onError);
      if (shouldReport) await reportFailure(port, message);
      return { ok: false, error: { code: "preview_unavailable", message } };
    }
  }

  return {
    renewed() {
      if (!closed) void publication?.renewed?.().catch(onError);
    },
    preview(port: number, target: URL) {
      opening ??= open(port, target);
      return opening;
    },
    async previewFailed(port: number, detail: string) {
      await close().catch(onError);
      // An app can die while its open report is still being recorded.
      await opening;
      await reportFailure(port, detail);
    },
    close,
  };
}
