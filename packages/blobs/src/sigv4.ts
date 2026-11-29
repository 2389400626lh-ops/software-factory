import { createHash, createHmac } from "node:crypto";

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}
export function digest(bytes: Uint8Array | string) {
  return createHash("sha256").update(bytes).digest("hex");
}
export function encodeSegment(value: string) {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}
function mac(key: Buffer | string, data: string) {
  return createHmac("sha256", key).update(data).digest();
}

/** Input URL already has a canonical RFC3986-encoded path. Sign only headers we control. */
export function signV4(input: {
  method: string;
  url: URL;
  headers?: Headers | Record<string, string>;
  payload: Uint8Array | string;
  region: string;
  service: "s3" | "kms" | "sts";
  credentials: AwsCredentials;
  now?: Date;
}) {
  const { url, method, region, service, credentials } = input;
  const timestamp = (input.now ?? new Date()).toISOString().replace(/[:-]|\.\d{3}/g, "");
  const day = timestamp.slice(0, 8);
  const headers = new Headers(input.headers);
  const hash = digest(input.payload);
  headers.set("host", url.host);
  headers.set("x-amz-date", timestamp);
  headers.set("x-amz-content-sha256", hash);
  if (credentials.sessionToken) headers.set("x-amz-security-token", credentials.sessionToken);
  const names = [...headers.keys()].sort();
  const signed = names.join(";");
  const query = [...url.searchParams]
    .map(([k, v]) => [encodeSegment(k), encodeSegment(v)] as const)
    .sort(([a, b], [c, d]) => (a < c ? -1 : a > c ? 1 : b < d ? -1 : b > d ? 1 : 0))
    .map((pair) => pair.join("="))
    .join("&");
  const canonical = [
    method,
    url.pathname,
    query,
    names.map((n) => `${n}:${headers.get(n)?.trim().replace(/\s+/g, " ")}\n`).join(""),
    signed,
    hash,
  ].join("\n");
  const scope = `${day}/${region}/${service}/aws4_request`;
  const key = mac(
    mac(mac(mac(`AWS4${credentials.secretAccessKey}`, day), region), service),
    "aws4_request",
  );
  const signature = mac(
    key,
    ["AWS4-HMAC-SHA256", timestamp, scope, digest(canonical)].join("\n"),
  ).toString("hex");
  headers.set(
    "authorization",
    `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signed}, Signature=${signature}`,
  );
  return headers;
}
