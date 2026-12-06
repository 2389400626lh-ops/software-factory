import type { webcrypto } from "node:crypto";
import { encodeFinalRecord, maxPushPlaintext } from "./aes128gcm.ts";
import { concat, fromBase64url, hkdf, utf8 } from "./bytes.ts";

export interface PushKeys {
  readonly p256dh: string;
  readonly auth: string;
}

interface EncryptionMaterial {
  privateKey: webcrypto.CryptoKey;
  publicKey: Uint8Array<ArrayBuffer>;
  salt: Uint8Array<ArrayBuffer>;
}

async function freshMaterial(): Promise<EncryptionMaterial> {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ]);
  return {
    privateKey: pair.privateKey,
    publicKey: new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)),
    salt: crypto.getRandomValues(new Uint8Array(16)),
  };
}

export async function importPushKeys(keys: PushKeys) {
  const receiverPublic = fromBase64url(keys.p256dh);
  const auth = fromBase64url(keys.auth);
  if (receiverPublic.length !== 65 || receiverPublic[0] !== 4 || auth.length !== 16)
    throw new TypeError("Invalid Web Push subscription keys");
  // Import validates that the uncompressed point is on P-256.
  const receiver = await crypto.subtle.importKey(
    "raw",
    receiverPublic,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  return { receiverPublic, receiver, auth };
}

export async function encryptPushMessage(
  message: Uint8Array,
  keys: PushKeys,
  material?: EncryptionMaterial,
): Promise<Uint8Array<ArrayBuffer>> {
  if (message.length > maxPushPlaintext) throw new RangeError("Web Push message is too large");
  const { receiverPublic, receiver, auth } = await importPushKeys(keys);
  const sender = material ?? (await freshMaterial());
  const shared = await crypto.subtle.deriveBits(
    { name: "ECDH", public: receiver },
    sender.privateKey,
    256,
  );
  const info = concat(utf8.encode("WebPush: info\0"), receiverPublic, sender.publicKey);
  const ikm = await hkdf(new Uint8Array(shared), auth, info, 32);
  return encodeFinalRecord(message, new Uint8Array(ikm), sender.salt, sender.publicKey);
}
