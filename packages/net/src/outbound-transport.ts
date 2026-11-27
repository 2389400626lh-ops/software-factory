import { lookup } from "node:dns/promises";
import type { ClientRequest, IncomingMessage } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { allowedOutboundUrl } from "./outbound.ts";

export type OutboundTransport = (url: URL, init: RequestInit) => Promise<Response>;

type Options = {
  lookup?: (name: string) => Promise<readonly { address: string }[]>;
  request?: (
    options: RequestOptions,
    respond: (incoming: IncomingMessage) => void,
  ) => ClientRequest;
};

async function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
      }),
    ]);
  } finally {
    if (abort) signal.removeEventListener("abort", abort);
  }
}

async function destination(
  url: URL,
  resolve: NonNullable<Options["lookup"]>,
  signal: AbortSignal,
): Promise<{ address: string; servername: string }> {
  if (!allowedOutboundUrl(url)) throw new Error("Outbound destination refused");
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(hostname)) return { address: hostname, servername: "" };

  const answers = await abortable(resolve(hostname), signal);
  const first = answers[0];
  if (
    !first ||
    answers.some(({ address }) => {
      const family = isIP(address);
      if (!family || address.includes("%")) return true;
      const literal = family === 6 ? `[${address}]` : address;
      return !allowedOutboundUrl(new URL(`https://${literal}`));
    })
  )
    throw new Error("Outbound destination refused");
  return { address: first.address, servername: hostname.replace(/\.$/, "") };
}

/** One direct HTTPS request. Redirects are never followed, and sockets are never reused. */
export function createOutboundTransport(options: Options = {}): OutboundTransport {
  const resolve = options.lookup ?? ((name) => lookup(name, { all: true }));
  const request = options.request ?? httpsRequest;
  return async (input, init) => {
    const url = new URL(input);
    const timeout = AbortSignal.timeout(15_000);
    const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    signal.throwIfAborted();
    const peer = await destination(url, resolve, signal);
    signal.throwIfAborted();

    const requestInit = { ...init, signal, duplex: "half" as const };
    const outgoing = new Request(url.href, requestInit);
    outgoing.headers.set("host", url.host);
    outgoing.headers.set("connection", "close");
    outgoing.headers.set("accept-encoding", "identity");
    outgoing.headers.delete("proxy-authorization");
    const headers = Object.fromEntries(outgoing.headers);
    return new Promise<Response>((resolve, reject) => {
      const client = request(
        {
          hostname: peer.address,
          servername: peer.servername,
          port: url.port || 443,
          path: url.pathname + url.search,
          method: outgoing.method,
          headers,
          agent: false,
          signal,
          rejectUnauthorized: true,
        },
        (incoming) => {
          try {
            const status = incoming.statusCode ?? 0;
            if (init.redirect === "error" && [301, 302, 303, 307, 308].includes(status))
              throw new Error("Outbound redirect refused");
            const responseHeaders = new Headers();
            for (const [name, values] of Object.entries(incoming.headers)) {
              const all = Array.isArray(values) ? values : values === undefined ? [] : [values];
              for (const value of all) responseHeaders.append(name, value);
            }
            const noBody = outgoing.method === "HEAD" || [204, 205, 304].includes(status);
            if (noBody) incoming.resume();
            const body = noBody ? null : (Readable.toWeb(incoming) as ReadableStream<Uint8Array>);
            resolve(new Response(body, { status, headers: responseHeaders }));
          } catch (error) {
            incoming.destroy();
            reject(error);
          }
        },
      );
      client.once("error", reject);
      client.once("upgrade", (_response, socket) => {
        socket.destroy();
        reject(new Error("Outbound protocol upgrade refused"));
      });
      if (outgoing.body) {
        const body = Readable.fromWeb(outgoing.body);
        body.once("error", (error) => client.destroy(error));
        client.once("close", () => body.destroy());
        body.pipe(client);
      } else client.end();
    });
  };
}

export const outboundTransport = createOutboundTransport();
