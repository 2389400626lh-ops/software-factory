import { readFileSync } from "node:fs";
import {
  assertContext,
  deserializeRecord,
  type KeyContext,
  type KmsProvider,
  openRecord,
  type Purpose,
  sealRecord,
  serializeRecord,
} from "@agentrail/blobs";
import { missing, writePrivateFile } from "./files.ts";
import { type Secret, secret } from "./secret.ts";
import { type GrantVault, grantId } from "./vault.ts";

type Scope = Pick<KeyContext, "tenantId" | "teamId">;
export type VaultAddress = Omit<KeyContext, "revision">;
export type VaultRow = Readonly<{ revision: number; sealed: string | null }>;

/** The revision is an authoritative column independent of envelope bytes. A delete persists a
 * tombstone. Implement CAS over both columns so a rotation cannot undo a concurrent write. */
export interface KmsVaultStorage {
  read(address: VaultAddress): Promise<VaultRow>;
  compareAndSwap(address: VaultAddress, expected: VaultRow, next: VaultRow): Promise<boolean>;
  list(scope: Scope): AsyncIterable<VaultAddress>;
}
type VaultRows = Map<string, { address: VaultAddress; row: VaultRow }>;
export function createMemoryKmsVaultStorage(): KmsVaultStorage {
  const rows: VaultRows = new Map();
  return rowStorage(
    () => rows,
    () => {},
  );
}

/** Durable adapter for a single coordinator process. The synchronous CAS and atomic rename
 * follow the broker file-store convention. Distributed writers supply a transactional DB CAS. */
export function createFileKmsVaultStorage(path: string): KmsVaultStorage {
  function load(): VaultRows {
    try {
      return new Map(JSON.parse(readFileSync(path, "utf8")));
    } catch (error) {
      if (missing(error)) return new Map();
      throw error;
    }
  }
  return rowStorage(load, (rows) => writePrivateFile(path, Buffer.from(JSON.stringify([...rows]))));
}
function rowStorage(load: () => VaultRows, save: (rows: VaultRows) => void): KmsVaultStorage {
  const id = (a: VaultAddress) => JSON.stringify([a.tenantId, a.teamId, a.purpose, a.keyId]);
  const initial = { revision: 0, sealed: null };
  return {
    async read(a) {
      return { ...(load().get(id(a))?.row ?? initial) };
    },
    async compareAndSwap(a, expected, next) {
      const rows = load();
      const key = id(a);
      const current = rows.get(key)?.row ?? initial;
      if (current.revision !== expected.revision || current.sealed !== expected.sealed)
        return false;
      rows.set(key, { address: { ...a }, row: { ...next } });
      save(rows);
      return true;
    },
    async *list(scope) {
      for (const { address, row } of load().values()) {
        if (
          row.sealed !== null &&
          address.tenantId === scope.tenantId &&
          address.teamId === scope.teamId
        )
          yield { ...address };
      }
    },
  };
}
type SecretPurpose = Exclude<Purpose, "vault">;
export interface KmsVault extends GrantVault {
  putSecret(purpose: SecretPurpose, keyId: string, value: Secret): Promise<void>;
  getSecret(purpose: SecretPurpose, keyId: string): Promise<Secret | undefined>;
  deleteSecret(purpose: SecretPurpose, keyId: string): Promise<void>;
  rewrapAll(targetKekVersion: string | ((address: VaultAddress) => string)): Promise<void>;
}
export function createKmsVault(scope: Scope, kms: KmsProvider, storage: KmsVaultStorage): KmsVault {
  const { tenantId, teamId } = scope;
  const address = (purpose: Purpose, keyId: string): VaultAddress => ({
    tenantId,
    teamId,
    purpose,
    keyId,
  });
  async function load(a: VaultAddress) {
    const { revision, sealed } = await storage.read(a);
    if (sealed === null) return undefined;
    const bytes = await openRecord(kms, { ...a, revision }, deserializeRecord(sealed));
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } finally {
      bytes.fill(0);
    }
  }
  async function update(a: VaultAddress, value: string | null) {
    for (;;) {
      const current = await storage.read(a);
      if (value === null && current.sealed === null) return;
      const revision = current.revision + 1;
      if (!Number.isSafeInteger(revision)) throw new Error("Vault revision exhausted");
      let sealed: string | null = null;
      if (value !== null) {
        const bytes = Buffer.from(value);
        try {
          sealed = serializeRecord(await sealRecord(kms, { ...a, revision }, bytes));
        } finally {
          bytes.fill(0);
        }
      }
      if (await storage.compareAndSwap(a, current, { revision, sealed })) return;
    }
  }
  return {
    async get(key) {
      const text = await load(address("vault", grantId(key)));
      if (text === undefined) return undefined;
      const { refreshToken, scopes, connectedAt } = JSON.parse(text);
      return {
        refreshToken: secret(refreshToken),
        scopes,
        ...(connectedAt !== undefined && { connectedAt }),
      };
    },
    put: (key, grant) =>
      update(
        address("vault", grantId(key)),
        JSON.stringify({ ...grant, refreshToken: grant.refreshToken.expose() }),
      ),
    delete: (key) => update(address("vault", grantId(key)), null),
    putSecret: (purpose, keyId, value) => update(address(purpose, keyId), value.expose()),
    async getSecret(purpose, keyId) {
      const text = await load(address(purpose, keyId));
      return text === undefined ? undefined : secret(text);
    },
    deleteSecret: (purpose, keyId) => update(address(purpose, keyId), null),
    async rewrapAll(selectTarget) {
      for await (const a of storage.list({ tenantId, teamId })) {
        if (a.tenantId !== tenantId || a.teamId !== teamId)
          throw new Error("Unexpected vault scope");
        const current = await storage.read(a);
        if (current.sealed === null) continue;
        const ctx = { ...a, revision: current.revision };
        const sealed = deserializeRecord(current.sealed);
        assertContext(ctx, sealed);
        const target = typeof selectTarget === "string" ? selectTarget : selectTarget(a);
        if (sealed.wrapped.kekVersion === target) continue;
        const wrapped = await kms.rewrap(ctx, sealed.wrapped, target);
        await storage.compareAndSwap(a, current, {
          revision: current.revision,
          sealed: serializeRecord({ ...sealed, wrapped }),
        });
      }
    },
  };
}
