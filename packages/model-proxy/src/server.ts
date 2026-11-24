import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";

export interface RunningProxy {
  server: Server;
  /** For example `http://127.0.0.1:55610`. */
  url: string;
  port: number;
  close: () => Promise<void>;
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
  const server = createServer((req, res) => {
    req.socket.setNoDelay(true);
    const origin = `http://${hostname}`;
    handler(toRequest(req, origin))
      .then((response) => writeResponse(res, response))
      .catch(() => {
        if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
        res.end('{"type":"error","error":{"type":"api_error","message":"proxy error"}}');
      });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, hostname, () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  return {
    server,
    url: `http://${hostname}:${port}`,
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
