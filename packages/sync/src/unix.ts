/**
 * The `unix` transport (ADR-0013): HTTP over a 0600 socket in the state directory, for a worker
 * or replica process beside the coordinator. Only the socket's owner can connect, and that is the
 * whole proof: the caller's node id is the one it declares, and its roles are configured.
 */
import { chmod, lstat, mkdtemp, rename, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import type { NodeId } from "@agentrail/contracts";
import { isNodeId, syncError } from "./codec.ts";
import {
  NODE_HEADER,
  type NodeRole,
  type PeerAuthenticator,
  type PeerListener,
  type PeerTransport,
} from "./contract.ts";
import { requestOverUnix, serveHttp } from "./http.ts";

export type UnixTransportOptions = {
  /** This node's id, declared in `NODE_HEADER` on every request. */
  node: NodeId;
  /** A request's timeout when it sets none. Default 10 s. */
  timeoutMs?: number;
};

/** Reaches peers on this machine by their socket. Other addresses are `unreachable`. */
export function unixTransport(options: UnixTransportOptions): PeerTransport {
  const timeoutMs = options.timeoutMs ?? 10_000;
  return {
    async request(peer, request) {
      if (peer.transport !== "unix")
        return {
          ok: false,
          error: {
            code: "unreachable",
            message: `the unix transport can't reach a ${peer.transport} address`,
          },
        };
      return requestOverUnix(peer.socketPath, {
        ...request,
        headers: { ...request.headers, [NODE_HEADER]: options.node },
        timeoutMs: request.timeoutMs ?? timeoutMs,
      });
    },
  };
}

/**
 * Serves the sync routes on a Unix socket only its owner can connect to.
 *
 * The socket is bound inside a private (0700) directory, set to 0600 there, and only then moved
 * to `socketPath`, so it is never reachable with looser permissions, not even for a moment. A
 * stale socket at `socketPath` is replaced.
 */
export function unixListener(options: { socketPath: string }): PeerListener {
  const { socketPath } = options;
  return {
    async listen(handle, signal) {
      const uid = process.getuid?.();
      const server = createServer(
        serveHttp(handle, (headers) => ({
          transport: "unix",
          declaredNode: headers[NODE_HEADER] ?? "",
          ...(uid === undefined ? {} : { uid }),
        })),
      );
      const nursery = await mkdtemp(join(dirname(socketPath), ".sync-"));
      let inode: bigint | undefined;
      try {
        await chmod(nursery, 0o700);
        const born = join(nursery, "s");
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(born, () => {
            server.off("error", reject);
            resolve();
          });
        });
        await chmod(born, 0o600);
        await rename(born, socketPath);
        inode = (await lstat(socketPath, { bigint: true })).ino;
      } catch (error) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        throw error;
      } finally {
        await rm(nursery, { recursive: true, force: true });
      }

      const closed = new Promise<void>((resolve) => {
        const stop = () => {
          server.close(async () => {
            // Remove the socket, unless another listener has taken the path since.
            try {
              if ((await lstat(socketPath, { bigint: true })).ino === inode)
                await rm(socketPath, { force: true });
            } catch {
              // Already gone.
            }
            resolve();
          });
          server.closeAllConnections();
        };
        if (signal.aborted) stop();
        else signal.addEventListener("abort", stop, { once: true });
      });
      return { address: { transport: "unix", socketPath }, closed };
    },
  };
}

export type UnixAuthenticatorOptions = {
  /** What a process on this machine may be, by configuration (`factory up --serve-workers`). */
  roles: readonly NodeRole[];
  /** Workers: the pools they may serve and the tags pools match against. */
  pools?: readonly string[];
  tags?: readonly string[];
};

/**
 * Vouches for callers of the Unix socket. The socket's mode is the proof (only its owner
 * connects), so the node id is the declared one and the key names the owner: `unix:<uid>`.
 */
export function unixAuthenticator(options: UnixAuthenticatorOptions): PeerAuthenticator {
  return {
    async authenticate(caller) {
      if (caller.transport !== "unix")
        return {
          ok: false,
          error: syncError("unauthenticated", "this listener vouches only for its Unix socket"),
        };
      if (!isNodeId(caller.declaredNode))
        return {
          ok: false,
          error: syncError("forbidden", `declare a node id in ${NODE_HEADER}`),
        };
      if (options.roles.length === 0)
        return { ok: false, error: syncError("forbidden", "this node grants local peers no role") };
      return {
        ok: true,
        value: {
          transport: "unix",
          node: caller.declaredNode,
          key: `unix:${caller.uid ?? "owner"}`,
          roles: [...options.roles],
          ...(options.pools ? { pools: [...options.pools] } : {}),
          ...(options.tags ? { tags: [...options.tags] } : {}),
        },
      };
    },
  };
}
