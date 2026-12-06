import { socketAPI } from "./socket-api.ts";
import type { Result } from "./types.ts";

export interface DataPlaneRequest {
  /** A dedicated tailnet TCP port on the coordinator. */
  port: number;
  https?: {
    membershipSocket: string;
    origin: string;
    bindIp: string;
    certFile: string;
    keyFile: string;
  };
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
  /** External Factory MCP peers may receive a git-only grant. */
  mcpClient?: true;
  device?: { node: string; key: string };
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
  /** Carry the hard cap so a pending install cannot outlive the revocation tombstone. */
  function revokeGrant(id: string, maxExpiresAt?: number): Promise<Result<void>> {
    return mutate(
      "DELETE",
      grantPath(id),
      maxExpiresAt === undefined ? undefined : JSON.stringify({ maxExpiresAt }),
    );
  }
  async function remaining(id: string, device: NonNullable<DataPlaneGrant["device"]>) {
    const r = await api.json(
      "GET",
      grantPath(id),
      (v): v is typeof device & { remainingMs: number } =>
        !!v &&
        typeof v === "object" &&
        "key" in v &&
        v.key === device.key &&
        "node" in v &&
        v.node === device.node &&
        "remainingMs" in v &&
        typeof v.remainingMs === "number" &&
        Number.isSafeInteger(v.remainingMs),
    );
    return r.ok ? Math.max(0, r.value.remainingMs) : 0;
  }
  return {
    start(request: DataPlaneRequest): Promise<Result<DataPlaneRequest>> {
      return api.json(
        "POST",
        "/data-plane",
        (v): v is DataPlaneRequest =>
          isDataPlane(v) &&
          (!request.https ||
            (v.https?.origin === request.https.origin &&
              v.https.membershipSocket === request.https.membershipSocket &&
              v.https.bindIp === request.https.bindIp &&
              v.https.certFile === request.https.certFile &&
              v.https.keyFile === request.https.keyFile)),
        JSON.stringify(request),
      );
    },
    async httpsReady(expected: NonNullable<DataPlaneRequest["https"]>) {
      const r = await api.json(
        "GET",
        "/data-plane",
        (v): v is typeof expected =>
          !!v &&
          typeof v === "object" &&
          Object.entries(expected).every(([k, value]) => Reflect.get(v, k) === value),
      );
      return r.ok;
    },
    async tailnetReady(port: number) {
      return (
        await api.json(
          "GET",
          "/data-plane",
          (v): v is { transport: "tailnet"; port: number } =>
            !!v &&
            typeof v === "object" &&
            "transport" in v &&
            v.transport === "tailnet" &&
            "port" in v &&
            v.port === port,
        )
      ).ok;
    },
    async confirmsTailnetGit(id: string, key: string) {
      return (
        await api.json(
          "GET",
          grantPath(id),
          (v): v is { peerId: string; mcpClient: true } =>
            !!v &&
            typeof v === "object" &&
            "peerId" in v &&
            v.peerId === key &&
            "mcpClient" in v &&
            v.mcpClient === true,
        )
      ).ok;
    },
    remaining,
    async confirms(id: string, device: NonNullable<DataPlaneGrant["device"]>) {
      return (await remaining(id, device)) > 0;
    },
    revokeDevice(key: string) {
      return mutate("DELETE", `/data-plane/devices/${encodeURIComponent(key)}`);
    },
    stop(membershipSocket?: string): Promise<Result<void>> {
      return mutate(
        "DELETE",
        "/data-plane",
        membershipSocket ? JSON.stringify({ membershipSocket }) : undefined,
      );
    },
    installGrant(grant: DataPlaneGrant): Promise<Result<void>> {
      return mutate("POST", "/data-plane/grants", JSON.stringify(grant));
    },
    renewGrant(id: string, expiresAt: number): Promise<Result<void>> {
      return mutate("PUT", grantPath(id), JSON.stringify({ expiresAt }));
    },
    revokeGrant,
    /** DELETE cancels the grant context of every live relay stream before acknowledging.
     * Attempt every lease, even when one delete fails. The whole batch is safe to retry. */
    async revokeRunGrants(
      grants: readonly { id: string; maxExpiresAt: number }[],
    ): Promise<Result<void>> {
      const results = await Promise.all(grants.map((g) => revokeGrant(g.id, g.maxExpiresAt)));
      return results.find((result) => !result.ok) ?? { ok: true, value: undefined };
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
