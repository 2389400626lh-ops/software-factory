import { generateKeyPairSync } from "node:crypto";
import { chained, genesis } from "@agentrail/core";
import { type LoginSession, oidcAdapter } from "@agentrail/directory";
import { expect, it } from "vitest";
import { createApp, memorySource, type SsoRouteHost } from "../src/index.ts";

import { ALICE, teamApp } from "./team-app.ts";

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
  const { fetch: handler } = createApp({
    sso: host,
    port: () => 3000,
    version: "test",
    me: { kind: "user", id: "owner" },
    source: memorySource(),
  });
  return {
    handler,
    host,
    events,
    rights,
    logout: () => {
      session = undefined;
    },
    req: (path: string, method = "GET") =>
      handler(
        new Request(`http://localhost:3000/api/v0/${path}`, {
          method,
          headers: { host: "localhost:3000", origin: "http://localhost:3000" },
        }),
      ),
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
  expect(await (await f.req("org"))?.json()).toEqual({ orgId: "o", teams: [], canExport: true });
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

it("admits the identity provider's cross-site POST only at the SAML assertion consumer", async () => {
  const f = fixture();
  const post = (path: string, host = "localhost:3000") =>
    f.handler(
      new Request(`http://localhost:3000/api/v0/sso/${path}`, {
        method: "POST",
        headers: { host, origin: "https://idp.test" },
      }),
    );
  // The OIDC-only host rejects SAML during connection selection.
  expect((await post("saml/acs")).status).toBe(400);
  expect((await post("link")).status).toBe(403);
  expect((await post("saml/acs", "other.test")).status).toBe(403);
});

it("exports a signed audit bundle with only the audit host configured", async () => {
  const { host, events } = fixture();
  const { app } = createApp({
    audit: host.audit,
    port: () => 3000,
    version: "test",
    me: { kind: "user", id: "owner" },
    source: memorySource(),
  });
  const response = await app.request("/api/v0/audit/export", {
    headers: { host: "localhost:3000" },
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("application/x-ndjson");
  expect(events).toEqual(["logged", "captured", "published"]);
});

it("authenticates both hosted read routes and forwards the resolved caller", async () => {
  const f = fixture(),
    seen: string[] = [];
  f.host.hierarchy = async (_, caller) => {
    seen.push(caller?.actor?.id ?? "missing");
    return { orgId: "o", teams: [] };
  };
  f.host.audit.rights = async (_, caller) => {
    expect(caller?.tenantId).toBe(ctx.tenantId);
    seen.push(caller?.actor?.id ?? "missing");
    return f.rights;
  };
  const team = await teamApp({ sso: f.host });
  for (const route of ["/api/v0/org", "/api/v0/audit/export"]) {
    const denied = await team.app.fetch(
      new Request("http://127.0.0.1:7347" + route, { headers: { host: "127.0.0.1:7347" } }),
    );
    expect(denied.status).toBe(401);
    expect(seen).toEqual([]);
    expect((await team.peer(route)).status).toBe(200);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((id) => id === ALICE)).toBe(true);
    seen.length = 0;
  }
});
it("limits rotating browser IDs by trusted peer IP while admitting another peer", async () => {
  const f = fixture();
  let peer = "test-ip",
    n = 0;
  f.host.clientIp = () => peer;
  f.host.context = async () => ({ ...ctx, browserId: String(++n) });
  for (let i = 0; i < 120; i++) expect((await f.req("sso/oidc/start", "POST")).status).toBe(303);
  expect((await f.req("sso/oidc/start", "POST")).status).toBe(429);
  peer = "second-ip";
  expect((await f.req("sso/oidc/start", "POST")).status).toBe(303);
});
