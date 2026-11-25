/**
 * Diagnostics in the manifest flow never carry a credential (P1-R1a APP-01): refused
 * credential-bearing requests report the status and local guidance, and every error message
 * passes through a scrubber for credential-shaped text.
 */
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { describeFetchError, scrubSecrets } from "../src/http.ts";
import { exchangeManifestCode, listInstallations, secret } from "../src/index.ts";
import { appError } from "../src/result.ts";

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

const host = {
  apiBaseUrl: "https://forge.example.test/api/v3",
  webBaseUrl: "https://forge.example.test",
};

describe("refused requests", () => {
  it("the code exchange quotes neither the forge's message nor its reason phrase", async () => {
    const code = "test0code0r1b0echo";
    for (const status of [404, 422, 500, 502]) {
      const result = await exchangeManifestCode(secret(code), {
        host,
        fetch: async () =>
          Response.json(
            { message: `conversion ${code} not found`, documentation_url: `/x/${code}` },
            { status, statusText: `Bad ${code}` },
          ),
      });
      if (result.ok) throw new Error("expected a refusal");
      expect(result.error.status).toBe(status);
      expect(result.error.message).toContain(`HTTP ${status}`);
      expect(JSON.stringify(result.error)).not.toContain(code);
    }
  });

  it("the installation lookup quotes neither the forge's message nor the JWT it sent", async () => {
    let sent = "";
    const result = await listInstallations({
      app: { apiBaseUrl: host.apiBaseUrl, clientId: "Iv1.test", privateKey: secret(pem) },
      fetch: async (_url, init) => {
        sent = new Headers(init.headers).get("authorization") ?? "";
        return Response.json({ message: `bad credentials: ${sent}` }, { status: 401 });
      },
    });
    if (result.ok) throw new Error("expected a refusal");
    expect(sent).toMatch(/^Bearer eyJ/);
    expect(result.error.status).toBe(401);
    expect(result.error.message).toContain("private key");
    expect(result.error.message).not.toContain(sent.slice("Bearer ".length));
    expect(result.error.message).not.toContain("bad credentials");
  });
});

describe("scrubSecrets", () => {
  it("redacts credential shapes and leaves ordinary text", () => {
    const jwt = "eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiJ0ZXN0In0.c2lnbmF0dXJl";
    const pemText = "-----BEGIN RSA PRIVATE KEY-----\nTESTKEY\n-----END RSA PRIVATE KEY-----";
    for (const secretText of [
      jwt,
      pemText,
      `ghs_${"A1".repeat(18)}`,
      `ghp_${"b2".repeat(18)}`,
      `github_pat_${"C3_".repeat(10)}`,
      "0123456789abcdef0123456789abcdef01234567",
      "v1.0123456789abcdef0123456789abcdef01234567",
    ]) {
      const out = scrubSecrets(`before ${secretText} after`);
      expect(out, secretText).toBe("before [redacted] after");
    }
    expect(scrubSecrets("key: -----BEGIN PRIVATE KEY-----\nTESTKEY-cut-short")).toBe(
      "key: [redacted]",
    );
    const plain = "could not write /tmp/sf-p1-f4/agentrail-factory-1a2b3c4d@github.com.json";
    expect(scrubSecrets(plain)).toBe(plain);
  });

  it("every error the package builds goes through it", () => {
    expect(appError("github_error", "echo ghs_0123456789abcdefABCDEF", 500).message).toBe(
      "echo [redacted]",
    );
  });

  it("a fetch error is named only by a plain name and a system code", () => {
    const odd = new Error("x");
    odd.name = "https://forge/app-manifests/test0code/conversions";
    expect(describeFetchError(odd)).toBe("Error");
    const refused = Object.assign(new TypeError("fetch failed"), {
      cause: { code: "ECONNREFUSED" },
    });
    expect(describeFetchError(refused)).toBe("TypeError, ECONNREFUSED");
  });
});
