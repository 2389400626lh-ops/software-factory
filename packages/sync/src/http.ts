/**
 * HTTP/1.1 over a Unix socket, both ends, with `node:http` (Bun and Node both have it). The
 * `unix` transport uses it directly; the `tailnet` listener serves the same handler on the
 * private socket factory-net forwards to.
 */
import {
  request as httpRequest,
  type IncomingMessage,
  type RequestListener,
  type ServerResponse,
} from "node:http";
import type { Result } from "@agentrail/workflow";
import { errorResponse, syncError } from "./codec.ts";
import {
  type InboundPeerRequest,
  type PeerRequest,
  type PeerResponse,
  SYNC_LIMITS,
  type TransportCaller,
  type TransportError,
} from "./contract.ts";

function flatten(headers: IncomingMessage["headers"]): Record<string, string> {
  const flat: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers))
    if (value !== undefined)
      flat[name.toLowerCase()] = Array.isArray(value) ? value.join(", ") : value;
  return flat;
}

/** One request to the HTTP server listening on `socketPath`. Never throws, never retries. */
export function requestOverUnix(
  socketPath: string,
  request: PeerRequest & { timeoutMs: number },
): Promise<Result<PeerResponse, TransportError>> {
  const fail = (code: TransportError["code"], message: string) =>
    ({ ok: false, error: { code, message } }) as const;
  if (request.signal?.aborted)
    return Promise.resolve(fail("aborted", "the request was aborted before it was sent"));
  return new Promise((resolve) => {
    let settled = false;
    const done = (result: Result<PeerResponse, TransportError>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", abort);
      resolve(result);
    };
    const headers: Record<string, string> = { host: "factory-sync", ...request.headers };
    if (request.body !== undefined) headers["content-length"] = String(request.body.byteLength);
    const outgoing = httpRequest(
      { socketPath, method: request.method, path: request.path, headers },
      (incoming) => {
        const chunks: Buffer[] = [];
        incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
        incoming.on("error", (error) =>
          done(fail("unreachable", `the connection broke mid-answer: ${error.message}`)),
        );
        incoming.on("close", () => {
          if (!incoming.complete) done(fail("unreachable", "the connection closed mid-answer"));
        });
        incoming.on("end", () => {
          if (!incoming.complete) return;
          done({
            ok: true,
            value: {
              status: incoming.statusCode ?? 0,
              headers: flatten(incoming.headers),
              body: Buffer.concat(chunks),
            },
          });
        });
      },
    );
    const abort = () => {
      done(fail("aborted", "the request was aborted"));
      outgoing.destroy();
    };
    const timer = setTimeout(() => {
      done(fail("timeout", `no answer from ${socketPath} within ${request.timeoutMs} ms`));
      outgoing.destroy();
    }, request.timeoutMs);
    outgoing.on("error", (error: NodeJS.ErrnoException) => {
      const why = error.code ? `${error.code} ${error.message}` : error.message;
      done(fail("unreachable", `${socketPath}: ${why}`));
    });
    request.signal?.addEventListener("abort", abort, { once: true });
    if (request.body !== undefined) outgoing.write(request.body);
    outgoing.end();
  });
}

function write(res: ServerResponse, response: PeerResponse) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(response.status, {
    ...response.headers,
    "content-length": String(response.body.byteLength),
  });
  res.end(response.body);
}

type RequestHead = Omit<InboundPeerRequest, "body">;
type Admission =
  | PeerResponse
  | { limit: number; receive: (request: InboundPeerRequest) => Promise<PeerResponse> };

const unavailable = () =>
  errorResponse(syncError("unavailable", "this node couldn't answer", { retryAfterMs: 1000 }));

/** Serves HTTP on the owner-only Unix listener within the shared sync limits. */
export function serveHttp(
  handle: (caller: TransportCaller, request: InboundPeerRequest) => Promise<PeerResponse>,
  callerOf: (headers: Record<string, string>) => TransportCaller,
): RequestListener {
  return serve((head, ready) =>
    ready({
      limit: head.method === "PUT" ? SYNC_LIMITS.blobBytes : SYNC_LIMITS.requestBytes,
      receive: (request) => handle(callerOf(head.headers), request),
    }),
  );
}

/** For network-facing listeners: authorize the request head before reading any body. */
export function serveAdmittedHttp(
  admit: (head: RequestHead) => Promise<Admission>,
): RequestListener {
  return serve((head, ready) => void admit(head).then(ready, () => ready(unavailable())), true);
}

function serve(
  prepare: (head: RequestHead, ready: (admission: Admission) => void) => void,
  closeOnRefusal = false,
): RequestListener {
  return (req, res) => {
    const gone = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) gone.abort();
    });
    req.on("error", () => gone.abort());
    const head: RequestHead = {
      method: req.method ?? "GET",
      path: req.url ?? "/",
      headers: flatten(req.headers),
      signal: gone.signal,
    };
    const refuse = (response: PeerResponse) =>
      write(res, { ...response, headers: { ...response.headers, connection: "close" } });

    prepare(head, (admission) => {
      if (gone.signal.aborted) return;
      if ("status" in admission) {
        refuse(admission);
        return;
      }
      const { limit, receive } = admission;
      const chunks: Buffer[] = [];
      let bytes = 0;
      let refused = false;
      const tooLarge = () => {
        refused = true;
        chunks.length = 0;
        const response = errorResponse(syncError("too_large", `the body is over ${limit} bytes`));
        if (closeOnRefusal) refuse(response);
        else write(res, response);
      };
      if (Number(head.headers["content-length"] ?? 0) > limit) {
        tooLarge();
        if (closeOnRefusal) return;
      }
      if (closeOnRefusal && head.headers.expect?.toLowerCase() === "100-continue")
        res.writeContinue();

      req.on("data", (chunk: Buffer) => {
        bytes += chunk.byteLength;
        if (refused) {
          if (!closeOnRefusal && bytes > 2 * limit) req.destroy();
        } else if (bytes > limit) {
          tooLarge();
          if (closeOnRefusal) req.pause();
        } else chunks.push(chunk);
      });
      req.on("end", () => {
        if (refused) return;
        receive({ ...head, body: Buffer.concat(chunks) }).then(
          (response) => write(res, response),
          () => write(res, unavailable()),
        );
      });
    });
  };
}
