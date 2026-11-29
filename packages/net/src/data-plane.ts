import { socketAPI } from "./socket-api.ts";
import type { Result } from "./types.ts";

export interface DataPlaneRequest {
  /** A dedicated tailnet TCP port on the coordinator. */
  port: number;
  /** A literal loopback HTTP origin or an absolute unix: socket for the model proxy. */
  modelTarget: string;
  /** Stable coordinator and store identity, required again when reclaiming the plane. */
  owner?: string;
  /**
   * The MCP gateway's loopback TLS front (P2-F48): a worker's `/mcp` goes there, its certificate
   * pinned, under the lease grant that names its bearer. Absent: `/mcp` is 404. An older
   * factory-net refuses the field.
   */
  mcp?: { port: number; serverName: string; caPem: string };
}

/** One lease's relay access, bound to the stable node ID returned by WhoIs. */
export interface DataPlaneGrant {
  id: string;
  peerId: string;
  /** Absolute Unix time in milliseconds on the coordinator's clock. */
  expiresAt: number;
  /** Immutable renewal cap in Unix milliseconds. Defaults to expiresAt. */
  maxExpiresAt?: number;
  gitSessionId?: string;
  modelToken?: string;
  /** The lease's MCP run token (P2-F48): `/mcp` is forwarded only with exactly this bearer. */
  mcpToken?: string;
}

/** Readiness line emitted by factory-net relay on stdout. */
export interface RelayEndpoints {
  loopback: string;
  docker?: string;
}

export function createDataPlaneClient(options: { socketPath: string; timeoutMs?: number }) {
  const api = socketAPI(options.socketPath, options.timeoutMs ?? 5_000);
  async function mutate(method: string, path: string, body?: string): Promise<Result<void>> {
    const result = await api.call(method, path, body);
    return result.ok ? { ok: true, value: undefined } : result;
  }
  return {
    start(request: DataPlaneRequest): Promise<Result<DataPlaneRequest>> {
      return api.json("POST", "/data-plane", isDataPlane, JSON.stringify(request));
    },
    stop(): Promise<Result<void>> {
      return mutate("DELETE", "/data-plane");
    },
    installGrant(grant: DataPlaneGrant): Promise<Result<void>> {
      return mutate("POST", "/data-plane/grants", JSON.stringify(grant));
    },
    renewGrant(id: string, expiresAt: number): Promise<Result<void>> {
      return mutate("PUT", grantPath(id), JSON.stringify({ expiresAt }));
    },
    /** Carry the hard cap so a pending install cannot outlive the revocation tombstone. */
    revokeGrant(id: string, maxExpiresAt?: number): Promise<Result<void>> {
      return mutate(
        "DELETE",
        grantPath(id),
        maxExpiresAt === undefined ? undefined : JSON.stringify({ maxExpiresAt }),
      );
    },
  };
}

function grantPath(id: string): string {
  return `/data-plane/grants/${encodeURIComponent(id)}`;
}

function isDataPlane(v: unknown): v is DataPlaneRequest {
  return (
    typeof v === "object" &&
    v !== null &&
    "port" in v &&
    typeof v.port === "number" &&
    Number.isInteger(v.port) &&
    v.port >= 1 &&
    v.port <= 65_535 &&
    "modelTarget" in v &&
    typeof v.modelTarget === "string" &&
    (!("owner" in v) || typeof v.owner === "string")
  );
}

/** Validate before URL normalization can turn a hostname alias or path into a valid origin. */
export function loopbackHttpOrigin(value: string): URL | undefined {
  const match = /^http:\/\/(127\.0\.0\.1|\[::1\]|localhost):(\d{1,5})\/?$/i.exec(value);
  if (!match || match[0] !== value) return undefined;
  const port = Number(match[2]);
  if (port < 1 || port > 65_535) return undefined;
  return new URL(value);
}

/** Change the origin and add /git while preserving the scoped session and secret. */
export function relayGitRemote(remoteUrl: string, relayOrigin: string): string {
  const remote = new URL(remoteUrl);
  const relay = loopbackHttpOrigin(relayOrigin);
  if (!relay) throw new Error("relay must be a loopback HTTP origin with a port");
  if (
    remote.protocol !== "http:" ||
    remote.username ||
    remote.password ||
    !/^\/[^/]+\/[^/]+$/.test(remote.pathname) ||
    remote.search ||
    remote.hash
  ) {
    throw new Error("expected a scoped Git session URL");
  }
  return `${relay.origin}/git${remote.pathname}`;
}
