import { createCipheriv, createDecipheriv } from "node:crypto";
import { contextAad, type KeyContext, type KmsProvider, type WrappedKey } from "@agentrail/blobs";
import type { RelayPacket, RelayScope } from "./packet.ts";

type HostedPacket = Extract<RelayPacket, { mode: "hosted" }>;

export function relayKeyContext(scope: RelayScope, revision: number): KeyContext {
  return {
    tenantId: scope.tenantId,
    teamId: scope.teamId,
    purpose: "relay",
    keyId: scope.endpointId,
    revision,
  };
}

function aad(scope: RelayScope, seq: number, keyRevision: number) {
  return Buffer.concat([
    Buffer.from(`agentrail/relay/hosted/v1\n${keyRevision}\n`),
    contextAad(relayKeyContext(scope, seq)),
  ]);
}

type Key = {
  revision: number;
  wrapped: WrappedKey;
  plaintext: Uint8Array;
  expires: number;
  used: number;
  timer: ReturnType<typeof setTimeout>;
};

export function hostedKeys(kms: KmsProvider, now: () => number, ttl: number, limit: number) {
  const cached = new Map<string, Key>();
  const pending = new Map<string, Promise<void>>();
  let closed = false;
  function forget(handle: string, key: Key) {
    clearTimeout(key.timer);
    key.plaintext.fill(0);
    cached.delete(handle);
  }

  return {
    /** The synchronous append consumes the nonce even if its storage transaction rolls back. */
    async use<T>(
      scope: RelayScope & { handle: string },
      reserve: () => number,
      append: (key: Key, nonce: Buffer) => T,
    ): Promise<T> {
      const { handle } = scope;
      while (!closed) {
        const key = cached.get(handle);
        if (key && now() < key.expires && key.used < limit) {
          const nonce = Buffer.alloc(12);
          nonce.writeBigUInt64BE(BigInt(++key.used), 4);
          try {
            return append(key, nonce);
          } finally {
            if (key.used === limit) forget(handle, key);
          }
        }
        if (key) forget(handle, key);
        let loading = pending.get(handle);
        if (!loading) {
          const revision = reserve();
          loading = kms
            .generateDataKey(relayKeyContext(scope, revision))
            .then(({ plaintext, wrapped }) => {
              if (closed || plaintext.byteLength !== 32) {
                plaintext.fill(0);
                throw Error("Invalid relay data key");
              }
              const timer = setTimeout(() => {
                const current = cached.get(handle);
                if (current?.revision === revision) forget(handle, current);
              }, ttl);
              timer.unref();
              cached.set(handle, {
                revision,
                plaintext,
                wrapped,
                timer,
                expires: now() + ttl,
                used: 0,
              });
            })
            .finally(() => pending.delete(handle));
          pending.set(handle, loading);
        }
        await loading;
      }
      throw Error("Hosted relay closed");
    },
    close() {
      closed = true;
      for (const [handle, key] of cached) forget(handle, key);
    },
  };
}

export function sealHosted(
  scope: RelayScope,
  seq: number,
  key: Key,
  nonce: Uint8Array,
  bytes: Uint8Array,
): HostedPacket {
  const cipher = createCipheriv("aes-256-gcm", key.plaintext, nonce, { authTagLength: 16 });
  cipher.setAAD(aad(scope, seq, key.revision));
  const ciphertextAndTag = Buffer.concat([
    cipher.update(bytes),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  return {
    v: 1,
    mode: "hosted",
    endpointId: scope.endpointId,
    deliveryId: seq,
    keyRevision: key.revision,
    nonce,
    ciphertextAndTag,
  };
}

export function openHosted(scope: RelayScope, packet: HostedPacket, plaintextKey: Uint8Array) {
  const { ciphertextAndTag, deliveryId, keyRevision, nonce } = packet;
  const decipher = createDecipheriv("aes-256-gcm", plaintextKey, nonce, { authTagLength: 16 });
  decipher.setAAD(aad(scope, deliveryId, keyRevision));
  decipher.setAuthTag(ciphertextAndTag.subarray(-16));
  const data = decipher.update(ciphertextAndTag.subarray(0, -16));
  try {
    return Buffer.concat([data, decipher.final()]);
  } finally {
    data.fill(0);
  }
}
