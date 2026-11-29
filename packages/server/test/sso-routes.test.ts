import { generateKeyPairSync } from "node:crypto";
import { chained, genesis } from "@agentrail/core";
import { type LoginSession, oidcAdapter } from "@agentrail/directory";
import { expect, it } from "vitest";
import { type SsoRouteHost, ssoRoutes } from "../src/sso-routes.ts";

const ctx = {
  tenantId: "tenant",
  teamId: "team",
  browserId: "test-browser",
  connectionId: "connection",
};
function fixture() {
  const adapter = oidcAdapter({
    issuer: "https://idp.test",
    clientId: "sp",
    redirectUri: "https://sp.test/api/v0/sso/oidc/callback",
    authorizationEndpoint: "https://idp.test/auth",
    jwks: async () => [],
    exchange: async () => "",
  });
  let session: LoginSession | undefined = {
    ...ctx,
    userId: "some.user",
    sessionId: "test-session",
    epoch: 0,
  };
  const events: string[] = [],
    rights = { teamWideExport: true, readRestricted: true };
  const host: SsoRouteHost = {
    connection: () => ({ kind: "oidc", adapter }),
    context: async () => ctx,
    session: async () => session,
    allowedStart: async () => true,
    finish: async () => new Response(),
    hierarchy: async () => ({ orgId: "o", teams: [] }),
    audit: {
      scope: async () => ctx,
      rights: async () => rights,
      recordRequest: async () => {
        events.push("logged");
      },
      capture: async () => {
        events.push("captured");
        return {
          commits: [
            chained(genesis("local"), {
              writer: "local",
              seq: 1,
              events: [],
              hlc: "test",
              authority: {
                kind: "start",
                authority: {
                  writer: "local",
                  coordinator: "local",
                  how: "initial",
                  key: "test-key",
                  epoch: 1,
                },
                baseline: { events: 0, receipts: 0, rows: 0 },
              },
            }).commit,
          ],
          signing: {
            key: generateKeyPairSync("ed25519").privateKey,
            keyId: "test",
            issuedAt: new Date().toISOString(),
          },
        };
      },
      publish: async () => {
        events.push("published");
      },
    },
  };
  const handler = ssoRoutes(host);
  return {
    host,
    events,
    rights,
    logout: () => {
      session = undefined;
    },
    req: (path: string, method = "GET") =>
      handler(new Request(`https://sp.test/api/v0/${path}`, { method })),
  };
}
it("binds link initiation to the active account and rejects an unsolicited callback", async () => {
  const f = fixture();
  const redirect = await f.req("sso/link", "POST");
  expect(redirect?.status).toBe(303);
  expect(new URL(redirect?.headers.get("location") ?? "").searchParams.get("prompt")).toBe("login");
  f.logout();
  expect((await f.req("sso/link", "POST"))?.status).toBe(403);
  expect((await f.req("sso/oidc/callback?code=test&state=unknown"))?.status).toBe(400);
  expect(await (await f.req("org"))?.json()).toEqual({ orgId: "o", teams: [] });
});
it("checks full-history rights before capture and again before releasing bytes", async () => {
  const f = fixture();
  f.rights.readRestricted = false;
  expect((await f.req("audit/export"))?.status).toBe(403);
  expect(f.events).toEqual([]);
  f.rights.readRestricted = true;
  expect((await f.req("audit/export"))?.status).toBe(200);
  expect(f.events).toEqual(["logged", "captured", "published"]);
  f.host.audit.publish = async () => {
    f.rights.teamWideExport = false;
  };
  const denied = await f.req("audit/export");
  expect(denied?.status).toBe(403);
  expect(await denied?.text()).toBe("");
});
