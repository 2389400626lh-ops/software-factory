/**
 * One place for every name, port and identifier in the spike. The services,
 * the tests and `gateway/config.yaml` must agree on these; the tests check the
 * YAML against this file.
 *
 * Identifiers (issuers, audiences, resource URIs) use the Docker network's
 * service names, because that is what the services see. The tests reach the
 * same services through ports published on 127.0.0.1.
 */
export const PORTS = {
  /** The agent-facing MCP gateway. */
  gateway: 59000,
  /** A second gateway listener that is wrong on purpose. Negative tests only. */
  misconfigured: 59002,
  coordinator: 59010,
  broker: 59020,
  upstreamAs: 59030,
  tracker: 59040,
  wiki: 59041,
} as const;

export const RUN_ISSUER = `http://coordinator:${PORTS.coordinator}`;
export const GATEWAY_AUDIENCE = `http://gateway:${PORTS.gateway}/mcp`;
export const BROKER_ISSUER = `http://broker:${PORTS.broker}`;
export const UPSTREAM_AS_ISSUER = `http://upstream-as:${PORTS.upstreamAs}`;
export const TRACKER_RESOURCE = `http://upstream-tracker:${PORTS.tracker}/mcp`;
export const WIKI_RESOURCE = `http://upstream-wiki:${PORTS.wiki}/mcp`;

/** The gateway's client id at the broker, and the broker's at the upstream AS. */
export const GATEWAY_CLIENT_ID = "sf-gateway";
export const BROKER_CLIENT_ID = "sf-broker";

export const TEAM = "acme";
export const BOT = `bot:${TEAM}`;

/** Lifetime of upstream access tokens in the simulated authorization server. */
export const UPSTREAM_TOKEN_TTL_SECONDS = 120;

/** The connections "an admin made once": what the bot was granted upstream. */
export const CONNECTIONS = [
  {
    subject: BOT,
    resource: TRACKER_RESOURCE,
    scopes: ["issues:read", "issues:write", "repo:admin"],
  },
  { subject: BOT, resource: WIKI_RESOURCE, scopes: ["pages:read", "pages:write"] },
] as const;

/** Where the tests, running on the host, reach each service. */
export const HOST = {
  gateway: `http://127.0.0.1:${PORTS.gateway}/mcp`,
  misconfigured: `http://127.0.0.1:${PORTS.misconfigured}`,
  coordinator: `http://127.0.0.1:${PORTS.coordinator}`,
  broker: `http://127.0.0.1:${PORTS.broker}`,
  upstreamAs: `http://127.0.0.1:${PORTS.upstreamAs}`,
  tracker: `http://127.0.0.1:${PORTS.tracker}`,
  wiki: `http://127.0.0.1:${PORTS.wiki}`,
} as const;

/** Runtime-generated key material lives here. The directory is git-ignored. */
export const RUN_DIR = new URL("../.run/", import.meta.url);
export const KEY_FILES = {
  /** Private: read only by the coordinator stand-in (the tests and the mint script). */
  coordinatorPrivateJwk: new URL("keys/coordinator.private.jwk.json", RUN_DIR),
  coordinatorJwks: new URL("keys/coordinator.jwks.json", RUN_DIR),
  /** Private: mounted read-only into the gateway container, nowhere else. */
  gatewayClientPem: new URL("keys/gateway-client.pem", RUN_DIR),
  gatewayClientJwks: new URL("keys/gateway-client.jwks.json", RUN_DIR),
  /** Secret: the gateway's session-encryption key, as an env file for compose. */
  gatewayEnv: new URL("keys/gateway.env", RUN_DIR),
} as const;

export function env(name: string, fallback?: string): string {
  const value = process.env[name] ?? fallback;
  if (value === undefined || value === "") throw new Error(`missing environment variable ${name}`);
  return value;
}

/** One JSON object per line on stdout. Never pass token material to this. */
export function log(service: string, event: string, fields: Record<string, unknown> = {}): void {
  console.log(JSON.stringify({ ts: new Date().toISOString(), service, event, ...fields }));
}
