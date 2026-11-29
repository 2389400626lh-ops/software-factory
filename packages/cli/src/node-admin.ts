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

/** Mount beside the HTTPS listener in the coordinator. Only the owner can connect to this socket. */
export async function listenNodeAdmin(
  stateDir: string,
  directory: ReturnType<typeof deviceDirectory>,
  owner: () => Promise<string | undefined>,
  signal: AbortSignal,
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
      if (req.path === "/nodes/token" && "role" in input && input.role === "worker")
        return errorResponse(syncError("forbidden", HTTPS_WORKER_TOKEN_REFUSAL));
      if (
        req.path === "/nodes/token" &&
        "role" in input &&
        input.role === "replica" &&
        "pools" in input &&
        Array.isArray(input.pools) &&
        input.pools.every((p) => typeof p === "string") &&
        Array.isArray(tags) &&
        tags.every((tag) => typeof tag === "string" && tag.length > 0)
      ) {
        return okResponse(
          await directory.mint(admin, { role: input.role, pools: input.pools, tags }),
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
  const admin = await listenNodeAdmin(
    options.stateDir,
    directory,
    async () => (await options.engine.projections("directory")).directory?.owner,
    signal,
  );
  try {
    const peer = await httpsListener({ ...options.tls, directory }).listen(server, signal);
    return {
      address: peer.address,
      nodeAdmin: { mint: directory.mint, forget: directory.forget },
      closed: Promise.all([peer.closed, admin.closed]).then(() => undefined),
    };
  } catch (e) {
    stop.abort();
    await admin.closed;
    throw e;
  }
}
