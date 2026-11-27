// Wire types of factory-net's local API. They mirror
// go/factory-net/internal/api/types.go; the golden files in
// go/factory-net/internal/api/testdata are the shared fixtures.

/** Tailscale backend states. */
export type BackendState =
  | "NoState"
  | "NeedsLogin"
  | "NeedsMachineAuth"
  | "Stopped"
  | "Starting"
  | "Running";

/** GET /status */
export interface Status {
  backend?: "embedded" | "system";
  backendState: BackendState | (string & {});
  /** factory-net's own version. */
  version: string;
  /** Version of the embedded tailscale.com module. */
  tailscaleVersion: string;
  /** Set while the node waits for an interactive login. */
  authURL?: string;
  controlURL: string;
  magicDNSSuffix?: string;
  /** Present once the node is Running. */
  self?: TailnetNode;
  peers: TailnetNode[];
  /** Names the control plane issues certificates for. Empty on Headscale. */
  certDomains: string[];
  health: string[];
  exposed: Exposure[];
}

export interface TailnetNode {
  id: string;
  dnsName: string;
  hostName: string;
  os?: string;
  tailscaleIPs: string[];
  tags: string[];
  /** Owner's login name. Absent for tagged nodes. */
  user?: string;
  online: boolean;
  /** How this node reaches the peer now. Absent on `self`. */
  connection?: "direct" | "relay" | "idle";
}

/** GET /whois?addr= */
export type WhoIs = UserWhoIs | TaggedWhoIs;

interface WhoIsBase {
  node: { id: string; name: string; hostName: string; tailscaleIPs: string[] };
  /** App capabilities the caller was granted on this node; opaque JSON values. */
  capMap: Record<string, unknown[]>;
}

/** A node owned by a person. */
export interface UserWhoIs extends WhoIsBase {
  kind: "user";
  user: { id: string; loginName: string; displayName: string };
  tags: [];
}

/** A tagged node (a worker). It carries no user identity. */
export interface TaggedWhoIs extends WhoIsBase {
  kind: "tagged";
  user: null;
  tags: string[];
}

/**
 * "none": plain HTTP inside the tailnet; WireGuard encrypts and authenticates.
 * "tailnet-cert": HTTPS with a certificate from the control plane (Tailscale SaaS only).
 * "files": HTTPS with a PEM chain and key read by factory-net.
 */
export type TlsMode = "none" | "tailnet-cert" | "files";

/** POST /expose */
export interface ExposeRequest {
  /** Tailnet TCP port. */
  port: number;
  /** "http://127.0.0.1:<port>" or "unix:/abs/path.sock". */
  target: string;
  tls?: TlsMode;
  /** Absolute paths on the factory-net host, required with tls: "files". */
  tlsFiles?: { certFile: string; keyFile: string };
  /** Require a 0600 Unix socket in a 0700 directory owned by factory-net’s user. */
  private?: boolean;
  /** Stable owner of a managed exposure. Reconciliation requires the same owner. */
  owner?: string;
}

export interface Exposure {
  port: number;
  target: string;
  tls: TlsMode;
  /** How peers reach it, by MagicDNS name. */
  url?: string;
}

/** Error codes factory-net returns. */
export type ApiErrorCode =
  | "bad_request"
  | "not_found"
  | "method_not_allowed"
  | "conflict"
  | "not_running"
  | "forbidden"
  | "unavailable"
  | "dial_failed"
  | "internal";

/** Errors the client adds: the socket didn't answer, or answered nonsense. */
export type ClientErrorCode = "unreachable" | "timeout" | "bad_response" | "aborted";

export interface NetError {
  code: ApiErrorCode | ClientErrorCode | (string & {});
  message: string;
  /** HTTP status, when factory-net answered. */
  status?: number;
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: NetError };

/** Header factory-net adds to requests it forwards to an exposed server. */
export const REMOTE_ADDR_HEADER = "factory-net-remote-addr";
/** Header factory-net sets on its own error responses. */
export const ERROR_HEADER = "factory-net-error";
