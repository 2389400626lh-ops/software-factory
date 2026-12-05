import { describe, expect, it } from "vitest";
import { generatePkcePair, generateState, parseSsoCallbackUrl } from "../src/auth/pkce.ts";

const redirect = "dev.agentrail.factory://auth/callback";
const state = "test-sso-state";
const rfcBytes = Uint8Array.of(
  116,
  24,
  223,
  180,
  151,
  153,
  224,
  37,
  79,
  250,
  96,
  125,
  216,
  173,
  187,
  186,
  22,
  212,
  37,
  77,
  105,
  214,
  191,
  240,
  91,
  88,
  5,
  88,
  83,
  132,
  141,
  121,
);

describe("mobile SSO PKCE", () => {
  for (const subtle of [globalThis.crypto.subtle, null]) {
    it(`matches RFC 7636 Appendix B using ${subtle ? "Web Crypto" : "the SHA-256 fallback"}`, async () => {
      expect(await generatePkcePair(() => rfcBytes, subtle)).toEqual({
        verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
        challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      });
    });
  }

  it("generates separate URL-safe state and verifier values", async () => {
    const first = generateState();
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(generateState()).not.toBe(first);
    const { verifier, challenge } = await generatePkcePair();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43,64}$/);
    expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(verifier).not.toBe(first);
  });

  it("accepts the exact custom or HTTPS redirect and matching state", () => {
    for (const uri of [redirect, "https://factory.example/auth/callback"]) {
      expect(parseSsoCallbackUrl(`${uri}?state=${state}&code=test-code_123`, uri, state)).toEqual({
        code: "test-code_123",
      });
    }
  });

  it.each([
    "https://auth/callback",
    "dev.agentrail.factory://other/callback",
    "dev.agentrail.factory://auth:123/callback",
    "dev.agentrail.factory://user@auth/callback",
    "dev.agentrail.factory://auth/other",
    "dev.agentrail.factory://auth/a/../callback",
    "dev.agentrail.factory://auth/%63allback",
    "dev.agentrail.factory:///auth/callback",
  ])("rejects a different or noncanonical callback: %s", (uri) => {
    expect(
      parseSsoCallbackUrl(`${uri}?state=${state}&code=test-code`, redirect, state),
    ).toBeUndefined();
  });

  it.each([
    "",
    "state=other&code=test-code",
    "code=test-code",
    `state=${state}`,
    `state=${state}&code=`,
    `state=${state}&code=test+code`,
    `state=${state}&code=test%2Fcode`,
    `state=${state}&code=test=code`,
    `state=${state}&code=%zz`,
    `state=${state}&code=test-code&code=other`,
    `state=${state}&st%61te=${state}&code=test-code`,
    `state=${state}&code=test-code&error=`,
    `state=${state}&code=test-code&error_description=denied`,
    `state=${state}&code=test-code#`,
  ])("rejects invalid callback parameters: %s", (query) => {
    expect(parseSsoCallbackUrl(`${redirect}?${query}`, redirect, state)).toBeUndefined();
  });
});
