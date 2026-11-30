import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from "node:crypto";

export type Purpose = "vault" | "signing" | "integration" | "provider-account" | "relay";
export type KeyContext = Readonly<{
  tenantId: string;
  teamId: string;
  purpose: Purpose;
  keyId: string;
  revision: number;
}>;
export type WrappedKey = { kekVersion: string; bytes: Uint8Array };
type DataKey = { plaintext: Uint8Array; wrapped: WrappedKey };
export interface KmsProvider {
  generateDataKey(ctx: KeyContext): Promise<DataKey>;
  decryptDataKey(ctx: KeyContext, key: WrappedKey): Promise<Uint8Array>;
  wrap(ctx: KeyContext, plaintext: Uint8Array): Promise<WrappedKey>;
  unwrap(ctx: KeyContext, key: WrappedKey): Promise<Uint8Array>;
  rewrap(ctx: KeyContext, key: WrappedKey, targetKekVersion: string): Promise<WrappedKey>;
}

export function contextAad(ctx: KeyContext) {
  const { keyId, purpose, revision, teamId, tenantId } = ctx;
  if (
    ![keyId, teamId, tenantId].every((s) => typeof s === "string" && s.length > 0) ||
    !["vault", "signing", "integration", "provider-account", "relay"].includes(purpose) ||
    !Number.isSafeInteger(revision) ||
    revision < 1
  )
    throw new Error("Invalid key context");
  return Buffer.from(JSON.stringify({ keyId, purpose, revision, teamId, tenantId }), "utf8");
}
export function encryptGcm(key: Uint8Array, aad: Uint8Array, bytes: Uint8Array) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(aad);
  return {
    nonce,
    ciphertextAndTag: Buffer.concat([cipher.update(bytes), cipher.final(), cipher.getAuthTag()]),
  };
}
export function decryptGcm(
  key: Uint8Array,
  aad: Uint8Array,
  nonce: Uint8Array,
  ciphertextAndTag: Uint8Array,
) {
  if (nonce.length !== 12 || ciphertextAndTag.length < 16)
    throw new Error("Invalid encrypted record");
  const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: 16 });
  decipher.setAAD(aad);
  decipher.setAuthTag(ciphertextAndTag.subarray(-16));
  return Buffer.concat([decipher.update(ciphertextAndTag.subarray(0, -16)), decipher.final()]);
}

/** First version is active. Resolve only from trusted tenant/purpose configuration. */
export type KeyPolicy = (ctx: KeyContext) => readonly string[];
type KeyBackend = {
  encrypt(ctx: KeyContext, version: string, bytes: Uint8Array): Promise<Uint8Array>;
  decrypt(ctx: KeyContext, key: WrappedKey): Promise<Uint8Array>;
  generate?(ctx: KeyContext, version: string): Promise<DataKey>;
};
function checkDek(bytes: Uint8Array) {
  if (bytes.byteLength !== 32) throw new Error("Invalid data key size");
  return bytes;
}
export function kmsProvider(policy: KeyPolicy, backend: KeyBackend): KmsProvider {
  function version(ctx: KeyContext, target?: string) {
    contextAad(ctx);
    const allowed = policy(ctx);
    const selected = target ?? allowed[0];
    if (!selected || !allowed.includes(selected)) throw new Error("Unapproved KMS key version");
    return selected;
  }
  async function unwrap(ctx: KeyContext, key: WrappedKey) {
    if (!key.kekVersion) throw new Error("Missing KMS key version");
    version(ctx, key.kekVersion);
    return checkDek(await backend.decrypt(ctx, key));
  }
  async function wrap(ctx: KeyContext, bytes: Uint8Array, target?: string) {
    const kekVersion = version(ctx, target);
    return { kekVersion, bytes: await backend.encrypt(ctx, kekVersion, checkDek(bytes)) };
  }
  return {
    wrap,
    unwrap,
    decryptDataKey: unwrap,
    async generateDataKey(ctx) {
      const selected = version(ctx);
      if (backend.generate) {
        const result = await backend.generate(ctx, selected);
        checkDek(result.plaintext);
        return result;
      }
      const plaintext = randomBytes(32);
      try {
        return { plaintext, wrapped: await wrap(ctx, plaintext, selected) };
      } catch (error) {
        plaintext.fill(0);
        throw error;
      }
    },
    async rewrap(ctx, key, target) {
      const dek = await unwrap(ctx, key);
      try {
        const wrapped = await wrap(ctx, dek, target);
        const verified = await unwrap(ctx, wrapped);
        try {
          if (!timingSafeEqual(dek, verified)) throw new Error("KMS rewrap verification failed");
          return wrapped;
        } finally {
          verified.fill(0);
        }
      } finally {
        dek.fill(0);
      }
    },
  };
}
export function createLocalKmsProvider(
  masterKeys: ReadonlyMap<string, Uint8Array>,
  policy: KeyPolicy = () => [...masterKeys.keys()],
) {
  function key(version: string) {
    const bytes = masterKeys.get(version);
    if (bytes?.length !== 32) throw new Error("Unavailable local KMS key");
    return bytes;
  }
  return kmsProvider(policy, {
    async encrypt(ctx, version, bytes) {
      const { nonce, ciphertextAndTag } = encryptGcm(key(version), contextAad(ctx), bytes);
      return Buffer.concat([nonce, ciphertextAndTag]);
    },
    async decrypt(ctx, { kekVersion, bytes }) {
      return decryptGcm(
        key(kekVersion),
        contextAad(ctx),
        bytes.subarray(0, 12),
        bytes.subarray(12),
      );
    },
  });
}
