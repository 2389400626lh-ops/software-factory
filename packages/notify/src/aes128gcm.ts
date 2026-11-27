import { concat, hkdf, utf8 } from "./bytes.ts";

const recordSize = 4096;
const tagSize = 16;
const headerSize = 21;
/** RFC 8291 §4. The 4096-byte body budget includes the 65-byte P-256 key and the header. */
export const maxPushPlaintext = recordSize - headerSize - 65 - tagSize - 1;

/** The single final record profile used for Web Push (RFC 8188 §2 and RFC 8291 §4). */
export async function encodeFinalRecord(
  message: Uint8Array,
  ikm: Uint8Array<ArrayBuffer>,
  salt: Uint8Array<ArrayBuffer>,
  keyId: Uint8Array,
): Promise<Uint8Array<ArrayBuffer>> {
  if (salt.length !== 16 || keyId.length > 255 || message.length + 1 + tagSize >= recordSize)
    throw new RangeError("Invalid aes128gcm record");
  const [keyBytes, iv] = await Promise.all([
    hkdf(ikm, salt, utf8.encode("Content-Encoding: aes128gcm\0"), 16),
    hkdf(ikm, salt, utf8.encode("Content-Encoding: nonce\0"), 12),
  ]);
  const key = await crypto.subtle.importKey("raw", keyBytes, "AES-GCM", false, ["encrypt"]);
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    concat(message, Uint8Array.of(2)),
  );
  const header = new Uint8Array(headerSize);
  header.set(salt);
  new DataView(header.buffer).setUint32(16, recordSize);
  header[20] = keyId.length;
  return concat(header, keyId, new Uint8Array(ciphertext));
}
