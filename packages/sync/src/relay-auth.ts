import {
  createHash,
  createPublicKey,
  type KeyObject,
  randomBytes,
  sign,
  verify,
} from "node:crypto";
import type { TLSSocket } from "node:tls";
import { NODE_HEADER } from "./contract.ts";

const label = "EXPORTER-agentrail-relay-v1";
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

export function relayExporter(socket: TLSSocket): Buffer {
  if (socket.getProtocol() !== "TLSv1.3") throw new Error("relay requires TLS 1.3");
  const bytes = socket.exportKeyingMaterial(32, label, Buffer.alloc(0));
  if (bytes?.length !== 32) throw new Error("TLS relay exporter unavailable");
  return bytes;
}

type Admission = {
  origin: string;
  method: string;
  path: string;
  headers: Record<string, string>;
};

function message(request: Admission, der: Buffer, exporter: Buffer) {
  const h = request.headers;
  if (exporter.length !== 32) throw new Error("invalid exporter");
  return Buffer.from(
    JSON.stringify([
      "factory-relay-v1",
      request.origin,
      h[NODE_HEADER],
      `sha256:${hash(der)}`,
      h["x-factory-grant"],
      request.method,
      request.path,
      h["content-type"] ?? "",
      hash(h.authorization ?? ""),
      hash(h["x-api-key"] ?? ""),
      h["x-device-time"],
      h["x-device-nonce"],
      exporter.toString("base64url"),
    ]),
  );
}

export function signRelayRequest(
  request: Admission,
  key: KeyObject,
  node: string,
  grantId: string,
  exporter: Buffer,
  now = Date.now(),
  nonce = randomBytes(24).toString("base64url"),
) {
  if (key.asymmetricKeyType !== "ed25519") throw new Error("expected Ed25519 key");
  const der = createPublicKey(key).export({ type: "spki", format: "der" });
  const clean: Record<string, string> = Object.create(null);
  for (const [name, value] of Object.entries(request.headers)) {
    const k = name.toLowerCase();
    if (
      k.startsWith("x-device-") ||
      k.startsWith("x-factory-") ||
      k.startsWith("factory-net-") ||
      k.startsWith("x-forwarded-") ||
      k === "forwarded" ||
      k === "cookie"
    )
      continue;
    if (k in clean) throw new Error("Duplicate relay header");
    clean[k] = value;
  }
  const headers = {
    ...clean,
    [NODE_HEADER]: node,
    "x-device-time": String(now),
    "x-device-nonce": nonce,
    "x-factory-grant": grantId,
    "x-device-public": der.toString("base64url"),
  };
  return {
    ...headers,
    "x-device-signature": sign(null, message({ ...request, headers }, der, exporter), key).toString(
      "base64url",
    ),
  };
}

/** Cryptographic verification only. Admission also needs a live grant, time and replay checks. */
export function verifyRelaySignature(request: Admission, key: KeyObject, exporter: Buffer) {
  const der = key.export({ type: "spki", format: "der" });
  const signature = request.headers["x-device-signature"];
  return (
    key.asymmetricKeyType === "ed25519" &&
    request.headers["x-device-public"] === der.toString("base64url") &&
    !!signature &&
    verify(null, message(request, der, exporter), key, Buffer.from(signature, "base64url"))
  );
}
