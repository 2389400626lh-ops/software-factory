/**
 * The simulated upstream authorization server, as a process. It trusts one
 * confidential client, the broker, whose public key it fetches from the
 * broker's JWKS, and lets each MCP server introspect the tokens issued for it.
 * Its signing key is generated here and never leaves memory.
 */
import { keyResolver, serve } from "@agentrail/broker";
import { createSimulatedAuthorizationServer } from "@agentrail/broker/testing";
import {
  BROKER_CLIENT_ID,
  BROKER_ISSUER,
  env,
  log,
  PORTS,
  RESOURCE_SERVERS,
  UPSTREAM_AS_ISSUER,
  UPSTREAM_TOKEN_TTL_SECONDS,
} from "./config.ts";

const server = await createSimulatedAuthorizationServer({
  issuer: UPSTREAM_AS_ISSUER,
  clients: [
    {
      clientId: BROKER_CLIENT_ID,
      keys: keyResolver({ url: `${BROKER_ISSUER}/.well-known/jwks.json` }),
    },
  ],
  // The MCP servers may ask whether a token issued for them is still live.
  resourceServers: RESOURCE_SERVERS.map((server) => ({
    clientId: server.clientId,
    keys: keyResolver({ url: server.jwksUrl }),
    resource: server.resource,
  })),
  accessTokenTtlSeconds: UPSTREAM_TOKEN_TTL_SECONDS,
});

await serve(
  async (request) => {
    const { pathname } = new URL(request.url);
    if (request.method === "GET" && pathname === "/_stats") {
      // Test-only view. Counts and claims, never tokens.
      return Response.json(server.stats);
    }
    const response = await server.fetch(request);
    if (request.method === "POST") {
      log("upstream-as", "request", { path: pathname, status: response.status });
    }
    return response;
  },
  { port: PORTS.upstreamAs, host: env("BIND_HOST", "0.0.0.0") },
);
log("upstream-as", "listening", { port: PORTS.upstreamAs, issuer: UPSTREAM_AS_ISSUER });
