// Synthetic fixture following ADR-0006 and the gateway spike.
import {
  BROKER_ISSUER,
  GATEWAY_AUDIENCE,
  GATEWAY_CLIENT_ID,
  PORTS,
  RUN_ISSUER,
  TRACKER_RESOURCE,
  WIKI_RESOURCE,
} from "../../../spikes/gateway/src/config.ts";
import type { GatewayDeployment } from "../src/config.ts";

export const spikeDeployment: GatewayDeployment = {
  port: PORTS.gateway,
  grants: [
    { server: "tracker", tools: ["read_issue", "comment_issue"] },
    { server: "wiki", tools: ["search_pages"] },
  ],
  upstreams: [
    {
      server: "tracker",
      resource: TRACKER_RESOURCE,
      endpoint: `http://127.0.0.1:${PORTS.tracker}/mcp`,
    },
    { server: "wiki", resource: WIKI_RESOURCE, endpoint: `http://127.0.0.1:${PORTS.wiki}/mcp` },
  ],
  coordinator: {
    issuer: RUN_ISSUER,
    audience: GATEWAY_AUDIENCE,
    jwksUrl: `${RUN_ISSUER}/.well-known/jwks.json`,
  },
  broker: {
    tokenEndpoint: `${BROKER_ISSUER}/token`,
    clientId: GATEWAY_CLIENT_ID,
    assertionAudience: BROKER_ISSUER,
  },
};
