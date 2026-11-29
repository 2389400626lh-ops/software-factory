import type { InboundDelivery } from "@agentrail/intake";
import { readBytes } from "@agentrail/server/body";
import { generateRelayKeys, signedHeaders } from "./signing.ts";
import { type MissingRange, pageSize } from "./storage.ts";

export type RelayLoss = MissingRange & { endpointId: string; sourceId: string };
type FetchRelay = (req: Request) => Promise<Response> | Response;
export interface RelayConnection {
  origin: string;
  fetch?: FetchRelay;
  now?: () => number;
}
export interface RelayEndpoint {
  endpointId: string;
  sourceId: string;
  privateKey: string;
}
async function send(
  conn: RelayConnection,
  url: URL,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
) {
  if (
    url.protocol !== "https:" &&
    !(
      url.protocol === "http:" &&
      (url.hostname === "localhost" ||
        url.hostname === "[::1]" ||
        /^127(?:\.\d{1,3}){3}$/.test(url.hostname))
    )
  )
    throw Error("Relay requires HTTPS outside loopback");
  const response = await (conn.fetch ?? fetch)(
    new Request(url.href, { ...init, redirect: "error" }),
  );
  if (!response.ok) {
    await response.body?.cancel();
    throw Error(`Relay returned HTTP ${response.status}`);
  }
  return response;
}
async function boundedJson(response: Response, limit: number) {
  const bytes = await readBytes(response, limit);
  if (!bytes) throw Error("Relay response too large");
  return JSON.parse(bytes.toString("utf8"));
}
export async function registerEndpoint(
  conn: RelayConnection,
  sourceId: string,
  accountToken: string,
) {
  const { publicKey, privateKey } = generateRelayKeys();
  const response = await send(conn, new URL("/v1/endpoints", conn.origin), {
    method: "POST",
    headers: { authorization: `Bearer ${accountToken}`, "content-type": "application/json" },
    body: JSON.stringify({ publicKey }),
  });
  const { endpointId, url } = (await boundedJson(response, 4096)) as Record<string, unknown>;
  if (
    typeof endpointId !== "string" ||
    !/^[0-9a-f]{32}$/.test(endpointId) ||
    typeof url !== "string"
  )
    throw Error("Invalid relay registration");
  return { endpoint: { sourceId, endpointId, privateKey }, url };
}
export function relayClient(conn: RelayConnection, endpoint: RelayEndpoint) {
  const { endpointId, privateKey, sourceId } = endpoint;
  if (!/^[0-9a-f]{32}$/.test(endpointId)) throw Error("Invalid relay endpoint id");
  function request(method: string, path: string, body?: string, signal?: AbortSignal) {
    const url = new URL(`/v1/endpoints/${endpointId}/${path}`, conn.origin);
    const headers = signedHeaders(
      method,
      url,
      Buffer.from(body ?? ""),
      endpointId,
      privateKey,
      conn.now?.(),
    );
    return send(conn, url, {
      method,
      headers,
      ...(body === undefined ? {} : { body }),
      ...(signal ? { signal } : {}),
    });
  }
  async function pull(after: number, waitMs = 0, signal?: AbortSignal) {
    const response = await request(
      "GET",
      `deliveries?after=${after}&waitMs=${waitMs}`,
      undefined,
      signal,
    );
    // Up to sixteen 1 MiB bodies, base64 encoded, plus headers and JSON framing.
    const page = (await boundedJson(response, 24 * 1024 * 1024)) as Record<string, unknown>;
    if (
      !Array.isArray(page?.deliveries) ||
      page.deliveries.length > pageSize ||
      typeof page.head !== "number" ||
      !Number.isSafeInteger(page.head) ||
      page.head < 0 ||
      typeof page.dropped !== "number" ||
      !Number.isSafeInteger(page.dropped) ||
      page.dropped < 0
    )
      throw Error("Invalid relay page");
    if (after > page.head) throw Error("Coordinator cursor is ahead of relay head");
    const head = page.head;
    const deliveries: { seq: number; delivery: InboundDelivery }[] = page.deliveries.map(
      (d: Record<string, unknown>) => {
        if (
          typeof d?.seq !== "number" ||
          !Number.isSafeInteger(d.seq) ||
          d.seq < 1 ||
          d.seq > head ||
          typeof d.receivedAt !== "number" ||
          !Number.isSafeInteger(d.receivedAt) ||
          typeof d.body !== "string" ||
          !d.headers ||
          typeof d.headers !== "object" ||
          Array.isArray(d.headers) ||
          !Object.values(d.headers).every((v) => typeof v === "string")
        )
          throw Error("Invalid relay delivery");
        const body = Buffer.from(d.body, "base64");
        if (body.toString("base64") !== d.body) throw Error("Invalid relay body");
        return {
          seq: d.seq,
          delivery: {
            transport: "relay",
            sourceId,
            receivedAt: d.receivedAt,
            headers: d.headers as Record<string, string>,
            body,
          },
        };
      },
    );
    if (!Array.isArray(page.missing)) throw Error("Invalid relay loss ranges");
    const missing: MissingRange[] = [];
    let last = after;
    for (const range of page.missing) {
      if (
        !Number.isSafeInteger(range?.from) ||
        !Number.isSafeInteger(range.through) ||
        range.from <= last ||
        range.through > head ||
        range.through < range.from ||
        deliveries.some((d) => d.seq >= range.from && d.seq <= range.through)
      )
        throw Error("Invalid relay loss range");
      missing.push({ from: range.from, through: range.through });
      last = range.through;
    }
    return { deliveries, dropped: page.dropped, missing };
  }
  /** Retry an ack using the coordinator's durable contiguous cursor, including after a restart. */
  async function ack(through: number) {
    if (!Number.isSafeInteger(through) || through < 0) throw Error("Invalid committed cursor");
    await request("POST", "ack", JSON.stringify({ through }));
  }
  return {
    ack,
    pull,
    /** 'after' is the coordinator's durable contiguous cursor. The handler must commit intake
     * (including rejections), matched work and its cursor through seq before returning true. */
    async process(
      after: number,
      commit: (delivery: InboundDelivery, seq: number) => Promise<boolean>,
      options: {
        waitMs?: number;
        signal?: AbortSignal;
        /** Record this relay loss and its cursor durably before returning true. */
        commitLoss?: (loss: RelayLoss) => Promise<boolean>;
      } = {},
    ) {
      const { deliveries, dropped, missing } = await pull(after, options.waitMs, options.signal);
      let through = after;
      let gap: number | undefined;
      const losses = missing.values();
      let loss = losses.next().value;
      for (let i = 0; i < deliveries.length || loss; ) {
        const row = deliveries[i];
        if (loss && (!row || loss.from < row.seq)) {
          if (loss.from !== through + 1 || !options.commitLoss) {
            gap = through + 1;
            break;
          }
          if (!(await options.commitLoss({ ...loss, sourceId, endpointId }))) break;
          through = loss.through;
          loss = losses.next().value;
        } else if (row) {
          if (row.seq !== through + 1) {
            gap = through + 1;
            break;
          }
          if (!(await commit(row.delivery, row.seq))) break;
          through = row.seq;
          i++;
        }
      }
      // A thrown handler leaves the entire batch available for idempotent retry.
      if (through > after) await ack(through);
      return { through, dropped, gap };
    },
  };
}
