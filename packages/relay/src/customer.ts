/** The customer receiver and coordinator use this module. The hosted spool only reads packet metadata. */
import { randomBytes } from "node:crypto";
import { readBytes } from "@agentrail/server/body";
import { Aes256Gcm, CipherSuite, DhkemX25519HkdfSha256, HkdfSha256 } from "@hpke/core";
import { type RelayConnection, type RelayEndpoint, relayClient } from "./client.ts";
import {
  type CustomerEnvelope,
  customerWire,
  maxEnvelopeBytes,
  parseCustomerEnvelope,
  parsePacket,
  parsePayload,
  payloadBytes,
  type RelayScope,
  validId,
} from "./packet.ts";
import { type Payload, pageSize } from "./storage.ts";

const suite = new CipherSuite({
  kem: new DhkemX25519HkdfSha256(),
  kdf: new HkdfSha256(),
  aead: new Aes256Gcm(),
});
const info = Buffer.from("agentrail/relay/customer/v1");

function aad(
  { tenantId, teamId, endpointId }: RelayScope,
  uploadId: string,
  recipientKeyId: string,
) {
  return Buffer.from(JSON.stringify([1, tenantId, teamId, endpointId, uploadId, recipientKeyId]));
}

export async function sealCustomerEnvelope(
  scope: RelayScope,
  recipientKeyId: string,
  recipientPublicKey: CryptoKey,
  payload: Payload,
): Promise<string> {
  const binding = { ...scope };
  if (![binding.tenantId, binding.teamId, binding.endpointId, recipientKeyId].every(validId))
    throw Error("Invalid customer envelope scope");
  const uploadId = randomBytes(16).toString("hex");
  const bytes = payloadBytes(payload);
  try {
    const { enc, ct } = await suite.seal(
      { recipientPublicKey, info },
      bytes,
      aad(binding, uploadId, recipientKeyId),
    );
    const envelope: CustomerEnvelope = {
      v: 1,
      endpointId: binding.endpointId,
      uploadId,
      recipientKeyId,
      encapsulatedKey: new Uint8Array(enc),
      hpkeCiphertext: new Uint8Array(ct),
    };
    return JSON.stringify(customerWire(envelope));
  } finally {
    bytes.fill(0);
  }
}

export async function openCustomerEnvelope(
  expected: RelayScope,
  recipientKeyId: string,
  recipientKey: CryptoKey | CryptoKeyPair,
  wire: unknown,
): Promise<Payload> {
  return openEnvelope(expected, recipientKeyId, recipientKey, parseCustomerEnvelope(wire));
}

async function openEnvelope(
  expected: RelayScope,
  recipientKeyId: string,
  recipientKey: CryptoKey | CryptoKeyPair,
  envelope: CustomerEnvelope,
): Promise<Payload> {
  const binding = { ...expected };
  if (envelope.endpointId !== binding.endpointId || envelope.recipientKeyId !== recipientKeyId)
    throw Error("Unexpected customer envelope scope");
  const bytes = new Uint8Array(
    await suite.open(
      { recipientKey, enc: envelope.encapsulatedKey, info },
      envelope.hpkeCiphertext,
      aad(binding, envelope.uploadId, recipientKeyId),
    ),
  );
  try {
    return parsePayload(bytes);
  } finally {
    bytes.fill(0);
  }
}

/** Decrypt the pull page locally before the existing client processes its durable cursor. */
export function customerRelayClient(
  connection: RelayConnection,
  endpoint: RelayEndpoint,
  scope: RelayScope,
  recipientKey: (keyId: string) => CryptoKey | CryptoKeyPair | undefined,
) {
  const binding = { ...scope };
  const transport = connection.fetch ?? fetch;
  return relayClient(
    {
      ...connection,
      async fetch(request) {
        const response = await transport(request);
        if (!response.ok || request.method !== "GET") return response;
        const bytes = await readBytes(response, pageSize * maxEnvelopeBytes + 64 * 1024);
        if (!bytes) throw Error("Customer relay page too large");
        const page = JSON.parse(bytes.toString("utf8"));
        if (!Array.isArray(page?.deliveries) || page.deliveries.length > pageSize)
          throw Error("Invalid customer relay page");
        const deliveries = [];
        for (const row of page.deliveries) {
          if (!Number.isSafeInteger(row?.seq) || row.seq < 1)
            throw Error("Invalid customer relay sequence");
          const packet = parsePacket(row.packet, binding, row.seq, "customer");
          if (packet.mode !== "customer") throw Error("Invalid customer relay packet");
          const key = recipientKey(packet.recipientKeyId);
          if (!key) throw Error("Unavailable customer recipient key");
          const delivery = await openEnvelope(binding, packet.recipientKeyId, key, packet);
          deliveries.push({
            ...delivery,
            seq: row.seq,
            body: Buffer.from(delivery.body).toString("base64"),
          });
        }
        return Response.json({ ...page, deliveries });
      },
    },
    endpoint,
  );
}
