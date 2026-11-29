export type {
  NetClient,
  NetClientOptions,
  ProxyInit,
  ProxyResponse,
  WaitOptions,
} from "./client.ts";
export { callerAddress, createNetClient, isStatus, isWhoIs } from "./client.ts";
export type { DataPlaneGrant, DataPlaneRequest, RelayEndpoints } from "./data-plane.ts";
export { createDataPlaneClient, loopbackHttpOrigin, relayGitRemote } from "./data-plane.ts";
export { createGitProxyClient } from "./git-proxy.ts";
export type { PrivateUnixListener } from "./private-unix.ts";
export { listenPrivateUnix } from "./private-unix.ts";
export type { RawRequest, RawResult } from "./transport.ts";
export { send } from "./transport.ts";
export type {
  ApiErrorCode,
  BackendState,
  ClientErrorCode,
  ExposeRequest,
  Exposure,
  NetError,
  Result,
  Status,
  TaggedWhoIs,
  TailnetNode,
  TlsMode,
  UserWhoIs,
  WhoIs,
} from "./types.ts";
export { ERROR_HEADER, REMOTE_ADDR_HEADER } from "./types.ts";
