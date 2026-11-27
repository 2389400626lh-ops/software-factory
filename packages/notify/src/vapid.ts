import type { webcrypto } from "node:crypto";
import { base64url, concat, deliveryEndpoint, fromBase64url, utf8 } from "./bytes.ts";

export interface VapidSigner {
  /** Uncompressed P-256 public key for PushManager.subscribe's applicationServerKey. */
  readonly publicKey: string;
  authorization(endpoint: string, nowMs?: number): Promise<string>;
}

export async function createVapidSigner(options: {
  privateKey: webcrypto.JsonWebKey;
  subject: string;
  loopbackTest?: boolean;
}): Promise<VapidSigner> {
  const subject = options.subject;
  const contact = URL.parse(subject);
  if (
    !contact ||
    !((contact.protocol === "mailto:" && contact.pathname) || contact.protocol === "https:")
  )
    throw new TypeError("VAPID subject must be a mailto or HTTPS URI");

  const jwk = options.privateKey;
  if (!jwk.x || !jwk.y || !jwk.d) throw new TypeError("VAPID requires a P-256 private key");
  const x = fromBase64url(jwk.x);
  const y = fromBase64url(jwk.y);
  if (x.length !== 32 || y.length !== 32) throw new TypeError("Invalid VAPID public key");
  const algorithm = { name: "ECDSA", namedCurve: "P-256" };
  const privateKey = await crypto.subtle.importKey("jwk", jwk, algorithm, false, ["sign"]);
  const publicKey = base64url(concat(Uint8Array.of(4), x, y));
  const header = base64url(utf8.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));

  return {
    publicKey,
    async authorization(endpoint, nowMs = Date.now()) {
      const aud = deliveryEndpoint(endpoint, options.loopbackTest).origin;
      const exp = Math.floor(nowMs / 1000) + 12 * 60 * 60;
      const claims = base64url(utf8.encode(JSON.stringify({ aud, exp, sub: subject })));
      const token = `${header}.${claims}`;
      const signature = await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        privateKey,
        utf8.encode(token),
      );
      return `vapid t=${token}.${base64url(new Uint8Array(signature))}, k=${publicKey}`;
    },
  };
}
