import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { KmsProvider } from "@agentrail/blobs";
import { readBytes } from "@agentrail/server/body";
import type { SqliteOpen } from "@agentrail/store";
import { Hono } from "hono";
import { providerHeaders } from "./headers.ts";
import { hostedKeys, openHosted, relayKeyContext, sealHosted } from "./hosted-keys.ts";
import { openHostedSpool, type StoredEndpoint } from "./hosted-storage.ts";
import {
  customerWire,
  maxEnvelopeBytes,
  maxHeaderBytes,
  maxWebhookBytes,
  parseCustomerEnvelope,
  parsePacket,
  parsePayload,
  payloadBytes,
  type RelayScope,
  validId,
} from "./packet.ts";
import { authenticate, publicEd25519 } from "./signing.ts";

export type { RelayPacket, RelayScope } from "./packet.ts";

export type HostedEndpointRegistration = RelayScope & {
  auth: "hmac" | "token";
  pullPublicKey: string;
} & (
    | { mode: "hosted" }
    | { mode: "customer"; coordinator: "customer"; uploadPublicKey: string; recipientKeyId: string }
  );

export type HostedRelayOptions = {
  open: SqliteOpen;
  path: string;
  publicOrigin: string;
  kms?: KmsProvider;
  now?: () => number;
  requestsPerMinute?: number;
  keyTtlMs?: number;
  maxPacketsPerKey?: number;
};

function json(body: Uint8Array): unknown {
  try {
    return JSON.parse(Buffer.from(body).toString("utf8"));
  } catch {
    return null;
  }
}
function cursor(value: string) {
  return /^(0|[1-9][0-9]*)$/.test(value) && Number.isSafeInteger(Number(value))
    ? Number(value)
    : undefined;
}

/** The composition root terminates TLS and provisions endpoints after authorizing the team. */
export function createHostedRelay(options: HostedRelayOptions) {
  const { kms, open, path } = options;
  const now = options.now ?? Date.now;
  const ttl = options.keyTtlMs ?? 60_000;
  const limit = options.maxPacketsPerKey ?? 1_000;
  const rate = options.requestsPerMinute ?? 120;
  const origin = new URL(options.publicOrigin);
  if (
    origin.protocol !== "https:" ||
    origin.username ||
    origin.password ||
    ![ttl, limit, rate].every((n) => Number.isSafeInteger(n) && n > 0) ||
    ttl > 5 * 60_000 ||
    limit > 10_000
  )
    throw Error("Invalid hosted relay configuration");

  const spool = openHostedSpool(open, path);
  const keys = kms && hostedKeys(kms, now, ttl, limit);
  const app = new Hono();
  // Never emit exception details, webhook bytes, verification headers, or credentials.
  app.onError((_error, c) => c.body(null, 503));
  let closed = false;

  function register(input: HostedEndpointRegistration) {
    if (input.auth !== "hmac")
      throw Error("Hosted relay refuses token-auth and unverified sources");
    const { mode, tenantId, teamId, endpointId } = input;
    if (![tenantId, teamId, endpointId].every(validId)) throw Error("Invalid relay scope");
    if (mode !== "hosted" && mode !== "customer") throw Error("Invalid relay mode");
    const pullPublicKey = publicEd25519(input.pullPublicKey);
    if (!pullPublicKey) throw Error("Invalid pull signing key");
    let uploadPublicKey: string | null = null;
    let recipientKeyId: string | null = null;
    if (mode === "customer") {
      if (input.coordinator !== "customer")
        throw Error("Customer ingress requires a customer-run coordinator");
      const upload = publicEd25519(input.uploadPublicKey);
      if (!upload || upload === pullPublicKey || !validId(input.recipientKeyId))
        throw Error("Invalid customer ingress keys");
      uploadPublicKey = upload;
      recipientKeyId = input.recipientKeyId;
    } else if (!keys) {
      throw Error("Hosted ingress requires KMS");
    }
    const handle = randomBytes(16).toString("hex");
    spool.register({
      handle,
      tenantId,
      teamId,
      endpointId,
      mode,
      pullPublicKey,
      uploadPublicKey,
      recipientKeyId,
    });
    return { endpointId, handle, url: new URL(`/h/${handle}`, origin).href };
  }

  function authorized(
    req: Request,
    endpoint: StoredEndpoint,
    body: Uint8Array,
    domain: "coordinator" | "receiver",
  ) {
    const key = domain === "coordinator" ? endpoint.pullPublicKey : endpoint.uploadPublicKey;
    return (
      key &&
      authenticate(req, endpoint.handle, key, body, now(), (_handle, nonce, expires, clock) =>
        spool.claimNonce(endpoint, domain, nonce, expires, clock),
      )
    );
  }

  app.post("/h/:handle", async (c) => {
    const endpoint = spool.resolve(c.req.param("handle"));
    if (!endpoint) return c.body(null, 404);
    const req = c.req.raw;
    if (!spool.permit(endpoint, now(), rate)) return c.body(null, 429);
    const body = await readBytes(
      req,
      endpoint.mode === "hosted" ? maxWebhookBytes : maxEnvelopeBytes,
    );
    if (!body) return c.body(null, 413);
    if (endpoint.mode === "customer") {
      if (!authorized(req, endpoint, body, "receiver")) return c.body(null, 401);
      let envelope: ReturnType<typeof parseCustomerEnvelope>;
      try {
        envelope = parseCustomerEnvelope(json(body));
      } catch {
        return c.body(null, 400);
      }
      if (
        envelope.endpointId !== endpoint.endpointId ||
        envelope.recipientKeyId !== endpoint.recipientKeyId
      )
        return c.body(null, 400);
      spool.append(
        endpoint,
        now(),
        (seq) => ({ ...envelope, mode: "customer", deliveryId: seq }),
        undefined,
        envelope.uploadId,
      );
    } else {
      if (!keys) return c.body(null, 503);
      const headers = providerHeaders(req.headers);
      if (Buffer.byteLength(JSON.stringify(headers)) > maxHeaderBytes) return c.body(null, 413);
      const receivedAt = now();
      const bytes = payloadBytes({ receivedAt, headers, body });
      try {
        await keys.use(
          endpoint,
          () => spool.reserveKey(endpoint),
          (key, nonce) => {
            spool.append(
              endpoint,
              now(),
              (seq) => sealHosted(endpoint, seq, key, nonce, bytes),
              key,
            );
          },
        );
      } finally {
        bytes.fill(0);
      }
    }
    return c.body(null, 200);
  });

  async function render(
    endpoint: StoredEndpoint,
    rows: ReturnType<typeof spool.pull>["deliveries"],
  ) {
    const readKeys = new Map<number, Uint8Array>();
    try {
      const deliveries = [];
      for (const row of rows) {
        const packet = parsePacket(json(row.packet), endpoint, row.seq, endpoint.mode);
        if (packet.mode === "customer") {
          if (packet.recipientKeyId !== endpoint.recipientKeyId)
            throw Error("Unexpected recipient key");
          deliveries.push({ seq: row.seq, packet: customerWire(packet) });
          continue;
        }
        if (!kms || row.keyRevision !== packet.keyRevision || !row.kekVersion || !row.wrapped)
          throw Error("Missing relay data key");
        let key = readKeys.get(packet.keyRevision);
        if (!key) {
          key = await kms.decryptDataKey(relayKeyContext(endpoint, packet.keyRevision), {
            kekVersion: row.kekVersion,
            bytes: row.wrapped,
          });
          readKeys.set(packet.keyRevision, key);
        }
        const bytes = openHosted(endpoint, packet, key);
        try {
          const delivery = parsePayload(bytes);
          deliveries.push({
            ...delivery,
            seq: row.seq,
            body: Buffer.from(delivery.body).toString("base64"),
          });
        } finally {
          bytes.fill(0);
        }
      }
      return deliveries;
    } finally {
      for (const key of readKeys.values()) key.fill(0);
    }
  }

  app.on(["GET", "POST"], "/v1/endpoints/:handle/:op", async (c) => {
    const req = c.req.raw;
    const op = c.req.param("op");
    const pull = req.method === "GET" && op === "deliveries";
    if (!pull && !(req.method === "POST" && op === "ack")) return c.body(null, 404);
    const endpoint = spool.resolve(c.req.param("handle"));
    if (!endpoint) return c.body(null, 404);
    const body = await readBytes(req, 4096);
    if (!body) return c.body(null, 413);
    if (!authorized(req, endpoint, body, "coordinator")) return c.body(null, 401);
    if (!pull) {
      const data = json(body) as { through?: number } | null;
      const through = data?.through;
      if (typeof through !== "number" || !Number.isSafeInteger(through) || through < 0)
        return c.body(null, 400);
      spool.ack(endpoint, through);
      return c.body(null, 204);
    }
    const query = new URL(req.url).searchParams;
    const after = cursor(query.get("after") ?? "0");
    const wait = cursor(query.get("waitMs") ?? "0");
    if (after === undefined || wait === undefined || wait > 30_000) return c.body(null, 400);
    const deadline = performance.now() + wait;
    let page = spool.pull(endpoint, after, now());
    while (
      after <= page.head &&
      !page.deliveries.length &&
      !page.missing.length &&
      !req.signal.aborted &&
      !closed
    ) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      try {
        await delay(Math.min(250, remaining), undefined, { signal: req.signal });
      } catch {
        break;
      }
      if (!closed) page = spool.pull(endpoint, after, now());
    }
    if (closed) return c.body(null, 503);
    c.header("cache-control", "no-store");
    return c.json({
      ...page,
      deliveries: await render(endpoint, page.deliveries),
      next: Math.max(
        after,
        page.deliveries.at(-1)?.seq ?? after,
        page.missing.at(-1)?.through ?? after,
      ),
    });
  });
  const sweep = () => spool.sweep(now());
  const timer = setInterval(() => {
    // Retry maintenance on the next tick if the spool is temporarily unavailable.
    try {
      sweep();
    } catch {}
  }, 60_000);
  timer.unref();
  return {
    app,
    register,
    sweep,
    close() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      keys?.close();
      spool.close();
    },
  };
}
