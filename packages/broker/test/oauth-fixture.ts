// Synthetic MCP 2026-07-28 authorization server, following RFCs 7636, 8252, 8414, 8628, 9207 and 9728.
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import {
  authenticateClient,
  createBroker,
  createReplayCache,
  generateSigningKey,
  keyResolver,
  openEncryptedVault,
  publicJwks,
  serve,
  type UpstreamResource,
} from "../src/index.ts";
import { type clientMetadataDocument, DEVICE_GRANT } from "../src/oauth-discovery.ts";
import type { ConnectRuntime } from "../src/oauth-onboarding.ts";
import { createSimulatedAuthorizationServer } from "../src/testing/index.ts";

export const clientUrl = "https://factory.example.test/oauth/client.json";
export const subject = "user:alice.chen";

export async function oauthFixture(cleanup: (() => Promise<void>)[], fault = "") {
  const dir = await mkdtemp(join(tmpdir(), "sf-p2-29-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const key = await generateSigningKey();
  const keys = keyResolver({ jwks: publicJwks(key) });
  const vault = await openEncryptedVault(join(dir, "vault"), { keyFile: join(dir, "key") });
  let issuer = "",
    resource = "",
    challenge = "",
    redirect = "",
    polls = 0,
    registrations = 0,
    exchanges = 0;
  const revoked: string[] = [];
  /**
   * `fault === "cascade"`: revoking an access token revokes its refresh token too, as RFC 7009
   * §2.1 allows and some providers do.
   */
  let cascaded = false;
  const callbackStatuses: number[] = [];
  let issuedRefresh = "";
  const replay = createReplayCache();
  const clientId = fault === "dcr" ? "registered-factory" : clientUrl;
  const server = await serve(
    async (req) => {
      const url = new URL(req.url);
      const reply = (body: unknown, status = 200) => Response.json(body, { status });
      switch (url.pathname) {
        case "/mcp":
          return new Response(null, {
            status: 401,
            headers: {
              "www-authenticate": `Basic realm="test,only", Bearer scope="read", resource_metadata="${issuer}/metadata"`,
            },
          });
        case "/tenant/metadata":
          return reply({ resource, authorization_servers: [issuer] });
        case "/.well-known/oauth-authorization-server/tenant":
          return reply({
            issuer: fault === "metadata" ? `${issuer}/other` : issuer,
            client_id_metadata_document_supported: fault !== "dcr",
            authorization_response_iss_parameter_supported: true,
            code_challenge_methods_supported: ["S256"],
            authorization_endpoint: `${issuer}/authorize`,
            token_endpoint: `${issuer}/token`,
            device_authorization_endpoint: `${issuer}/device`,
            revocation_endpoint: `${issuer}/revoke`,
            registration_endpoint: `${issuer}/register`,
          });
        case "/tenant/revoke": {
          const form = new URLSearchParams(await req.text());
          const hint = form.get("token_type_hint");
          if (form.get("token") !== (hint === "access_token" ? "test-token-access" : issuedRefresh))
            return reply({}, 400);
          revoked.push(String(hint));
          if (fault === "cascade" && hint === "access_token") cascaded = true;
          return reply({});
        }
        case "/tenant/register": {
          registrations++;
          const metadata = (await req.json()) as ReturnType<typeof clientMetadataDocument>;
          if (metadata.jwks?.keys?.[0]?.kid !== key.kid || metadata.client_id !== undefined)
            return reply({}, 400);
          return reply({ client_id: clientId, token_endpoint_auth_method: "private_key_jwt" }, 201);
        }
        case "/tenant/authorize": {
          const q = url.searchParams;
          if (
            q.get("client_id") !== clientId ||
            q.get("resource") !== resource ||
            q.get("code_challenge_method") !== "S256"
          )
            return reply({}, 400);
          challenge = q.get("code_challenge") ?? "";
          redirect = q.get("redirect_uri") ?? "";
          const target = new URL(redirect);
          target.searchParams.set("state", q.get("state") ?? "");
          target.searchParams.set("iss", fault === "issuer" ? `${issuer}/` : issuer);
          target.searchParams.set("code", "test-code");
          return Response.redirect(target.href);
        }
        case "/tenant/device":
          return reply({
            device_code: "test-device",
            user_code: "TEST-CODE",
            verification_uri: `${issuer}/verify`,
            expires_in: 120,
          });
        case "/tenant/token": {
          const form = new URLSearchParams(await req.clone().text());
          const type = form.get("grant_type");
          if (type === "refresh_token" && cascaded) return reply({ error: "invalid_grant" }, 400);
          if (type === "refresh_token")
            return as.fetch(
              new Request(new URL("/token", issuer).href, { method: "POST", body: form }),
            );
          exchanges++;
          const signed = await authenticateClient(form, {
            clients: new Map([[clientId, { clientId, keys }]]),
            audiences: [issuer],
            replay,
            now: Math.floor(clock / 1000),
          });

          if (form.get("resource") !== resource || form.get("client_id") !== clientId || !signed.ok)
            return reply({}, 400);
          if (type === DEVICE_GRANT) {
            if (form.get("device_code") !== "test-device") return reply({}, 400);
            if (++polls <= 2)
              return reply({ error: polls === 1 ? "slow_down" : "authorization_pending" }, 400);
          } else {
            const verifier =
              fault === "verifier" ? "w".repeat(43) : (form.get("code_verifier") ?? "");
            if (
              !/^[\w-]{43,128}$/.test(verifier) ||
              createHash("sha256").update(verifier).digest("base64url") !== challenge ||
              form.get("redirect_uri") !== redirect ||
              form.get("code") !== "test-code"
            )
              return reply({ error: "invalid_grant" }, 400);
          }
          const scopes = fault === "scope" ? ["read"] : ["read", "write"];
          issuedRefresh = as.issueGrant({ subject, resource, clientId, scopes });
          return reply({
            token_type: "Bearer",
            access_token: "test-token-access",
            refresh_token: issuedRefresh,
            scope: scopes.join(" "),
          });
        }
        default:
          return reply({}, 404);
      }
    },
    { port: 0 },
  );
  cleanup.push(() => server.close());
  issuer = `http://127.0.0.1:${server.port}/tenant`;
  resource = `http://127.0.0.1:${server.port}/mcp`;
  const as = await createSimulatedAuthorizationServer({ issuer, clients: [{ clientId, keys }] });
  const upstream: UpstreamResource = {
    issuer,
    resource,
    clientId,
    revocationEndpoint: `${issuer}/revoke`,
    tokenEndpoint: `${issuer}/token`,
  };
  const options = {
    issuer: "https://broker.test",
    runIssuer: "https://coord.test",
    runKeys: keys,
    clientKey: key,
    gateways: [],
    resources: [upstream],
  };
  const broker = createBroker({ ...options, vault });
  let clock = Date.now();
  const sleeps: number[] = [];
  const config = { resource, issuer, scopes: ["read", "write"], loopbackTest: true };
  const rt: ConnectRuntime = {
    clientUrl,
    transport: fetch,
    registrationDirectory: dir,
    key,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
    async brokerFor(candidate) {
      expect(candidate).toEqual(upstream);
      return broker;
    },
    async prompt(prompt) {
      if (prompt.userCode) {
        expect(prompt.userCode).toBe("TEST-CODE");
        return;
      }
      if (fault === "stray") {
        const redirect = new URL(prompt.url).searchParams.get("redirect_uri");
        if (!redirect) throw new Error("Expected callback URI");
        for (const query of ["", "?state=wrong", "?state=a&state=b"]) {
          const response = await fetch(redirect + query);
          callbackStatuses.push(response.status);
          await response.text();
        }
      }
      const res = await fetch(prompt.url);
      expect(res.status).toBe(200);
      await res.text();
    },
  };
  return {
    config,
    rt,
    vault,
    broker,
    restartBroker: async () =>
      createBroker({
        ...options,
        vault: await openEncryptedVault(join(dir, "vault"), { keyFile: join(dir, "key") }),
      }),
    upstream,
    as,
    sleeps,
    revoked,
    callbackStatuses,
    exchanges: () => exchanges,
    registrations: () => registrations,
  };
}
