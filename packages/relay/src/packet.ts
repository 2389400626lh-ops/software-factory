import type { TeamScope } from "@agentrail/store";
import type { Payload } from "./storage.ts";

export type RelayScope = TeamScope & { endpointId: string };
export type CustomerEnvelope = {
  v: 1;
  endpointId: string;
  uploadId: string;
  recipientKeyId: string;
  hpkeCiphertext: Uint8Array;
  encapsulatedKey: Uint8Array;
};
type HostedCiphertext = {
  mode: "hosted";
  keyRevision: number;
  nonce: Uint8Array;
  ciphertextAndTag: Uint8Array;
};
export type RelayPacket =
  | ({ v: 1; endpointId: string; deliveryId: number } & HostedCiphertext)
  | (CustomerEnvelope & { mode: "customer"; deliveryId: number });

const mib = 1024 * 1024;
export const maxWebhookBytes = mib;
export const maxHeaderBytes = 16 * 1024;
// Two base64 layers, one for the body inside HPKE and one for the ciphertext on the wire.
export const maxEnvelopeBytes = 2 * mib;

function decode(text: unknown, encoding: "base64" | "base64url") {
  if (typeof text !== "string") throw Error("Invalid relay bytes");
  const bytes = Buffer.from(text, encoding);
  if (bytes.toString(encoding) !== text) throw Error("Invalid relay bytes");
  return bytes;
}

export function validId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/.test(value);
}

export function payloadBytes({ receivedAt, headers, body }: Payload) {
  if (
    body.byteLength > maxWebhookBytes ||
    Buffer.byteLength(JSON.stringify(headers)) > maxHeaderBytes
  )
    throw Error("Relay payload too large");
  return Buffer.from(
    JSON.stringify({ receivedAt, headers, body: Buffer.from(body).toString("base64") }),
  );
}

export function parsePayload(bytes: Uint8Array): Payload {
  const data = JSON.parse(Buffer.from(bytes).toString("utf8"));
  if (
    !Number.isSafeInteger(data?.receivedAt) ||
    data.receivedAt < 0 ||
    !data.headers ||
    typeof data.headers !== "object" ||
    Array.isArray(data.headers) ||
    Object.values(data.headers).some((value) => typeof value !== "string") ||
    Buffer.byteLength(JSON.stringify(data.headers)) > maxHeaderBytes
  )
    throw Error("Invalid relay payload");
  const body = decode(data.body, "base64");
  if (body.byteLength > maxWebhookBytes) throw Error("Relay body too large");
  return { receivedAt: data.receivedAt, headers: data.headers, body };
}

export function customerWire<T extends CustomerEnvelope>(packet: T) {
  return {
    ...packet,
    hpkeCiphertext: Buffer.from(packet.hpkeCiphertext).toString("base64url"),
    encapsulatedKey: Buffer.from(packet.encapsulatedKey).toString("base64url"),
  };
}

export function parseCustomerEnvelope(data: unknown): CustomerEnvelope {
  if (typeof data !== "object" || data === null) throw Error("Invalid customer envelope");
  const { v, endpointId, uploadId, recipientKeyId, hpkeCiphertext, encapsulatedKey } =
    data as Record<string, unknown>;
  if (
    v !== 1 ||
    !validId(endpointId) ||
    typeof uploadId !== "string" ||
    !/^[a-f0-9]{32}$/.test(uploadId) ||
    !validId(recipientKeyId)
  )
    throw Error("Invalid customer envelope");
  const ciphertext = decode(hpkeCiphertext, "base64url");
  const enc = decode(encapsulatedKey, "base64url");
  if (enc.length !== 32 || ciphertext.length < 16 || ciphertext.length > maxEnvelopeBytes)
    throw Error("Invalid customer ciphertext");
  return {
    v,
    endpointId,
    uploadId,
    recipientKeyId,
    hpkeCiphertext: ciphertext,
    encapsulatedKey: enc,
  };
}

export function packetBytes(packet: RelayPacket) {
  return Buffer.from(
    JSON.stringify(
      packet.mode === "customer"
        ? customerWire(packet)
        : {
            ...packet,
            nonce: Buffer.from(packet.nonce).toString("base64url"),
            ciphertextAndTag: Buffer.from(packet.ciphertextAndTag).toString("base64url"),
          },
    ),
  );
}

/** Authenticate against row metadata supplied by the spool, never metadata from the packet alone. */
export function parsePacket(
  value: unknown,
  scope: RelayScope,
  seq: number,
  mode: RelayPacket["mode"],
): RelayPacket {
  if (!value || typeof value !== "object") throw Error("Invalid relay packet");
  const data = value as Record<string, unknown>;
  if (
    data.v !== 1 ||
    data.endpointId !== scope.endpointId ||
    data.deliveryId !== seq ||
    data.mode !== mode
  )
    throw Error("Unexpected relay packet");
  if (mode === "customer") {
    return { ...parseCustomerEnvelope(data), mode, deliveryId: seq };
  }
  const nonce = decode(data.nonce, "base64url");
  const ciphertextAndTag = decode(data.ciphertextAndTag, "base64url");
  if (
    nonce.length !== 12 ||
    ciphertextAndTag.length < 16 ||
    typeof data.keyRevision !== "number" ||
    !Number.isSafeInteger(data.keyRevision) ||
    data.keyRevision < 1
  )
    throw Error("Invalid hosted packet");
  return {
    v: 1,
    endpointId: scope.endpointId,
    deliveryId: seq,
    mode,
    keyRevision: data.keyRevision,
    nonce,
    ciphertextAndTag,
  };
}
