// Published RFC 8188 §3.1, RFC 8291 §5 / Appendix A and RFC 8292 §2 test vectors.
import { describe, expect, it } from "vitest";
import { encodeFinalRecord } from "../src/aes128gcm.ts";
import { createVapidSigner } from "../src/index.ts";
import { encryptPushMessage } from "../src/push-encryption.ts";
import { receiver } from "./push-fixture.ts";

const bytes = (value: string) => new Uint8Array(Buffer.from(value, "base64url"));
const url64 = (value: Uint8Array) => Buffer.from(value).toString("base64url");
const text = (value: string) => new TextEncoder().encode(value);

const senderPublic = bytes(
  "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
);
const senderJwk = {
  kty: "EC",
  crv: "P-256",
  x: url64(senderPublic.slice(1, 33)),
  y: url64(senderPublic.slice(33)),
  d: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
};
async function verifyJwt(jwt: string, publicKey: string) {
  const [header = "", claims = "", signature = ""] = jwt.split(".");
  const key = await crypto.subtle.importKey(
    "raw",
    bytes(publicKey),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );
  expect(
    await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      bytes(signature),
      text(`${header}.${claims}`),
    ),
  ).toBe(true);
  expect(JSON.parse(new TextDecoder().decode(bytes(header)))).toEqual({ typ: "JWT", alg: "ES256" });
  return JSON.parse(new TextDecoder().decode(bytes(claims)));
}

describe("Web Push RFC vectors", () => {
  it("encodes the RFC 8188 §3.1 final record", async () => {
    const body = await encodeFinalRecord(
      text("I am the walrus"),
      bytes("yqdlZ-tYemfogSmv7Ws5PQ"),
      bytes("I1BsxtFttlv3u_Oo94xnmw"),
      new Uint8Array(),
    );
    expect(url64(body)).toBe(
      "I1BsxtFttlv3u_Oo94xnmwAAEAAA-NAVub2qFgBEuQKRapoZu-IxkIva3MEB1PD-ly8Thjg",
    );
  });

  it("reproduces the RFC 8291 §5 encrypted HTTP body", async () => {
    const privateKey = await crypto.subtle.importKey(
      "jwk",
      senderJwk,
      { name: "ECDH", namedCurve: "P-256" },
      false,
      ["deriveBits"],
    );
    const body = await encryptPushMessage(
      text("When I grow up, I want to be a watermelon"),
      receiver,
      {
        privateKey,
        publicKey: senderPublic,
        salt: bytes("DGv6ra1nlYgDCS1FRnbzlw"),
      },
    );
    expect(url64(body)).toBe(
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml" +
        "mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT" +
        "pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    );
  });

  it("matches the RFC 8292 §2 claims and signs with the advertised P-256 key", async () => {
    const claims = {
      aud: "https://push.example.net",
      exp: 1453523768,
      sub: "mailto:push@example.com",
    };
    const vector =
      "eyJ0eXAiOiJKV1QiLCJhbGciOiJFUzI1NiJ9.eyJhdWQiOiJodHRwczovL3" +
      "B1c2guZXhhbXBsZS5uZXQiLCJleHAiOjE0NTM1MjM3NjgsInN1YiI6Im1ha" +
      "Wx0bzpwdXNoQGV4YW1wbGUuY29tIn0.i3CYb7t4xfxCDquptFOepC9GAu_H" +
      "LGkMlMuCGSK2rpiUfnK9ojFwDXb1JrErtmysazNjjvW2L9OkSSHzvoD1oA";
    const vectorKey =
      "BA1Hxzyi1RUM1b5wjxsn7nGxAszw2u61m164i3MrAIxHF6YK5h4SDYic-dRuU_RCPCfA5aq9ojSwk5Y2EmClBPs";
    expect(await verifyJwt(vector, vectorKey)).toEqual(claims);

    const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ]);
    const signer = await createVapidSigner({
      privateKey: await crypto.subtle.exportKey("jwk", key.privateKey),
      subject: claims.sub,
    });
    const header = await signer.authorization(
      "https://push.example.net/p/browser-subscription",
      (claims.exp - 12 * 60 * 60) * 1000,
    );
    const [, jwt = "", publicKey = ""] = /^vapid t=([^,]+), k=(\S+)$/.exec(header) ?? [];
    expect(publicKey).toBe(
      url64(new Uint8Array(await crypto.subtle.exportKey("raw", key.publicKey))),
    );
    expect(await verifyJwt(jwt, publicKey)).toEqual(claims);
  });
});
