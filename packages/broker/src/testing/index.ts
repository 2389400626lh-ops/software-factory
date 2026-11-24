export type { AcceptedToken, RejectedToken, ResourceServerOptions } from "./resource-server.ts";
export { verifyUpstreamAccessToken } from "./resource-server.ts";
export type {
  SimulatedAuthorizationServer,
  SimulatedAuthorizationServerOptions,
  SimulatedAuthorizationServerStats,
  SimulatedGrantInput,
} from "./upstream-as.ts";
export { createSimulatedAuthorizationServer } from "./upstream-as.ts";
