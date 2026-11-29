import { createOutboundTransport, type OutboundTransport } from "@agentrail/net/outbound-transport";

/** These options belong to the service constructor, never to customer-supplied configuration. */
export interface TransportOptions {
  testLoopback?: boolean;
  fetch?: OutboundTransport;
  lookup?: (name: string) => Promise<readonly { address: string }[]>;
}

export function endpointTransport(
  endpoint: string,
  approvedHost: string,
  options: TransportOptions,
) {
  const url = new URL(endpoint);
  const loopback =
    options.testLoopback === true && url.protocol === "http:" && url.hostname === "127.0.0.1";
  if (
    !/^(?:http|https):\/\/[a-z0-9.-]+(?::\d+)?\/?$/.test(endpoint) ||
    (!loopback && (url.protocol !== "https:" || url.port || url.hostname !== approvedHost))
  ) {
    throw new Error("Unapproved provider endpoint");
  }
  if (options.fetch && !loopback)
    throw new Error("Injected fetch requires a test loopback endpoint");
  const send = loopback
    ? (options.fetch ?? fetch)
    : createOutboundTransport(options.lookup ? { lookup: options.lookup } : {});
  return async (target: URL, init: RequestInit) => {
    if (target.origin !== url.origin) throw new Error("Unapproved origin");
    const res = await send(target, { ...init, redirect: "manual" });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel();
      throw new Error("Provider redirect refused");
    }
    return res;
  };
}

export function awsHost(service: string, region: string) {
  if (!/^[a-z]{2}(?:-[a-z0-9]+)+-\d+$/.test(region)) throw new Error("Invalid AWS region");
  return `${service}.${region}.amazonaws.com`;
}

/** Enforce the limit even when Content-Length is absent or inaccurate. */
export async function readBounded(res: Response, limit: number) {
  const reader = res.body?.getReader();
  const chunks: Uint8Array[] = [];
  const length = res.headers.get("content-length");
  let size = 0;
  try {
    if (length !== null && (!/^\d+$/.test(length) || Number(length) > limit))
      throw new Error("Invalid provider content length");
    if (reader) {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.length;
        if (size > limit) throw new Error("Provider response exceeds limit");
        chunks.push(chunk.value);
      }
    }
    if (length !== null && Number(length) !== size) throw new Error("Incomplete provider response");
    return Buffer.concat(chunks, size);
  } finally {
    await reader?.cancel();
  }
}
