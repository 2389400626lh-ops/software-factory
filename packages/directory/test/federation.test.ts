import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { inflateRawSync } from "node:zlib";
import { expect, it } from "vitest";
import { SignedXml } from "xml-crypto";
import { discoverOidcConnection, oidcAdapter, samlAdapter, transactions } from "../src/index.ts";

const ctx = {
  tenantId: "tenant",
  teamId: "team",
  connectionId: "connection",
  browserId: "test-browser",
};
const ms = Date.parse("2026-10-01T12:00:00Z"),
  time = ms / 1000;
for (const alg of ["RS256", "ES256"] as const)
  it(`checks PKCE, state, audience and shared-tenant claims for ${alg}`, async () => {
    const keys =
      alg === "RS256"
        ? generateKeyPairSync("rsa", { modulusLength: 2048 })
        : generateKeyPairSync("ec", { namedCurve: "P-256" });
    const issuer =
      alg === "RS256"
        ? "https://accounts.google.com"
        : "https://login.microsoftonline.com/test-tenant/v2.0";
    const name = alg === "RS256" ? "hd" : "tid",
      conf = {
        issuer,
        clientId: "app",
        redirectUri: "https://sp.test/cb",
        authorizationEndpoint: "https://idp.test/auth",
        tenantClaim: { name, value: "test-tenant" } as const,
        jwks: async () => [{ ...keys.publicKey.export({ format: "jwk" }), kid: "id" }],
      };
    let jwt = "",
      challenge = "";
    const adapter = oidcAdapter(
      {
        ...conf,
        exchange: async ({ verifier }) => {
          expect(createHash("sha256").update(verifier).digest("base64url")).toBe(challenge);
          return jwt;
        },
      },
      () => ms,
    );
    async function login(delta: object = {}, browser = ctx.browserId) {
      const p = new URL(adapter.start(ctx)).searchParams;
      expect(p.get("code_challenge_method")).toBe("S256");
      challenge = p.get("code_challenge") ?? "";
      const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
      const body =
        enc({ alg, kid: "id" }) +
        "." +
        enc({
          iss: issuer,
          sub: "subject",
          aud: "app",
          exp: time + 120,
          iat: time,
          nonce: p.get("nonce"),
          [name]: "test-tenant",
          ...delta,
        });
      jwt =
        body +
        "." +
        sign("sha256", Buffer.from(body), {
          key: keys.privateKey,
          dsaEncoding: "ieee-p1363",
        }).toString("base64url");
      const url = `${conf.redirectUri}?code=test-code&state=${p.get("state")}`;
      await expect(adapter.complete(url, "unbound-browser")).rejects.toThrow();
      const result = await adapter.complete(url, browser);
      await expect(adapter.complete(url, browser)).rejects.toThrow();
      return result;
    }
    expect((await login()).proof.identity).toEqual({ kind: "oidc", issuer, sub: "subject" });
    expect((await login({ iat: time + 30, nbf: time + 30 })).proof.checkedAt).toBe(ms);
    for (const delta of [
      { iat: time + 90 },
      { nbf: time + 90 },
      { iss: "other" },
      { aud: "other" },
      { aud: ["app", "other"] },
      { nonce: "other" },
      { [name]: "other" },
      { [name]: undefined },
      { exp: time },
    ])
      await expect(login(delta)).rejects.toThrow();
    await expect(login({}, "different-browser")).rejects.toThrow();
  });
const a = "urn:oasis:names:tc:SAML:2.0:assertion",
  p = "urn:oasis:names:tc:SAML:2.0:protocol",
  c14n = "http://www.w3.org/2001/10/xml-exc-c14n#";
const rsa = "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256",
  digest = "http://www.w3.org/2001/04/xmlenc#sha256",
  enveloped = "http://www.w3.org/2000/09/xmldsig#enveloped-signature";
for (const algorithm of ["rsa", "ec"] as const)
  it(`verifies the ${algorithm} signed SP-requested assertion and consumes both IDs`, async () => {
    const keys =
        algorithm === "rsa"
          ? generateKeyPairSync("rsa", { modulusLength: 2048 })
          : generateKeyPairSync("ec", { namedCurve: "P-256" }),
      seen = new Set<string>();
    const config = {
      issuer: "test-idp",
      spEntityId: "test-sp",
      destination: "https://idp.test/login",
      acs: "https://sp.test/acs",
      selector:
        algorithm === "rsa"
          ? ({ kind: "nameId" } as const)
          : ({ kind: "attribute", immutableName: "directory-id" } as const),
      publicKey: keys.publicKey.export({ type: "spki", format: "pem" }).toString(),
      consumeAssertion: async (id: string) => {
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      },
    };
    const adapter = samlAdapter(config, () => ms);
    function fixture(change = (s: string) => s, signTarget = "Assertion") {
      const req = inflateRawSync(
        Buffer.from(new URL(adapter.start(ctx)).searchParams.get("SAMLRequest") ?? "", "base64"),
      ).toString();
      const id = req.match(/ ID="([^"]+)"/)?.[1];
      const xml = change(
        `<p:Response xmlns:p="${p}" xmlns:s="${a}" Destination="${config.acs}" InResponseTo="${id}"><p:Status><p:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></p:Status><s:Assertion ID="_assertion" IssueInstant="${new Date(ms).toISOString()}"><s:Issuer>test-idp</s:Issuer><s:Subject><s:NameID Format="urn:oasis:names:tc:SAML:2.0:nameid-format:persistent">stable</s:NameID><s:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><s:SubjectConfirmationData NotOnOrAfter="${new Date(ms + 60000).toISOString()}" Recipient="${config.acs}" InResponseTo="${id}"/></s:SubjectConfirmation></s:Subject><s:Conditions NotOnOrAfter="${new Date(ms + 60000).toISOString()}"><s:AudienceRestriction><s:Audience>test-sp</s:Audience></s:AudienceRestriction></s:Conditions><s:AuthnStatement AuthnInstant="${new Date(ms).toISOString()}"/><s:AttributeStatement><s:Attribute Name="directory-id"><s:AttributeValue>immutable-01</s:AttributeValue></s:Attribute></s:AttributeStatement></s:Assertion></p:Response>`,
      );
      const sig = new SignedXml({
        privateKey: keys.privateKey,
        canonicalizationAlgorithm: c14n,
        signatureAlgorithm: algorithm === "rsa" ? rsa : rsa.replace("rsa-", "ecdsa-"),
      });
      if (algorithm === "ec") {
        sig.SignatureAlgorithms[rsa.replace("rsa-", "ecdsa-")] = class {
          getAlgorithmName() {
            return rsa.replace("rsa-", "ecdsa-");
          }
          getSignature(data: string) {
            return sign("sha256", Buffer.from(data), {
              key: keys.privateKey,
              dsaEncoding: "ieee-p1363",
            }).toString("base64");
          }
          verifySignature(): boolean {
            throw Error("Test signer only");
          }
        };
      }
      sig.addReference({
        xpath: `//*[local-name()='${signTarget}']`,
        digestAlgorithm: digest,
        transforms: [enveloped, c14n],
      });
      sig.computeSignature(xml, {
        location: { reference: "//*[local-name()='Assertion']", action: "append" },
      });
      return sig.getSignedXml();
    }
    await expect(
      adapter.complete(
        fixture((s) => s.replace("stable", "sta<!--note-->ble")),
        ctx.browserId,
      ),
    ).rejects.toThrow();
    await expect(
      adapter.complete(
        fixture((s) => s.replace(/ InResponseTo="[^"]+"/, "")),
        ctx.browserId,
      ),
    ).rejects.toThrow();
    await expect(adapter.complete(fixture(undefined, "Subject"), ctx.browserId)).rejects.toThrow();
    await expect(
      adapter.complete(fixture().replace("stable", "changed"), ctx.browserId),
    ).rejects.toThrow();
    const iso = (seconds: number) => new Date(ms + seconds * 1000).toISOString();
    const skew = (seconds: number) => (s: string) =>
      s
        .replace(/IssueInstant="[^"]+"/, `IssueInstant="${iso(seconds)}"`)
        .replace("<s:Conditions ", `<s:Conditions NotBefore="${iso(seconds)}" `);
    await expect(adapter.complete(fixture(skew(90)), ctx.browserId)).rejects.toThrow();
    await expect(
      adapter.complete(
        fixture((s) => s.replace(/NotOnOrAfter="[^"]+"/, `NotOnOrAfter="${iso(0)}"`)),
        ctx.browserId,
      ),
    ).rejects.toThrow();
    const xml = fixture(skew(30));
    await expect(adapter.complete(xml, "different-browser")).rejects.toThrow();
    expect((await adapter.complete(xml, ctx.browserId)).proof.identity).toMatchObject({
      subject:
        algorithm === "rsa"
          ? { kind: "nameId", value: "stable" }
          : { kind: "attribute", name: "directory-id", value: "immutable-01" },
    });
    await expect(adapter.complete(xml, ctx.browserId)).rejects.toThrow();
    await expect(adapter.complete(fixture(), ctx.browserId)).rejects.toThrow();
    expect(() =>
      samlAdapter({ ...config, selector: { kind: "attribute", immutableName: "email" } }),
    ).toThrow();
  });

it("fetches keys and exchanges PKCE codes only at the configured issuer's discovered endpoints", async () => {
  const issuer = "https://idp.test",
    redirectUri = "https://sp.test/callback";
  const seen: string[] = [];
  const transport = async (input: string, init?: RequestInit) => {
    const url = String(input);
    seen.push(url);
    expect(init?.redirect).toBe("error");
    if (url.endsWith("openid-configuration"))
      return Response.json({
        issuer,
        authorization_endpoint: `${issuer}/auth`,
        jwks_uri: `${issuer}/keys`,
        token_endpoint: `${issuer}/tokens`,
      });
    if (url.endsWith("/keys")) return Response.json({ keys: [] });
    expect(init?.method).toBe("POST");
    expect(String(init?.body)).toContain("code_verifier=test-verifier");
    return Response.json({ id_token: "test-id-token" });
  };
  const config = await discoverOidcConnection(
    { issuer, redirectUri, clientId: "client" },
    transport,
  );
  expect(await config.jwks()).toEqual([]);
  expect(
    await config.exchange({
      code: "test-code",
      verifier: "test-verifier",
      redirectUri,
      clientId: "client",
    }),
  ).toBe("test-id-token");
  expect(seen).toEqual([
    `${issuer}/.well-known/openid-configuration`,
    `${issuer}/keys`,
    `${issuer}/tokens`,
  ]);
});

it("bounds browser starts and evicts the oldest pending state under a distributed flood", () => {
  let time = 0;
  const states = transactions<{ context: typeof ctx }>(() => time);
  const put = (browserId: string) => states.put({ context: { ...ctx, browserId } });
  const first = put("first");
  for (let i = 0; i < 4096; i++) put(String(i));
  expect(() => states.consume(first, "first")).toThrow();
  const legitimate = put("other");
  expect(states.consume(legitimate, "other").context.browserId).toBe("other");
  for (let i = 0; i < 32; i++) put("repeating");
  expect(() => put("repeating")).toThrow();
  time += 60_000;
  expect(put("repeating")).toBeTruthy();
});
it("refuses private discovery destinations on its default transport", async () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "[::1]"])
    await expect(
      discoverOidcConnection({
        issuer: "https://" + ip,
        clientId: "app",
        redirectUri: "https://sp.test/cb",
      }),
    ).rejects.toThrow("destination refused");
});
