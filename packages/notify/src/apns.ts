import { createPrivateKey, sign } from "node:crypto";
import { lookup } from "node:dns/promises";
import { connect, type SecureClientSessionOptions } from "node:http2";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import {
  MOBILE_PUSH_ALERT_TEXT,
  type MobilePushEnvironment,
  parseOpaqueMobilePushPayload,
} from "@agentrail/contracts";
import { allowedOutboundUrl } from "@agentrail/net/outbound";
import type { NotificationTransport } from "./contract.ts";
import { postWithBody, record, successful } from "./http.ts";
import type { MobilePushDriver } from "./mobile-push.ts";

type Resolver = (name: string) => Promise<readonly { address: string }[]>;

/** Pin the dial target, retaining the provider hostname for TLS and :authority. */
export function createHttp2NotificationTransport(
  options: {
    lookup?: Resolver;
    connect?: (origin: string, tls: SecureClientSessionOptions) => ReturnType<typeof connect>;
  } = {},
): NotificationTransport {
  const resolve = options.lookup ?? ((name) => lookup(name, { all: true }));
  const dial = options.connect ?? connect;
  return async (input, init) => {
    const url = new URL(input);
    if (!allowedOutboundUrl(url)) throw new Error("Outbound destination refused");
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const signal = init.signal ?? AbortSignal.timeout(10_000);
    signal.throwIfAborted();
    const answers = isIP(hostname) ? [{ address: hostname }] : await resolve(hostname);
    signal.throwIfAborted();
    const address = answers[0]?.address;
    if (
      !address ||
      answers.some(
        ({ address }) =>
          !isIP(address) ||
          address.includes("%") ||
          !allowedOutboundUrl(new URL(`https://${isIP(address) === 6 ? `[${address}]` : address}`)),
      )
    )
      throw new Error("Outbound destination refused");
    const peer = new URL(url.origin);
    peer.hostname = isIP(address) === 6 ? `[${address}]` : address;
    const outgoing = new Request(url.href, { ...init, duplex: "half" } as RequestInit);
    return new Promise<Response>((accept, reject) => {
      const session = dial(peer.origin, { servername: isIP(hostname) ? "" : hostname });
      const abort = () => session.destroy(new Error("HTTP/2 request aborted"));
      signal.addEventListener("abort", abort, { once: true });
      session.once("close", () => signal.removeEventListener("abort", abort));
      session.on("error", reject);
      try {
        const stream = session.request({
          ...Object.fromEntries(outgoing.headers),
          ":method": outgoing.method,
          ":path": url.pathname + url.search,
          ":authority": url.host,
        });
        stream.on("error", reject);
        stream.once("close", () => {
          session.destroy();
          reject(new Error("HTTP/2 stream closed"));
        });
        stream.once("response", (headers) => {
          try {
            const status = Number(headers[":status"]);
            const empty = outgoing.method === "HEAD" || [204, 205, 304].includes(status);
            if (empty) stream.resume();
            accept(
              new Response(empty ? null : (Readable.toWeb(stream) as ReadableStream<Uint8Array>), {
                status,
              }),
            );
          } catch (error) {
            session.destroy();
            reject(error);
          }
        });
        if (outgoing.body) {
          const body = Readable.fromWeb(outgoing.body);
          body.on("error", (error) => stream.destroy(error));
          stream.once("close", () => body.destroy());
          body.pipe(stream);
        } else stream.end();
      } catch (error) {
        session.destroy();
        reject(error);
      }
    });
  };
}

const origins = {
  sandbox: "https://api.sandbox.push.apple.com",
  production: "https://api.push.apple.com",
};

export function createApnsDriver(options: {
  privateKey: string;
  keyId: string;
  teamId: string;
  bundleId: string;
  transport?: NotificationTransport;
  testOrigins?: Partial<Record<MobilePushEnvironment, string>>;
  now?: () => number;
}): MobilePushDriver {
  const key = createPrivateKey(options.privateKey);
  if (key.asymmetricKeyDetails?.namedCurve !== "prime256v1")
    throw new TypeError("Expected P-256 APNs key");
  const transport = options.transport ?? createHttp2NotificationTransport();
  let cache: { issued: number; jwt: string } | undefined;
  function jwt() {
    const issued = Math.floor((options.now ?? Date.now)() / 1000);
    if (cache && issued >= cache.issued && issued - cache.issued < 50 * 60) return cache.jwt;
    const input = [
      { alg: "ES256", kid: options.keyId },
      { iss: options.teamId, iat: issued },
    ]
      .map((value) => Buffer.from(JSON.stringify(value)).toString("base64url"))
      .join(".");
    const signature = sign("sha256", Buffer.from(input), { key, dsaEncoding: "ieee-p1363" });
    cache = { issued, jwt: `${input}.${signature.toString("base64url")}` };
    return cache.jwt;
  }
  return {
    async send(device, input, signal) {
      const payload = parseOpaqueMobilePushPayload(input);
      if (!payload)
        return { ok: false, error: { code: "invalid_mobile_payload" }, retryable: false };
      const endpoint = new URL(
        `/3/device/${encodeURIComponent(device.token)}`,
        options.testOrigins?.[device.environment] ?? origins[device.environment],
      );
      try {
        const { status, json } = await postWithBody(
          transport,
          endpoint,
          {
            authorization: `bearer ${jwt()}`,
            "apns-topic": options.bundleId,
            "apns-push-type": "alert",
            "apns-priority": "10",
            "content-type": "application/json",
          },
          JSON.stringify({
            aps: { alert: MOBILE_PUSH_ALERT_TEXT[payload.kind], sound: "default" },
            payload,
          }),
          signal,
        );
        if (successful(status)) return { ok: true };
        const retryable = status === 429 || status >= 500;
        const reason = record(json).reason;
        const pruneToken =
          status === 410 ||
          (status >= 400 &&
            status < 500 &&
            !retryable &&
            (reason === "BadDeviceToken" || reason === "Unregistered"));
        return { ok: false, error: { code: "apns_http", status }, retryable, pruneToken };
      } catch {
        return { ok: false, error: { code: "apns_transport" }, retryable: !signal?.aborted };
      }
    },
  };
}
