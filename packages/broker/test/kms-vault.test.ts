import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalKmsProvider } from "@agentrail/blobs";
import { expect, it } from "vitest";
import { grantId, secret } from "../src/index.ts";
import {
  createFileKmsVaultStorage,
  createKmsVault,
  createMemoryKmsVaultStorage,
  type VaultAddress,
} from "../src/kms-vault.ts";

const scope = { tenantId: "test-tenant", teamId: "test-team" };
const key = { issuer: "test-issuer", subject: "test-user", resource: "test-resource" };
const address: VaultAddress = { ...scope, purpose: "vault", keyId: grantId(key) };
const keys = new Map([
  ["v1", Buffer.alloc(32, 1)],
  ["v2", Buffer.alloc(32, 2)],
]);
const grant = {
  refreshToken: secret("test-token-private"),
  scopes: ["read"],
  connectedAt: "2025-01-01T00:00:00Z",
};

it("keeps grants and other secret purposes encrypted, redacts returned values and retains revision tombstones", async () => {
  const storage = createMemoryKmsVaultStorage();
  const kms = createLocalKmsProvider(keys);
  const vault = createKmsVault(scope, kms, storage);
  await vault.put(key, grant);
  for (const purpose of ["signing", "integration"] as const) {
    await vault.putSecret(purpose, "test-key", secret("test-token-material"));
    expect((await vault.getSecret(purpose, "test-key"))?.expose()).toBe("test-token-material");
    expect((await storage.read({ ...scope, purpose, keyId: "test-key" })).sealed).not.toContain(
      "test-token-material",
    );
  }
  const row = await storage.read(address);
  expect(row.sealed).not.toContain(grant.refreshToken.expose());
  const retrieved = await vault.get(key);
  expect(JSON.stringify(retrieved)).toContain("[redacted]");
  expect(retrieved?.refreshToken.expose()).toBe(grant.refreshToken.expose());
  for (const field of ["tenantId", "teamId"] as const) {
    const other = { ...scope, [field]: "test-other" };
    const sibling = createKmsVault(other, kms, storage);
    expect(await sibling.get(key)).toBeUndefined();
    await storage.compareAndSwap({ ...address, ...other }, { revision: 0, sealed: null }, row);
    await expect(sibling.get(key)).rejects.toThrow("context");
  }
  await vault.delete(key);
  expect(await vault.get(key)).toBeUndefined();
  await vault.put(key, grant);
  const current = await storage.read(address);
  expect(current.revision).toBe(3);
  await storage.compareAndSwap(address, current, { ...current, sealed: row.sealed });
  await expect(vault.get(key)).rejects.toThrow("context");
});

it("resumes partial rotation and preserves a concurrent replacement revision", async () => {
  const storage = createMemoryKmsVaultStorage();
  let active = "v1",
    calls = 0;
  const local = createLocalKmsProvider(keys, () => [active, "v1", "v2"]);
  const vault = createKmsVault(
    scope,
    {
      ...local,
      async rewrap(ctx, key, target) {
        calls++;
        if (calls === 2) throw new Error("test-interruption");
        const wrapped = await local.rewrap(ctx, key, target);
        if (calls === 3) await vault.putSecret("integration", "b", secret("test-token-new"));
        return wrapped;
      },
    },
    storage,
  );
  await vault.putSecret("signing", "a", secret("test-token-old"));
  await vault.putSecret("integration", "b", secret("test-token-old"));
  active = "v2";
  const signing = { ...scope, purpose: "signing" as const, keyId: "a" };
  const original = JSON.parse((await storage.read(signing)).sealed ?? "null");
  await expect(vault.rewrapAll("v2")).rejects.toThrow("test-interruption");
  const rotated = JSON.parse((await storage.read(signing)).sealed ?? "null");
  expect(rotated.wrapped.kekVersion).toBe("v2");
  expect(rotated.ciphertextAndTag).toBe(original.ciphertextAndTag);
  await vault.rewrapAll("v2");
  expect((await storage.read({ ...scope, purpose: "integration", keyId: "b" })).revision).toBe(2);
  const reopened = createKmsVault(
    scope,
    createLocalKmsProvider(new Map([...keys].filter(([version]) => version === "v2"))),
    storage,
  );
  expect((await reopened.getSecret("signing", "a"))?.expose()).toBe("test-token-old");
  expect((await reopened.getSecret("integration", "b"))?.expose()).toBe("test-token-new");
});

it("reopens durable grant rows and retains only ciphertext on disk", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-p3-31-vault-"));
  const path = join(dir, "vault.json");
  const kms = createLocalKmsProvider(keys);
  try {
    const vault = createKmsVault(scope, kms, createFileKmsVaultStorage(path));
    await vault.put(key, grant);
    await vault.putSecret("signing", "id", secret("test-signing-material"));
    await vault.rewrapAll("v2");
    const disk = readFileSync(path, "utf8");
    expect(disk).not.toContain("test-signing-material");
    expect(disk).not.toContain("test-token-private");
    const reopened = createKmsVault(scope, kms, createFileKmsVaultStorage(path));
    expect((await reopened.get(key))?.refreshToken.expose()).toBe(grant.refreshToken.expose());
    expect((await reopened.getSecret("signing", "id"))?.expose()).toBe("test-signing-material");
    await reopened.delete(key);
    expect(await createFileKmsVaultStorage(path).read(address)).toEqual({
      revision: 2,
      sealed: null,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
