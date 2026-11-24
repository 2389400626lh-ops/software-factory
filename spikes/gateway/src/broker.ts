/**
 * The credential broker, as a process. It runs `@agentrail/broker` unchanged;
 * everything here is wiring for the spike.
 */
import { readFile } from "node:fs/promises";
import {
  assertPublicOnly,
  CLIENT_ASSERTION_TYPE,
  createBroker,
  type GatewayClient,
  generateSigningKey,
  keyResolver,
  secret,
  serve,
  signClientAssertion,
} from "@agentrail/broker";
import type { JSONWebKeySet } from "jose";
import {
  BROKER_CLIENT_ID,
  BROKER_ISSUER,
  CONNECTIONS,
  env,
  GATEWAY_AUDIENCE,
  GATEWAY_CLIENT_ID,
  log,
  NEGATIVE_GATEWAY_AUDIENCE,
  NEGATIVE_GATEWAY_CLIENT_ID,
  PORTS,
  RUN_ISSUER,
  TRACKER_RESOURCE,
  UPSTREAM_AS_ISSUER,
  UPSTREAM_TOKEN_TTL_SECONDS,
  WIKI_RESOURCE,
} from "./config.ts";

// The gateway's public key: the broker only exchanges tokens for this client.
const gatewayJwks = JSON.parse(
  await readFile(env("GATEWAY_CLIENT_JWKS_FILE"), "utf8"),
) as JSONWebKeySet;
assertPublicOnly(gatewayJwks);

// Test runs only: the negative-control overlay hands the broker a second
// client's public key. Without it (the default stack) that identity does not
// exist. With it, the client is bound to its own run-token audience.
const negativeControlFile = process.env.NEGATIVE_CONTROL_GATEWAY_JWKS_FILE;
const negativeControls: GatewayClient[] = [];
if (negativeControlFile !== undefined && negativeControlFile !== "") {
  const jwks = JSON.parse(await readFile(negativeControlFile, "utf8")) as JSONWebKeySet;
  assertPublicOnly(jwks);
  negativeControls.push({
    clientId: NEGATIVE_GATEWAY_CLIENT_ID,
    keys: keyResolver({ jwks }),
    runTokenAudience: NEGATIVE_GATEWAY_AUDIENCE,
  });
  log("broker", "negative_controls_enabled", { client_id: NEGATIVE_GATEWAY_CLIENT_ID });
}

// The broker's own key, for private_key_jwt upstream. Generated here, kept in memory.
const clientKey = await generateSigningKey();

const broker = createBroker({
  issuer: BROKER_ISSUER,
  runIssuer: RUN_ISSUER,
  runKeys: keyResolver({ url: `${RUN_ISSUER}/.well-known/jwks.json` }),
  gateways: [
    {
      clientId: GATEWAY_CLIENT_ID,
      keys: keyResolver({ jwks: gatewayJwks }),
      runTokenAudience: GATEWAY_AUDIENCE,
    },
    ...negativeControls,
  ],
  resources: [TRACKER_RESOURCE, WIKI_RESOURCE].map((resource) => ({
    resource,
    issuer: UPSTREAM_AS_ISSUER,
    tokenEndpoint: `${UPSTREAM_AS_ISSUER}/token`,
    revocationEndpoint: `${UPSTREAM_AS_ISSUER}/revoke`,
    clientId: BROKER_CLIENT_ID,
    // The broker refuses any upstream token that lives longer than this.
    maxAccessTokenTtlSeconds: UPSTREAM_TOKEN_TTL_SECONDS,
  })),
  clientKey,
  // The audit trail goes to stdout. It never carries token material.
  audit: (event) => log("broker", event.event, { ...event, event: undefined }),
});

await serve(broker.fetch, { port: PORTS.broker, host: env("BIND_HOST", "0.0.0.0") });
log("broker", "listening", { port: PORTS.broker, issuer: BROKER_ISSUER });

/**
 * Stand-in for the one-time "Connect <server>" flow (plan §5.6, flow 1): ask
 * the simulated authorization server for a grant and store its refresh token.
 * From here on the refresh token exists in exactly two places: this process's
 * vault and the authorization server.
 */
async function connect(connection: (typeof CONNECTIONS)[number]): Promise<void> {
  const form = new URLSearchParams({
    subject: connection.subject,
    resource: connection.resource,
    scope: connection.scopes.join(" "),
    client_id: BROKER_CLIENT_ID,
    client_assertion_type: CLIENT_ASSERTION_TYPE,
    client_assertion: await signClientAssertion(clientKey, {
      clientId: BROKER_CLIENT_ID,
      audience: UPSTREAM_AS_ISSUER,
      now: Math.floor(Date.now() / 1000),
    }),
  });
  const response = await fetch(`${UPSTREAM_AS_ISSUER}/sim/grants`, { method: "POST", body: form });
  if (!response.ok) throw new Error(`connect failed with status ${response.status}`);
  const { refresh_token: refreshToken } = (await response.json()) as { refresh_token: string };
  await broker.connect(
    { issuer: UPSTREAM_AS_ISSUER, subject: connection.subject, resource: connection.resource },
    { refreshToken: secret(refreshToken), scopes: connection.scopes },
  );
}

for (let attempt = 1; ; attempt++) {
  try {
    for (const connection of CONNECTIONS) await connect(connection);
    break;
  } catch (cause) {
    if (attempt >= 30) throw cause;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}
log("broker", "ready", { connections: CONNECTIONS.length });
