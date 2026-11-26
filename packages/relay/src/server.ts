import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Hono } from "hono";
import { authenticate, publicEd25519 } from "./signing.ts";
import type { RelayStore } from "./storage.ts";

const mib = 1024 * 1024;
async function readBytes(req: Request, limit: number) {
  if (Number(req.headers.get("content-length")) > limit) return;
  const reader = req.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > limit) {
        void reader.cancel().catch(() => {});
        return;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}
function json(bytes: Uint8Array) {
  try {
    return JSON.parse(Buffer.from(bytes).toString());
  } catch {
    return null;
  }
}
function providerHeaders(h: Headers) {
  const skip = new Set([
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    ...(h.get("connection") ?? "")
      .toLowerCase()
      .split(",")
      .map((x) => x.trim()),
  ]);
  return Object.fromEntries(
    Array.from(h)
      .filter(([key]) => !skip.has(key.toLowerCase()))
      .map(([key, value]) => [key.toLowerCase(), value]),
  );
}
function uint(s: string) {
  return /^(0|[1-9]\d*)$/.test(s) && Number.isSafeInteger(Number(s));
}
export interface RelayOptions {
  store: RelayStore;
  publicOrigin: string;
  accountToken: string;
  now?: () => number;
  requestsPerMinute?: number;
}
export function createRelayApp(options: RelayOptions) {
  const { store, accountToken } = options,
    now = options.now ?? Date.now;
  const origin = new URL(options.publicOrigin).origin;
  const rate = options.requestsPerMinute ?? 120;
  if (!accountToken.trim() || !Number.isSafeInteger(rate) || rate < 1)
    throw Error("Invalid relay configuration");
  const digest = (s: string) => createHash("sha256").update(s).digest();
  const expected = digest(`Bearer ${accountToken}`);
  const counters = new Map<string, { until: number; count: number }>();
  const app = new Hono();
  app.post("/v1/endpoints", async (c) => {
    if (!timingSafeEqual(expected, digest(c.req.header("authorization") ?? "")))
      return c.body(null, 401);
    const body = await readBytes(c.req.raw, 4096);
    if (!body) return c.body(null, 413);
    const key = publicEd25519(json(body)?.publicKey);
    if (!key) return c.body(null, 400);
    const id = randomBytes(16).toString("hex");
    store.register(id, key);
    return c.json({ endpointId: id, url: `${origin}/h/${id}` }, 201);
  });
  app.post("/h/:id", async (c) => {
    const id = c.req.param("id");
    if (!store.key(id)) return c.body(null, 404);
    const t = now();
    let counter = counters.get(id);
    if (!counter || counter.until <= t) {
      counter = { until: t + 60000, count: 0 };
      counters.set(id, counter);
    }
    if (++counter.count > rate) return c.body(null, 429);
    const body = await readBytes(c.req.raw, mib);
    if (!body) return c.body(null, 413);
    store.append(id, { receivedAt: now(), headers: providerHeaders(c.req.raw.headers), body });
    return c.body(null, 200);
  });
  app.on(["GET", "POST"], "/v1/endpoints/:id/:op", async (c) => {
    const req = c.req.raw,
      id = c.req.param("id"),
      op = c.req.param("op");
    const pull = req.method === "GET" && op === "deliveries";
    if (!pull && !(req.method === "POST" && op === "ack")) return c.body(null, 404);
    const key = store.key(id);
    if (!key) return c.body(null, 404);
    const body = await readBytes(req, 4096);
    if (!body) return c.body(null, 413);
    if (!authenticate(req, id, key, body, now(), store.claimNonce.bind(store)))
      return c.body(null, 401);
    if (!pull) {
      const through = json(body)?.through;
      if (!Number.isSafeInteger(through) || through < 0) return c.body(null, 400);
      store.ack(id, through);
      return c.body(null, 204);
    }
    const params = new URL(req.url).searchParams;
    const after = params.get("after") ?? "0",
      wait = params.get("waitMs") ?? "0";
    if (!uint(after) || !uint(wait) || Number(wait) > 30000) return c.body(null, 400);
    const deadline = performance.now() + Number(wait);
    let page = store.pull(id, Number(after), now());
    while (
      !page.deliveries.length &&
      !page.missing.length &&
      performance.now() < deadline &&
      !req.signal.aborted
    ) {
      try {
        await delay(Math.min(250, deadline - performance.now()), undefined, { signal: req.signal });
      } catch {
        break;
      }
      page = store.pull(id, Number(after), now());
    }
    c.header("cache-control", "no-store");
    return c.json({
      deliveries: page.deliveries.map((d) => ({
        ...d,
        body: Buffer.from(d.body).toString("base64"),
      })),
      next: Math.max(
        page.deliveries.at(-1)?.seq ?? Number(after),
        page.missing.at(-1)?.through ?? Number(after),
      ),
      missing: page.missing,
      dropped: page.dropped,
    });
  });
  function sweep() {
    const t = now();
    store.sweep(t);
    for (const [id, v] of counters) if (v.until <= t) counters.delete(id);
  }
  return { app, sweep };
}
