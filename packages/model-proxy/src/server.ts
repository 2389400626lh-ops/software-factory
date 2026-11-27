import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";

export interface RunningProxy {
  server: Server;
  /** For example `http://127.0.0.1:55610`. */
  url: string;
  port: number;
  /**
   * Starts stopping: no new connection, and a new request on an open one is answered 503 at
   * once. Resolves once the requests already in flight have finished, or after `ms`, whichever
   * is first; true if none is left.
   */
  drain: (ms: number) => Promise<boolean>;
  /**
   * Stops (after `drain(drainMs)`, by default 0): every connection left is cut, and a response
   * cut short settles as the handler settles a dropped client's.
   */
  close: (opts?: { drainMs?: number }) => Promise<void>;
}

function toRequest(req: IncomingMessage, origin: string): Request {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) for (const x of v) headers.append(k, x);
    else headers.set(k, v);
  }
  const method = req.method ?? "GET";
  const hasBody = method !== "GET" && method !== "HEAD";
  const init: RequestInit & { duplex?: "half" } = { method, headers };
  if (hasBody) {
    init.body = Readable.toWeb(req) as unknown as NonNullable<RequestInit["body"]>;
    init.duplex = "half";
  }
  const ac = new AbortController();
  abortOnClientDrop(req, ac);
  init.signal = ac.signal;
  return new Request(new URL(req.url ?? "/", origin).href, init);
}

function abortOnClientDrop(req: IncomingMessage, ac: AbortController): void {
  // `aborted` fires when the client drops the connection before the request finished.
  req.on("aborted", () => ac.abort());
}

async function writeResponse(res: ServerResponse, response: Response): Promise<void> {
  const headers: Record<string, string> = {};
  response.headers.forEach((v, k) => {
    headers[k] = v;
  });
  res.writeHead(response.status, headers);
  res.flushHeaders();
  if (!response.body) {
    res.end();
    return;
  }
  const reader = response.body.getReader();
  let clientGone = false;
  const gone = (): void => {
    if (clientGone) return;
    clientGone = true;
    void reader.cancel().catch(() => {});
  };
  // Bun does not emit `close` on the response when the client drops, but it does on the socket.
  res.on("close", gone);
  res.socket?.on("close", gone);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || clientGone) break;
      if (!res.write(value)) {
        await new Promise<void>((resolve) => {
          res.once("drain", resolve);
          res.once("close", resolve);
          res.socket?.once("close", resolve);
        });
      }
    }
  } catch {
    // The stream failed after headers went out; the best we can do is close the socket.
  }
  res.end();
}

/**
 * Listens on loopback by default. Works on Node and on Bun, because both implement `node:http`.
 * Pass `port: 0` to pick a free port.
 */
export async function serveProxy(
  handler: (req: Request) => Promise<Response>,
  opts: { port: number; hostname?: string },
): Promise<RunningProxy> {
  const hostname = opts.hostname ?? "127.0.0.1";
  let stopping = false;
  /** Requests in flight: from their arrival until their response has been written or cut. */
  let open = 0;
  let drained: (() => void) | undefined;
  const server = createServer((req, res) => {
    if (stopping) {
      res.writeHead(503, { "content-type": "application/json", connection: "close" });
      res.end('{"type":"error","error":{"type":"api_error","message":"the proxy is stopping"}}');
      return;
    }
    open += 1;
    req.socket.setNoDelay(true);
    const origin = `http://${hostname}`;
    handler(toRequest(req, origin))
      .then((response) => writeResponse(res, response))
      .catch(() => {
        if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
        res.end('{"type":"error","error":{"type":"api_error","message":"proxy error"}}');
      })
      .finally(() => {
        open -= 1;
        if (open === 0) drained?.();
      });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, hostname, () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  let closed: Promise<void> | undefined;
  /** Stops listening, and lets idle connections go: resolves once every connection has. */
  const stop = () => {
    stopping = true;
    closed ??= new Promise<void>((resolve) => server.close(() => resolve()));
    if (typeof server.closeIdleConnections === "function") server.closeIdleConnections();
    return closed;
  };
  async function drain(ms: number) {
    stop();
    if (open > 0 && ms > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        new Promise<void>((resolve) => {
          drained = resolve;
        }),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, ms);
        }),
      ]);
      clearTimeout(timer);
    }
    return open === 0;
  }
  return {
    server,
    url: `http://${hostname}:${port}`,
    port,
    drain,
    async close({ drainMs = 0 } = {}) {
      await drain(drainMs);
      server.closeAllConnections();
      await stop();
    },
  };
}
