export type {
  NetClient,
  NetClientOptions,
  ProxyInit,
  ProxyResponse,
  WaitOptions,
} from "./client.ts";
export { callerAddress, createNetClient, isStatus, isWhoIs } from "./client.ts";
export { createGitProxyClient } from "./git-proxy.ts";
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
