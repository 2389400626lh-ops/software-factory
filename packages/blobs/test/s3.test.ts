import { blobLedger, blobLocks, collectExpired } from "@agentrail/workflow";
import { expect, it } from "vitest";
import { type BlobTarget, createHostedBlobStore, createStsAssumer } from "../src/index.ts";
import { digest } from "../src/sigv4.ts";
import { credentials, fixture } from "./fixture.ts";

const base: BlobTarget = {
  bucket: "test-bucket",
  prefix: "/factory/",
  authRef: "test-role",
  region: "us-east-1",
  endpoint: "https://s3.us-east-1.amazonaws.com",
  encryption: { mode: "AES256" },
};
const scope = { tenantId: "t-1", teamId: "team/1" };
const binding = { provider: "s3" as const, credentials };
const hash = `sha256:${digest("test")}`;
it("validates endpoint, scope, encryption capability and all DNS answers before dialing", async () => {
  const make = (endpoint: string) =>
    createHostedBlobStore({ ...scope, target: { ...base, endpoint }, binding });
  for (const endpoint of [
    "http://s3.us-east-1.amazonaws.com",
    "https://s3.us-east-1.amazonaws.com.evil.test",
    "https://user@s3.us-east-1.amazonaws.com",
    "https://s3.us-east-1.amazonaws.com?",
    "https://s3.us-east-1.amazonaws.com/#",
    "https://s3.us-east-1.amazonaws.com:999",
    "https://s3.us-east-1.amazonaws.com/a/..",
    "https://127.0.0.1",
    "https://[::1]",
    "http://127.0.0.1:1234",
  ])
    expect(() => make(endpoint)).toThrow();
  expect(() => createHostedBlobStore({ ...scope, teamId: "..", target: base, binding })).toThrow();
  for (const prefix of ["base/../other", "base/%2f", "base//nested", "base/*"])
    expect(() =>
      createHostedBlobStore({ ...scope, target: { ...base, prefix }, binding }),
    ).toThrow();
  const accountId = "a".repeat(32);
  const r2 = { provider: "r2" as const, accountId, credentials };
  const target = {
    ...base,
    region: "auto",
    endpoint: `https://${accountId}.r2.cloudflarestorage.com`,
    encryption: { mode: "bucket-default" as const },
  };
  expect(createHostedBlobStore({ ...scope, target, binding: r2 })).toBeDefined();
  expect(() =>
    createHostedBlobStore({
      ...scope,
      target: { ...target, encryption: { mode: "aws:kms", kmsKeyId: "test-key" } },
      binding: r2,
    }),
  ).toThrow();
  for (const address of [
    "10.0.1.4",
    "172.31.1.1",
    "192.168.0.1",
    "169.254.169.254",
    "127.3.2.1",
    "::1",
    "fc00::1",
    "fe80::1",
    "::ffff:10.1.1.1",
  ]) {
    const store = createHostedBlobStore({
      ...scope,
      binding,
      target: base,
      lookup: async () => [{ address: "8.8.8.8" }, { address }],
    });
    await expect(store.has(hash)).rejects.toThrow("destination refused");
  }
});

it("scopes keys and STS sessions, pins bucket owner, verifies new and duplicate writes and deletes all versions", async () => {
  const owner = "111122223333";
  const key = `factory/t-1/team%2F1/blobs/${hash.slice(7)}`;
  const sessionPolicies = new Map<string, string>();
  const versions = new Set(["first", "+second/=", "marker"]);
  let stored: Buffer | undefined,
    corrupt = false,
    failDelete = true;
  const server = await fixture((req, res, body) => {
    if (req.method === "POST") {
      const form = new URLSearchParams(body.toString());
      expect(form.get("Action")).toBe("AssumeRole");
      expect(req.headers.authorization).toContain("/sts/aws4_request");
      if (form.get("ExternalId") !== "test-external") {
        res.writeHead(403).end();
        return;
      }
      const policy = JSON.parse(form.get("Policy") ?? "");
      const prefix = policy.Statement[1].Condition.StringLike["s3:prefix"].slice(0, -1);
      expect(policy.Statement[0].Resource).toBe(`arn:aws:s3:::test-bucket/${prefix}*`);
      const token = `test-session-${sessionPolicies.size}`;
      sessionPolicies.set(token, prefix);
      res.end(
        `<AssumeRoleResponse><AssumeRoleResult><Credentials><AccessKeyId>test-role</AccessKeyId><SecretAccessKey>test-secret</SecretAccessKey><SessionToken>${token}</SessionToken></Credentials></AssumeRoleResult></AssumeRoleResponse>`,
      );
      return;
    }
    expect(req.headers.authorization).toContain("x-amz-expected-bucket-owner");
    const url = new URL(req.url ?? "/", server.endpoint);
    const object =
      url.searchParams.get("prefix") ??
      decodeURIComponent(url.pathname.slice("/test-bucket/".length));
    const prefix = sessionPolicies.get(String(req.headers["x-amz-security-token"]));
    if (
      req.headers["x-amz-expected-bucket-owner"] !== owner ||
      !prefix ||
      !object.startsWith(prefix)
    ) {
      res.writeHead(403).end();
      return;
    }
    if (url.searchParams.has("list-type")) {
      res.end(
        `<ListBucketResult><Prefix>${object}</Prefix><KeyCount>0</KeyCount></ListBucketResult>`,
      );
      return;
    }
    if (object !== key) {
      res.writeHead(404).end();
      return;
    }
    if (url.searchParams.has("versions")) {
      const entries = [...versions].slice(0, 2).map((id) => {
        const tag = id === "marker" ? "DeleteMarker" : "Version";
        return `<${tag}><Key>${key}</Key><VersionId>${id}</VersionId></${tag}>`;
      });
      res.end(
        `<ListVersionsResult><IsTruncated>${versions.size > 2}</IsTruncated>${entries.join("")}</ListVersionsResult>`,
      );
      return;
    }
    switch (req.method) {
      case "PUT":
        expect(req.headers["if-none-match"]).toBe("*");
        expect(req.headers["x-amz-server-side-encryption"]).toBe("AES256");
        if (stored) res.writeHead(412).end();
        else {
          stored = body;
          res.end();
        }
        break;
      case "GET":
      case "HEAD":
        if (!stored) res.writeHead(403).end();
        else res.writeHead(200, { "content-type": "text/plain" }).end(corrupt ? "oops" : stored);
        break;
      case "DELETE": {
        const id = url.searchParams.get("versionId") ?? "";
        if (failDelete && id === "+second/=") {
          res.writeHead(503).end();
          break;
        }
        versions.delete(id);
        if (!versions.size) stored = undefined;
        res.writeHead(204).end();
        break;
      }
    }
  });
  try {
    const assumeRole = createStsAssumer({
      region: base.region,
      endpoint: server.endpoint,
      testLoopback: true,
      credentials,
    });
    const customer = {
      provider: "customer-s3" as const,
      roleArn: `arn:aws:iam::${owner}:role/test-role`,
      tenantId: scope.tenantId,
      externalId: "test-external",
      assumeRole,
    };
    const target = { ...base, endpoint: server.endpoint, expectedBucketOwner: owner };
    const opts = { ...scope, target, testLoopback: true, maxBytes: 4, binding: customer };
    const store = createHostedBlobStore(opts);
    expect(() =>
      createHostedBlobStore({ ...opts, target: { ...base, endpoint: server.endpoint } }),
    ).toThrow();
    expect(() =>
      createHostedBlobStore({ ...opts, binding: { ...customer, externalId: "" } }),
    ).toThrow();
    expect(() => createHostedBlobStore({ ...opts, tenantId: "sibling" })).toThrow();
    await expect(
      createHostedBlobStore({ ...opts, binding: { ...customer, externalId: "test-other" } }).has(
        hash,
      ),
    ).rejects.toThrow("STS");
    await expect(
      createHostedBlobStore({
        ...opts,
        target: { ...target, expectedBucketOwner: "999999999999" },
      }).has(hash),
    ).rejects.toThrow("403");
    const wrongPrefix = createHostedBlobStore({
      ...opts,
      binding: {
        ...customer,
        assumeRole: (input) => assumeRole({ ...input, prefix: "other-team" }),
      },
    });
    await expect(wrongPrefix.has(hash)).rejects.toThrow("403");
    await expect(store.put("12345", "text/plain")).rejects.toThrow("size limit");
    expect(await store.has(hash)).toBe(false);
    corrupt = true;
    await expect(store.put("test", "text/plain")).rejects.toThrow("digest");
    await expect(store.put("test", "text/plain")).rejects.toThrow("digest");
    await expect(store.get(hash)).rejects.toThrow("digest");
    corrupt = false;
    expect(await store.put("test", "text/plain")).toBe(hash);
    expect(new TextDecoder().decode((await store.get(hash))?.content)).toBe("test");
    expect(await createHostedBlobStore({ ...opts, teamId: "other-team" }).get(hash)).toBeNull();
    expect(
      await createHostedBlobStore({
        ...opts,
        tenantId: "other-tenant",
        binding: { ...customer, tenantId: "other-tenant" },
      }).has(hash),
    ).toBe(false);
    await expect(store.remove(hash)).rejects.toThrow("503");
    expect(versions.has("first")).toBe(false);
    failDelete = false;
    const ledger = blobLedger();
    ledger.expire({ sha256: hash, reason: "retention", tombstonedAt: "2025-01-01T00:00:00Z" });
    ledger.inventory("test:1");
    const lock = blobLocks();
    const collect = () =>
      collectExpired(hash, (h, work) => lock([h], () => work(ledger)), store.remove);
    const hold = lock([hash], async () => ledger.hold(hash, "test-hold", true));
    const collecting = collect();
    await hold;
    expect(await collecting).toBe(false);
    expect(versions.size).toBe(2);
    await lock([hash], async () => ledger.hold(hash, "test-hold", false));
    expect(await collect()).toBe(true);
    await store.remove(hash);
    expect(versions.size).toBe(0);
    expect(await store.has(hash)).toBe(false);
  } finally {
    await server.close();
  }
});

it("refuses redirects and enforces the streaming read limit", async () => {
  const calls: string[] = [];
  const store = createHostedBlobStore({
    ...scope,
    target: { ...base, endpoint: "http://127.0.0.1" },
    binding,
    maxBytes: 3,
    testLoopback: true,
    fetch: async (_url, init) => {
      calls.push(init.redirect ?? "");
      return calls.length === 1
        ? new Response(null, { status: 307, headers: { location: "http://127.0.0.1" } })
        : new Response("toolong");
    },
  });
  await expect(store.get(hash)).rejects.toThrow("redirect");
  await expect(store.get(hash)).rejects.toThrow("limit");
  expect(calls).toEqual(["manual", "manual"]);
});

it("round-trips R2 bytes with path-style auto-region signing and treats delete 404 as success", async () => {
  let stored: Buffer | undefined;
  const server = await fixture((req, res, body) => {
    expect(req.headers.authorization).toContain("/auto/s3/aws4_request");
    expect(req.headers["x-amz-expected-bucket-owner"]).toBeUndefined();
    expect(req.url).toBe(`/test-bucket/factory/t-1/team%252F1/blobs/${hash.slice(7)}`);
    switch (req.method) {
      case "PUT":
        stored = body;
        res.end();
        break;
      case "GET":
        if (stored) res.end(stored);
        else res.writeHead(404).end();
        break;
      case "DELETE":
        res.writeHead(stored ? 204 : 404).end();
        stored = undefined;
        break;
      default:
        res.writeHead(405).end();
    }
  });
  try {
    const store = createHostedBlobStore({
      ...scope,
      testLoopback: true,
      binding: { provider: "r2", accountId: "a".repeat(32), credentials },
      target: {
        ...base,
        endpoint: server.endpoint,
        region: "auto",
        encryption: { mode: "bucket-default" },
      },
    });
    expect(await store.put(Buffer.from("test"), "text/plain")).toBe(hash);
    await store.delete(hash);
    await store.delete(hash);
    expect(await store.get(hash)).toBeNull();
  } finally {
    await server.close();
  }
});
