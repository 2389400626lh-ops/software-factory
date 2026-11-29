import { randomBytes } from "node:crypto";
import { expect, it } from "vitest";
import {
  contextAad,
  createCloudKmsProvider,
  createHttpKmsProvider,
  createLocalKmsProvider,
  type KeyContext,
  openRecord,
  sealRecord,
} from "../src/index.ts";
import { credentials, fixture } from "./fixture.ts";

const ctx: KeyContext = {
  keyId: "test-id",
  purpose: "vault",
  revision: 1,
  teamId: "red",
  tenantId: "tenant",
};
const keys = new Map([
  ["test-old", Buffer.alloc(32, 1)],
  ["test-new", Buffer.alloc(32, 2)],
]);
it("opens an independent AES-GCM envelope vector and authenticates every expected context field", async () => {
  const kms = createLocalKmsProvider(keys);
  // Generated with Python cryptography AESGCM, independent of the Node crypto adapter.
  const sealed = {
    version: 1 as const,
    ctx,
    nonce: Buffer.alloc(12, 4),
    ciphertextAndTag: Buffer.from("344260b980ec627df666e4b6af595b1c0b3e6d3e89f5db83d9ef19", "hex"),
    wrapped: {
      kekVersion: "test-old",
      bytes: Buffer.from(
        "02020202020202020202020204d5ca4a4954c2fed0cfbfcb5fa4c1b1a1b6d2ece8b28e72de84e3f87bf8777cbd2a26d4597da598935fe512fc7a7119",
        "hex",
      ),
    },
  };
  expect(Buffer.from(await openRecord(kms, ctx, sealed)).toString()).toBe("test-record");
  for (const changed of [
    { tenantId: "other" },
    { teamId: "blue" },
    { purpose: "integration" as const },
    { keyId: "test-key" },
    { revision: 2 },
  ]) {
    const other = { ...ctx, ...changed };
    await expect(openRecord(kms, other, sealed)).rejects.toThrow();
    await expect(openRecord(kms, other, { ...sealed, ctx: other })).rejects.toThrow();
    const wrapped = await kms.wrap(other, Buffer.alloc(32, 3));
    await expect(openRecord(kms, other, { ...sealed, ctx: other, wrapped })).rejects.toThrow();
  }
  const wrapped = await kms.rewrap(ctx, sealed.wrapped, "test-new");
  expect(Buffer.from(await openRecord(kms, ctx, { ...sealed, wrapped })).toString()).toBe(
    "test-record",
  );
  sealed.ciphertextAndTag.writeUInt8(sealed.ciphertextAndTag.readUInt8(0) ^ 1, 0);
  await expect(openRecord(kms, ctx, sealed)).rejects.toThrow();
  const a = await sealRecord(kms, ctx, Buffer.from("test-record"));
  const b = await sealRecord(kms, ctx, Buffer.from("test-record"));
  expect(a.nonce).not.toEqual(b.nonce);
  expect(await kms.unwrap(ctx, a.wrapped)).not.toEqual(await kms.unwrap(ctx, b.wrapped));
});

it("speaks AWS KMS JSON RPC with signed headers, immutable key IDs and authenticated contexts", async () => {
  const calls: string[] = [];
  const records = new Map<string, { context: string; plaintext: string; key: string }>();
  let outage = false;
  const server = await fixture((req, res, bytes) => {
    if (outage) {
      res.writeHead(503).end("test-private-error");
      return;
    }
    const body = JSON.parse(bytes.toString());
    const context = JSON.stringify(body.EncryptionContext);
    expect(req.headers.authorization).toContain("x-amz-target");
    expect(req.headers["content-type"]).toBe("application/x-amz-json-1.1");
    const action = String(req.headers["x-amz-target"]).slice("TrentService.".length);
    calls.push(action);
    if (action === "Decrypt") {
      const row = records.get(body.CiphertextBlob);
      if (row?.context !== context || row?.key !== body.KeyId) res.writeHead(400).end();
      else res.end(JSON.stringify({ KeyId: row.key, Plaintext: row.plaintext }));
      return;
    }
    expect(["GenerateDataKey", "Encrypt"]).toContain(action);
    if (action === "GenerateDataKey") expect(body.KeySpec).toBe("AES_256");
    expect(body.EncryptionContext).toEqual({ ...ctx, revision: "1" });
    const plaintext = body.Plaintext ?? randomBytes(32).toString("base64");
    const ciphertext = randomBytes(40).toString("base64");
    records.set(ciphertext, { context, plaintext, key: body.KeyId });
    res.end(
      JSON.stringify({
        KeyId: body.KeyId,
        CiphertextBlob: ciphertext,
        ...(action === "GenerateDataKey" && { Plaintext: plaintext }),
      }),
    );
  });
  try {
    const kms = createHttpKmsProvider({
      endpoint: server.endpoint,
      region: "us-east-1",
      credentials,
      testLoopback: true,
      policy: () => [...keys.keys()],
    });
    const sealed = await sealRecord(kms, ctx, Buffer.from("test-signing"));
    await expect(kms.decryptDataKey({ ...ctx, teamId: "other" }, sealed.wrapped)).rejects.toThrow(
      "400",
    );
    const wrapped = await kms.rewrap(ctx, sealed.wrapped, "test-new");
    expect(Buffer.from(await openRecord(kms, ctx, { ...sealed, wrapped })).toString()).toBe(
      "test-signing",
    );
    expect(calls).toContain("Encrypt");
    outage = true;
    await expect(sealRecord(kms, ctx, Buffer.from("test-secret"))).rejects.toThrow(
      "KMS request failed (503)",
    );
  } finally {
    await server.close();
  }
});

it("uses the versioned Cloud KMS encrypt resource and key-level decrypt with bound AAD", async () => {
  const version =
    "projects/test/locations/global/keyRings/test/cryptoKeys/test/cryptoKeyVersions/1";
  const records = new Map<string, { aad: string; dek: string }>();
  const server = await fixture((req, res, bytes) => {
    expect(req.headers.authorization).toBe("Bearer test-token-cloud");
    const body = JSON.parse(bytes.toString());
    if (req.url === `/v1/${version}:encrypt`) {
      expect(
        Buffer.from(body.additionalAuthenticatedData, "base64").subarray(0, contextAad(ctx).length),
      ).toEqual(contextAad(ctx));
      const wrapped = randomBytes(40).toString("base64");
      records.set(wrapped, { aad: body.additionalAuthenticatedData, dek: body.plaintext });
      res.end(JSON.stringify({ name: version, ciphertext: wrapped }));
      return;
    }
    expect(req.url).toBe(
      "/v1/projects/test/locations/global/keyRings/test/cryptoKeys/test:decrypt",
    );
    const row = records.get(body.ciphertext);
    if (!row || row.aad !== body.additionalAuthenticatedData) res.writeHead(400).end();
    else res.end(JSON.stringify({ plaintext: row.dek }));
  });
  try {
    const kms = createCloudKmsProvider({
      endpoint: server.endpoint,
      testLoopback: true,
      accessToken: async () => "test-token-cloud",
      policy: () => [version],
    });
    const sealed = await sealRecord(kms, ctx, Buffer.from("test-value"));
    expect(Buffer.from(await openRecord(kms, ctx, sealed)).toString()).toBe("test-value");
    await expect(kms.decryptDataKey({ ...ctx, revision: 2 }, sealed.wrapped)).rejects.toThrow(
      "400",
    );
  } finally {
    await server.close();
  }
});
