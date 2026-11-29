import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DeviceRefusal, deviceDirectory } from "@agentrail/directory";
import {
  errorResponse,
  httpsAuthenticator,
  httpsListener,
  isNodeId,
  okResponse,
  parseJson,
  type Reauthenticate,
  reauthenticateWith,
  type SyncRoutes,
  syncError,
  syncServer,
  unixListener,
} from "@agentrail/sync";
import { HTTPS_WORKER_TOKEN_REFUSAL } from "./node-args.ts";
import {
  httpsWorkerTokenReady,
  listenHttpsWorkerCoordinator,
  type openHttpsWorkerPlane,
} from "./up-https-relay.ts";

/** Mount beside the HTTPS listener in the coordinator. Only the owner can connect to this socket. */
export async function listenNodeAdmin(
  stateDir: string,
  directory: ReturnType<typeof deviceDirectory>,
  owner: () => Promise<string | undefined>,
  signal: AbortSignal,
  mountedCoordinator?: Parameters<typeof httpsWorkerTokenReady>[0],
) {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  return unixListener({ socketPath: join(stateDir, "node-admin.sock") }).listen(async (_, req) => {
    const id = await owner();
    if (!id) return errorResponse(syncError("forbidden", "initialize the team directory first"));
    const admin = {
      actor: { kind: "user", id },
      authenticatedBy: { kind: "owner_socket" },
    } as const;
    const input = parseJson(req.body)?.value;
    if (req.method !== "POST" || !input || typeof input !== "object")
      return errorResponse(syncError("invalid", "expected a node command"));
    const tags = "tags" in input ? input.tags : [];
    try {
      if (req.path === "/nodes/forget" && "node" in input && isNodeId(input.node)) {
        await directory.forget(admin, input.node);
        return okResponse(true);
      }
      if (
        req.path === "/nodes/token" &&
        "role" in input &&
        input.role === "worker" &&
        !(await httpsWorkerTokenReady(mountedCoordinator))
      )
        return errorResponse(syncError("forbidden", HTTPS_WORKER_TOKEN_REFUSAL));
      if (
        req.path === "/nodes/token" &&
        "role" in input &&
        (input.role === "replica" ||
          input.role === "worker" ||
          input.role === "filtered_replica" ||
          input.role === "mcp_client") &&
        "pools" in input &&
        Array.isArray(input.pools) &&
        input.pools.every((p) => typeof p === "string") &&
        Array.isArray(tags) &&
        tags.every((tag) => typeof tag === "string" && tag.length > 0)
      ) {
        return okResponse(
          await directory.mint(admin, {
            role: input.role,
            pools: input.pools,
            tags,
            ...("userId" in input && typeof input.userId === "string" && { userId: input.userId }),
          }),
        );
      }
      return errorResponse(syncError("invalid", "invalid node command"));
    } catch (e) {
      if (e instanceof DeviceRefusal) return errorResponse(syncError("forbidden", e.message));
      throw e;
    }
  }, signal);
}

/** Both listeners share one token issuer and stop together if either fails to start. */
export async function wireDeviceCoordinator(options: {
  stateDir: string;
  engine: Parameters<typeof deviceDirectory>[0];
  tls: Omit<Parameters<typeof httpsListener>[0], "directory">;
  plane?: (
    directory: ReturnType<typeof deviceDirectory>,
  ) => Promise<Awaited<ReturnType<typeof openHttpsWorkerPlane>>>;
  routes: (reauthenticate: Reauthenticate) => readonly SyncRoutes[];
  signal: AbortSignal;
}) {
  const directory = deviceDirectory(options.engine);
  const authenticator = httpsAuthenticator(directory);
  const server = syncServer({
    authenticator,
    routes: options.routes(reauthenticateWith(authenticator)),
  });
  const stop = new AbortController();
  const signal = AbortSignal.any([options.signal, stop.signal]);
  const plane = await options.plane?.(directory);
  let listening = false;
  try {
    const peer = plane
      ? await listenHttpsWorkerCoordinator({
          plane,
          directory,
          tls: options.tls,
          replicaRoutes: options.routes(reauthenticateWith(authenticator)),
          signal,
        })
      : await httpsListener({ ...options.tls, directory }).listen(server, signal);
    listening = true;
    const mounted =
      "workerRoutesMounted" in peer
        ? (peer as Awaited<ReturnType<typeof listenHttpsWorkerCoordinator>>)
        : undefined;
    const closed = peer.closed.finally(() => {
      stop.abort();
      return plane?.close();
    });
    try {
      const admin = await listenNodeAdmin(
        options.stateDir,
        directory,
        async () => (await options.engine.projections("directory")).directory?.owner,
        signal,
        mounted,
      );
      return {
        address: peer.address,
        nodeAdmin: {
          workerReady: () => httpsWorkerTokenReady(mounted),
          mint: async (...args: Parameters<typeof directory.mint>) => {
            if (args[1].role === "worker" && !(await httpsWorkerTokenReady(mounted)))
              throw new DeviceRefusal(HTTPS_WORKER_TOKEN_REFUSAL);
            return directory.mint(...args);
          },
          forget: directory.forget,
        },
        closed: Promise.all([closed, admin.closed]).then(() => undefined),
      };
    } catch (error) {
      stop.abort();
      await closed;
      throw error;
    }
  } catch (error) {
    stop.abort();
    if (plane && !listening) await plane.close();
    throw error;
  }
}
