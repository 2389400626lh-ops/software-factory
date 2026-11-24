export type {
  AcceptedToken,
  IntrospectionClientOptions,
  RejectedToken,
  ResourceServerOptions,
} from "./resource-server.ts";
export { createIntrospectionClient, verifyUpstreamAccessToken } from "./resource-server.ts";
export type {
  SimulatedAuthorizationServer,
  SimulatedAuthorizationServerOptions,
  SimulatedAuthorizationServerStats,
  SimulatedGrantInput,
  SimulatedResourceServer,
} from "./upstream-as.ts";
export { createSimulatedAuthorizationServer } from "./upstream-as.ts";
