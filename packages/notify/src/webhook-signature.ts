import type { webcrypto } from "node:crypto";
import { base64, concat, fromBase64, utf8 } from "./bytes.ts";

const toleranceSeconds = 300;
export const webhookIdPattern = /^[A-Za-z0-9_:-]+$/;
const hmac = { name: "HMAC", hash: "SHA-256" };

export function importWebhookKey(
  secret: Uint8Array,
  usage: "sign" | "verify",
): Promise<webcrypto.CryptoKey> {
  return crypto.subtle.importKey("raw", Uint8Array.from(secret), hmac, false, [usage]);
}

const signedBytes = (id: string, timestamp: number, body: Uint8Array) =>
  concat(utf8.encode(`${id}.${timestamp}.`), body);

export async function signWebhook(
  key: webcrypto.CryptoKey,
  id: string,
  timestamp: number,
  body: Uint8Array,
): Promise<string> {
  const signature = await crypto.subtle.sign(hmac, key, signedBytes(id, timestamp, body));
  return `v1,${base64(new Uint8Array(signature))}`;
}

export type WebhookVerification =
  | { ok: true; id: string; timestamp: number }
  | { ok: false; error: "invalid_headers" | "outside_window" | "invalid_signature" };

/** Verify the original HTTP body bytes before JSON parsing. Deduplicate the verified ID at the receiver. */
export async function createWebhookVerifier(secret: Uint8Array) {
  const key = await importWebhookKey(secret, "verify");
  return async (
    headers: Headers,
    body: Uint8Array,
    nowMs = Date.now(),
  ): Promise<WebhookVerification> => {
    const id = headers.get("webhook-id");
    const timestampText = headers.get("webhook-timestamp");
    const signatures = headers.get("webhook-signature");
    if (
      !id ||
      !webhookIdPattern.test(id) ||
      !timestampText ||
      !/^(0|[1-9][0-9]*)$/.test(timestampText) ||
      !signatures ||
      signatures.length > 4096
    )
      return { ok: false, error: "invalid_headers" };

    const timestamp = Number(timestampText);
    const now = Math.floor(nowMs / 1000);
    if (
      !Number.isSafeInteger(timestamp) ||
      !Number.isSafeInteger(now) ||
      Math.abs(now - timestamp) > toleranceSeconds
    )
      return { ok: false, error: "outside_window" };

    const candidates = signatures.split(/ +/, 9);
    if (candidates.length > 8) return { ok: false, error: "invalid_headers" };
    const input = signedBytes(id, timestamp, body);
    for (const signature of candidates) {
      // A v1 SHA-256 MAC has exactly 32 bytes and Standard Webhooks uses padded base64.
      if (!/^v1,[A-Za-z0-9+/]{43}=$/.test(signature)) continue;
      if (await crypto.subtle.verify(hmac, key, fromBase64(signature.slice(3)), input))
        return { ok: true, id, timestamp };
    }
    return { ok: false, error: "invalid_signature" };
  };
}
