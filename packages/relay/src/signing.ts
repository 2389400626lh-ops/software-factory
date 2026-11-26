import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  verify,
} from "node:crypto";
export const windowMs = 300000;
export function generateRelayKeys() {
  return generateKeyPairSync("ed25519", {
    publicKeyEncoding: { format: "pem", type: "spki" },
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
  });
}
// RFC 3986 component encoding. Sort by decoded parameter name, stably for repeated names.
function encode(value: string) {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}
function message(method: string, url: URL, body: Uint8Array, ts: string, nonce: string) {
  const params = new URLSearchParams(url.search);
  params.sort();
  const query = Array.from(params, ([k, v]) => `${encode(k)}=${encode(v)}`).join("&");
  return Buffer.from(
    [
      "agentrail-relay/v1",
      method,
      url.pathname,
      query,
      createHash("sha256").update(body).digest("hex"),
      ts,
      nonce,
    ].join("\n"),
  );
}
export function signedHeaders(
  method: string,
  url: URL,
  body: Uint8Array,
  id: string,
  privateKey: string,
  now = Date.now(),
) {
  const nonce = randomBytes(16).toString("base64url"),
    ts = String(now);
  return {
    "x-relay-key": id,
    "x-relay-timestamp": ts,
    "x-relay-nonce": nonce,
    "x-relay-signature": sign(null, message(method, url, body, ts, nonce), privateKey).toString(
      "base64url",
    ),
  };
}
export function publicEd25519(key: unknown) {
  if (typeof key !== "string" || !key.startsWith("-----BEGIN PUBLIC KEY-----")) return;
  try {
    const pub = createPublicKey(key);
    if (pub.asymmetricKeyType === "ed25519")
      return pub.export({ format: "pem", type: "spki" }).toString();
  } catch {}
}
export function authenticate(
  req: Request,
  id: string,
  key: string,
  body: Uint8Array,
  now: number,
  claim: (id: string, nonce: string, expires: number, now: number) => boolean,
) {
  const h = req.headers,
    ts = h.get("x-relay-timestamp") ?? "",
    nonce = h.get("x-relay-nonce") ?? "",
    sig = h.get("x-relay-signature") ?? "";
  if (
    h.get("x-relay-key") !== id ||
    !/^\d{1,16}$/.test(ts) ||
    Math.abs(Number(ts) - now) > windowMs ||
    !/^[A-Za-z0-9_-]{22}$/.test(nonce) ||
    !/^[A-Za-z0-9_-]{86}$/.test(sig)
  )
    return false;
  if (
    !verify(
      null,
      message(req.method, new URL(req.url), body, ts, nonce),
      key,
      Buffer.from(sig, "base64url"),
    )
  )
    return false;
  // Keep a full window after first use, and cover future-dated requests until they expire.
  return claim(id, nonce, Math.max(now, Number(ts)) + windowMs, now);
}
