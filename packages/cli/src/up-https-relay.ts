import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import {
  createDataPlaneClient,
  type DataPlaneGrant,
  type DataPlaneRequest,
  listenPrivateUnix,
  loopbackHttpOrigin,
  type RelayEndpoints,
} from "@agentrail/net";
import {
  type DeviceMembership,
  type HttpsRelayAccess,
  httpsAuthenticator,
  httpsListener,
  httpsOrigin,
  httpsWorkerRoutes,
  type SyncRoutes,
  syncServer,
  type WorkerRoutesService,
} from "@agentrail/sync";

type Config = Omit<DataPlaneRequest, "https"> & {
  https: Omit<NonNullable<DataPlaneRequest["https"]>, "membershipSocket">;
};
/** Start the membership callback and TLS listener before mounting the returned worker routes. */
export async function openHttpsWorkerPlane(opts: {
  authority?: AbortSignal;
  stateDir: string;
  socketPath: string;
  request: Config;
  directory: Pick<DeviceMembership, "grant">;
  service: WorkerRoutesService;
  mcpClient?: {
    active: (device: { node: string; key: string }) => Promise<boolean>;
    leaseExpiry: (
      grantId: string,
      peer: { transport: "https"; key: string },
    ) => Promise<number | undefined>;
  };
  /** Read the immutable cap from the dispatcher access record, including pending installs. */
  grantCap: (grantId: string) => Promise<number | undefined>;
  nodeForKey: (key: string) => Promise<string | undefined>;
}) {
  opts.authority?.throwIfAborted();
  const { mcpClient } = opts;
  const client = createDataPlaneClient({ socketPath: opts.socketPath });
  const membership = await listenPrivateUnix((req, res) => {
    if (req.method === "GET" && req.url === "/generation") {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.flushHeaders();
      return;
    }
    const node = req.headers["x-factory-node"],
      key = req.headers["x-device-key"];
    if (
      req.method !== "GET" ||
      req.url !== "/worker" ||
      typeof node !== "string" ||
      typeof key !== "string"
    ) {
      res.writeHead(403).end();
      return;
    }
    const active =
      req.headers["x-device-role"] === "mcp_client"
        ? (async () => {
            const id = req.headers["x-factory-grant"];
            return (
              typeof id === "string" &&
              !!mcpClient &&
              (await mcpClient.active({ node, key })) &&
              !!(await mcpClient.leaseExpiry(id, { transport: "https", key }))
            );
          })()
        : opts.directory.grant({ node, key }).then((g) => g?.role === "worker");
    void active.then(
      (ok) => res.writeHead(ok ? 204 : 403).end(),
      () => res.writeHead(503).end(),
    );
  }, opts.stateDir);
  const https = { ...opts.request.https, membershipSocket: membership.target.slice(5) };
  const started = await client.start({ ...opts.request, https });
  if (!started.ok) {
    await membership.close();
    throw new Error(started.error.message);
  }
  const lost = () => {
    void membership.close().catch(() => undefined);
  };
  opts.authority?.addEventListener("abort", lost, { once: true });
  if (opts.authority?.aborted) lost();
  const ready = async () => !opts.authority?.aborted && (await client.httpsReady(https));
  const routes = httpsWorkerRoutes({
    origin: https.origin,
    service: opts.service,
    authenticator: httpsAuthenticator(opts.directory),
    ready,
    remaining: client.remaining,
  });
  return {
    routes,
    revokeDevice: client.revokeDevice,
    ready,
    sessionRelay: {
      ready: async (peer: { transport: string; key: string }) => {
        const node = await opts.nodeForKey(peer.key);
        return (
          peer.transport === "https" &&
          !!node &&
          !!(await opts.mcpClient?.active({ node, key: peer.key })) &&
          (await ready())
        );
      },
      confirms: async (id: string, peer: { key: string }) => {
        const node = await opts.nodeForKey(peer.key);
        return !!node && (await client.confirms(id, { node, key: peer.key }));
      },
    },
    plane: {
      async installGrant(grant: DataPlaneGrant) {
        const node = await opts.nodeForKey(grant.peerId);
        const device = node ? { node, key: grant.peerId } : undefined;
        if (device && mcpClient && (await mcpClient.active(device))) {
          const until = await mcpClient.leaseExpiry(grant.id, {
            transport: "https",
            key: device.key,
          });
          if (!grant.gitSessionId || !until || grant.expiresAt > until)
            return {
              ok: false,
              error: { code: "forbidden", message: "Expected external git session" },
            } as const;
          const { modelToken: _, mcpToken: __, ...git } = grant;
          return client.installGrant({
            ...git,
            maxExpiresAt: Math.min(until, grant.maxExpiresAt ?? grant.expiresAt),
            device,
            mcpClient: true,
          });
        }
        if (!device || (await opts.directory.grant(device))?.role !== "worker")
          return {
            ok: false,
            error: { code: "forbidden", message: "Inactive HTTPS worker" },
          } as const;
        return client.installGrant({ ...grant, device });
      },
      renewGrant: client.renewGrant,
      async revokeGrant(id: string, hardCap?: number) {
        return client.revokeGrant(id, hardCap ?? (await opts.grantCap(id)));
      },
    },
    async close() {
      try {
        opts.authority?.removeEventListener("abort", lost);
        const stopped = await client.stop(https.membershipSocket);
        if (!stopped.ok && stopped.error.code !== "not_found")
          throw new Error(stopped.error.message);
      } finally {
        await membership.close();
      }
    },
  };
}

/** Use on the owner-only token issuer after the worker routes are mounted. */
export async function httpsWorkerTokenReady(plane?: {
  ready: () => Promise<boolean>;
  workerRoutesMounted: () => boolean;
}) {
  return !!plane?.workerRoutesMounted() && (await plane.ready()) && plane.workerRoutesMounted();
}

/** Launch a dedicated host relay for one assigned lease, pinned to the operator's data origin. */
export async function startHttpsLeaseRelay(opts: {
  binary: string;
  deviceKeyFile: string;
  node: string;
  expectedOrigin: string;
  access: HttpsRelayAccess;
  caFile?: string;
  signal: AbortSignal;
}) {
  opts.signal.throwIfAborted();
  const origin = httpsOrigin(opts.expectedOrigin);
  if (opts.access.origin !== origin || !/^dp:[A-Za-z0-9_.:-]{1,252}$/.test(opts.access.grantId))
    throw new Error("Unexpected lease relay destination");
  const child = spawn(
    opts.binary,
    [
      "relay",
      "--coordinator",
      origin,
      "--device-key",
      opts.deviceKeyFile,
      "--device-node",
      opts.node,
      "--grant",
      opts.access.grantId,
      ...(opts.caFile ? ["--ca-file", opts.caFile] : []),
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const stop = () => {
    child.kill("SIGTERM");
  };
  opts.signal.addEventListener("abort", stop, { once: true });
  void closed.then(() => opts.signal.removeEventListener("abort", stop));
  const lines = createInterface({ input: child.stdout });
  try {
    const [line] = await Promise.race([
      once(lines, "line", { signal: AbortSignal.any([opts.signal, AbortSignal.timeout(10000)]) }),
      closed.then(() => {
        throw new Error("HTTPS lease relay exited");
      }),
      once(child, "error").then(([error]) => {
        throw error;
      }),
    ]);
    const endpoints = JSON.parse(line) as RelayEndpoints;
    if (!loopbackHttpOrigin(endpoints.loopback)) throw new Error("Invalid lease relay readiness");
    return {
      ...endpoints,
      close: async () => {
        stop();
        await closed;
      },
    };
  } catch (error) {
    stop();
    await closed;
    throw error;
  } finally {
    lines.close();
  }
}

/** Mount device enrollment, replication and the relay-backed worker routes on a single TLS listener. */
export async function listenHttpsWorkerCoordinator(opts: {
  plane: Awaited<ReturnType<typeof openHttpsWorkerPlane>>;
  tls: Omit<Parameters<typeof httpsListener>[0], "directory">;
  directory: DeviceMembership;
  replicaRoutes: readonly SyncRoutes[];
  signal: AbortSignal;
}) {
  const directory: DeviceMembership = {
    grant: (d) => opts.directory.grant(d),
    join: (d, t) => opts.directory.join(d, t),
    async retire(d) {
      await opts.directory.retire(d);
      const r = await opts.plane.revokeDevice(d.key);
      if (!r.ok) throw new Error(r.error.message);
    },
  };
  const service = syncServer({
    authenticator: httpsAuthenticator(directory),
    routes: [opts.plane.routes, ...opts.replicaRoutes],
  });
  const listener = await httpsListener({ ...opts.tls, directory }).listen(service, opts.signal);
  let mounted = true;
  void listener.closed.then(() => {
    mounted = false;
  });
  return {
    ...listener,
    workerRoutesMounted: () => mounted && !opts.signal.aborted,
    ready: opts.plane.ready,
  };
}
