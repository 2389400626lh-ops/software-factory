import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export type FetchHandler = (request: Request) => Promise<Response> | Response;

export interface ServeOptions {
  readonly port: number;
  /** Defaults to loopback. Pass `0.0.0.0` only inside a container. */
  readonly host?: string;
  /** Requests with a larger body are refused with 413. Defaults to 1 MiB. */
  readonly maxBodyBytes?: number;
}

export interface RunningServer {
  readonly port: number;
  close(): Promise<void>;
}

/**
 * Serves a fetch-style handler over `node:http`, which Bun and Node both
 * provide. Keeping handlers as `Request -> Response` functions is what lets
 * the unit tests drive them with no socket at all.
 */
export function serve(handler: FetchHandler, options: ServeOptions): Promise<RunningServer> {
  const host = options.host ?? "127.0.0.1";
  const maxBodyBytes = options.maxBodyBytes ?? 1024 * 1024;
  const server: Server = createServer((incoming, outgoing) => {
    void respond(handler, incoming, outgoing, maxBodyBytes);
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, host, () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : options.port;
      resolve({
        port,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections();
          }),
      });
    });
  });
}

async function respond(
  handler: FetchHandler,
  incoming: IncomingMessage,
  outgoing: ServerResponse,
  maxBodyBytes: number,
): Promise<void> {
  try {
    const method = incoming.method ?? "GET";
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers)) {
      if (typeof value === "string") headers.set(name, value);
      else if (value !== undefined) for (const item of value) headers.append(name, item);
    }
    let body: Uint8Array | undefined;
    if (method !== "GET" && method !== "HEAD") {
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of incoming as AsyncIterable<Uint8Array>) {
        size += chunk.byteLength;
        if (size > maxBodyBytes) {
          outgoing.writeHead(413, { connection: "close" }).end();
          return;
        }
        chunks.push(chunk);
      }
      body = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        body.set(chunk, offset);
        offset += chunk.byteLength;
      }
    }
    const url = `http://${incoming.headers.host ?? "localhost"}${incoming.url ?? "/"}`;
    const response = await handler(
      new Request(url, { method, headers, ...(body === undefined ? {} : { body }) }),
    );
    const responseHeaders: Record<string, string> = {};
    response.headers.forEach((value, name) => {
      responseHeaders[name] = value;
    });
    outgoing.writeHead(response.status, responseHeaders);
    if (response.body === null) {
      outgoing.end();
      return;
    }
    // Stream the body through: MCP's streamable HTTP may answer with SSE.
    const reader = response.body.getReader();
    outgoing.on("close", () => void reader.cancel().catch(() => undefined));
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      outgoing.write(value);
    }
    outgoing.end();
  } catch {
    if (!outgoing.headersSent) outgoing.writeHead(500, { "content-type": "application/json" });
    outgoing.end(outgoing.writableEnded ? undefined : '{"error":"server_error"}');
  }
}
