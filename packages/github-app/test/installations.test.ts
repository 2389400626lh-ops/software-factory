import { createPrivateKey, generateKeyPairSync, verify } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildManifest,
  listInstallations,
  pkcs1ToPkcs8,
  secret,
  signAppJwt,
  waitForInstallation,
} from "../src/index.ts";
import { nextLink } from "../src/installations.ts";
import { type FakeApp, type FakeGitHub, startFakeGitHub } from "../src/testing/index.ts";
import { fakePem } from "./support.ts";

let fake: FakeGitHub;
let app: FakeApp;

beforeEach(async () => {
  fake = await startFakeGitHub();
  const manifest = buildManifest({
    name: "test-factory",
    redirectUrl: "http://127.0.0.1:1/callback",
  });
  if (!manifest.ok) throw new Error(manifest.error.message);
  app = fake.registerApp(manifest.value);
});
afterEach(async () => {
  await fake.close();
});

function credentialsOf(a: FakeApp) {
  return { apiBaseUrl: fake.host.apiBaseUrl, clientId: a.clientId, privateKey: secret(a.pem) };
}

function decode(part: string | undefined): Record<string, unknown> {
  return JSON.parse(Buffer.from(part ?? "", "base64url").toString("utf8")) as Record<
    string,
    unknown
  >;
}

describe("signAppJwt", () => {
  it("signs an RS256 JWT with backdated iat and a short expiry", async () => {
    const now = Date.UTC(2026, 10, 24, 12, 0, 0);
    const jwt = await signAppJwt({ issuer: app.clientId, privateKey: secret(app.pem), now });
    if (!jwt.ok) throw new Error(jwt.error.message);
    const [header, payload, signature] = jwt.value.expose().split(".");
    expect(decode(header)).toEqual({ alg: "RS256", typ: "JWT" });
    expect(decode(payload)).toEqual({
      iat: now / 1000 - 60,
      exp: now / 1000 + 540,
      iss: app.clientId,
    });
    const valid = verify(
      "sha256",
      Buffer.from(`${header}.${payload}`),
      app.publicKeyPem,
      Buffer.from(signature ?? "", "base64url"),
    );
    expect(valid).toBe(true);
    expect(String(jwt.value)).toBe("[redacted]");
  });

  it("caps the lifetime at GitHub's ten minutes", async () => {
    const jwt = await signAppJwt({
      issuer: 7,
      privateKey: secret(app.pem),
      now: 0,
      lifetimeSeconds: 3600,
    });
    if (!jwt.ok) throw new Error(jwt.error.message);
    expect(decode(jwt.value.expose().split(".")[1])).toMatchObject({ exp: 600, iss: "7" });
  });

  it("accepts a PKCS#8 key as well as GitHub's PKCS#1", async () => {
    const pkcs8 = createPrivateKey(app.pem).export({ type: "pkcs8", format: "pem" }).toString();
    const jwt = await signAppJwt({ issuer: "x", privateKey: secret(pkcs8) });
    expect(jwt.ok).toBe(true);
  });

  it("wraps PKCS#1 into exactly the PKCS#8 bytes Node produces", () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pkcs1 = new Uint8Array(privateKey.export({ type: "pkcs1", format: "der" }));
    const pkcs8 = new Uint8Array(privateKey.export({ type: "pkcs8", format: "der" }));
    expect(Buffer.from(pkcs1ToPkcs8(pkcs1)).equals(Buffer.from(pkcs8))).toBe(true);
  });

  it("returns invalid_private_key for garbage without quoting it", async () => {
    for (const pem of [
      "not a key",
      fakePem("test-garbage-AAAA"),
      fakePem("AAAA", "RSA PRIVATE KEY", "PRIVATE KEY"),
    ]) {
      const jwt = await signAppJwt({ issuer: "x", privateKey: secret(pem) });
      expect(jwt.ok).toBe(false);
      if (!jwt.ok) {
        expect(jwt.error.code).toBe("invalid_private_key");
        expect(jwt.error.message).not.toContain("garbage");
        expect(jwt.error.message).not.toContain("AAAA");
      }
    }
  });
});

describe("installations", () => {
  it("finds the installation once the owner installs the app", async () => {
    fake.behaviour.installationsVisibleAfter = 2;
    const id = fake.addInstallation(app, "test-owner");
    const found = await waitForInstallation({
      app: credentialsOf(app),
      intervalMs: 1,
      timeoutMs: 5000,
    });
    if (!found.ok) throw new Error(found.error.message);
    expect(found.value).toEqual({
      id,
      appId: app.id,
      account: "test-owner",
      targetType: "User",
      repositorySelection: "selected",
    });
    expect(fake.installationCalls.length).toBe(3);
    expect(fake.installationCalls.every((c) => c.authorized)).toBe(true);
  });

  it("filters by account, case-insensitively", async () => {
    fake.addInstallation(app, "someone-else");
    const id = fake.addInstallation(app, "Acme-Co", "Organization");
    const found = await waitForInstallation({
      app: credentialsOf(app),
      account: "acme-co",
      intervalMs: 1,
    });
    expect(found.ok && found.value.id).toBe(id);
  });

  it("follows pagination within the API origin only", async () => {
    fake.behaviour.installationsPageSize = 1;
    for (const account of ["a", "b", "c"]) fake.addInstallation(app, account);
    const all = await listInstallations({ app: credentialsOf(app) });
    expect(all.ok && all.value.map((i) => i.account)).toEqual(["a", "b", "c"]);

    fake.behaviour.foreignNextLink = true;
    const first = await listInstallations({ app: credentialsOf(app) });
    expect(first.ok && first.value.map((i) => i.account)).toEqual(["a"]);
    expect(
      nextLink('<https://evil.example/app/installations?page=2>; rel="next"', fake.origin),
    ).toBeNull();
  });

  it("fails at once on a 401 (wrong key)", async () => {
    const other = fake.registerApp({ ...app.manifest, name: "other-app" });
    const found = await waitForInstallation({
      app: { ...credentialsOf(app), privateKey: secret(other.pem) },
      intervalMs: 1,
      timeoutMs: 5000,
    });
    expect(found.ok ? "ok" : [found.error.code, found.error.status]).toEqual(["github_error", 401]);
    expect(fake.installationCalls).toHaveLength(1);
  });

  it("retries 5xx and 429 answers until the deadline", async () => {
    fake.behaviour.installationsFailures = [502, 429];
    const id = fake.addInstallation(app, "test-owner");
    const found = await waitForInstallation({
      app: credentialsOf(app),
      intervalMs: 1,
      timeoutMs: 5000,
    });
    expect(found.ok && found.value.id).toBe(id);
    expect(fake.installationCalls.map((c) => c.status)).toEqual([502, 429, 200]);
  });

  it("times out, and stops on abort", async () => {
    const timedOut = await waitForInstallation({
      app: credentialsOf(app),
      intervalMs: 5,
      timeoutMs: 30,
    });
    expect(timedOut.ok ? "ok" : timedOut.error.code).toBe("timeout");

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    const aborted = await waitForInstallation({
      app: credentialsOf(app),
      intervalMs: 5000,
      timeoutMs: 60_000,
      signal: controller.signal,
    });
    expect(aborted.ok ? "ok" : aborted.error.code).toBe("aborted");
  });
});
