import {
  contextAad,
  decryptGcm,
  encryptGcm,
  type KeyContext,
  type KmsProvider,
  type WrappedKey,
} from "./kms.ts";

export type SealedRecord = {
  version: 1;
  ctx: KeyContext;
  wrapped: WrappedKey;
  nonce: Uint8Array;
  ciphertextAndTag: Uint8Array;
};
export async function sealRecord(
  kms: KmsProvider,
  ctx: KeyContext,
  plaintext: Uint8Array,
): Promise<SealedRecord> {
  const expected = { ...ctx };
  const aad = contextAad(expected);
  const key = await kms.generateDataKey(expected);
  try {
    return {
      version: 1,
      ctx: expected,
      wrapped: key.wrapped,
      ...encryptGcm(key.plaintext, aad, plaintext),
    };
  } finally {
    key.plaintext.fill(0);
  }
}
export function assertContext(expected: KeyContext, sealed: SealedRecord) {
  const aad = contextAad(expected);
  if (sealed.version !== 1 || !contextAad(sealed.ctx).equals(aad))
    throw new Error("Unexpected sealed record context");
  return aad;
}
export async function openRecord(
  kms: KmsProvider,
  expected: KeyContext,
  sealed: SealedRecord,
): Promise<Uint8Array> {
  const aad = assertContext(expected, sealed);
  const key = await kms.decryptDataKey(expected, sealed.wrapped);
  try {
    return decryptGcm(key, aad, sealed.nonce, sealed.ciphertextAndTag);
  } finally {
    key.fill(0);
  }
}

const encode = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
function decode(text: string) {
  if (typeof text !== "string") throw new Error("Invalid encrypted field");
  const bytes = Buffer.from(text, "base64url");
  if (encode(bytes) !== text) throw new Error("Invalid encrypted field");
  return bytes;
}
export function serializeRecord(sealed: SealedRecord) {
  return JSON.stringify({
    version: sealed.version,
    ctx: sealed.ctx,
    wrapped: { kekVersion: sealed.wrapped.kekVersion, bytes: encode(sealed.wrapped.bytes) },
    nonce: encode(sealed.nonce),
    ciphertextAndTag: encode(sealed.ciphertextAndTag),
  });
}
export function deserializeRecord(serialized: string): SealedRecord {
  const row = JSON.parse(serialized);
  if (row?.version !== 1 || typeof row.wrapped?.kekVersion !== "string")
    throw new Error("Invalid sealed record");
  contextAad(row.ctx);
  return {
    version: 1,
    ctx: row.ctx,
    wrapped: { kekVersion: row.wrapped.kekVersion, bytes: decode(row.wrapped.bytes) },
    nonce: decode(row.nonce),
    ciphertextAndTag: decode(row.ciphertextAndTag),
  };
}
