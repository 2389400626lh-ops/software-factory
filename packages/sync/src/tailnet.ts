/**
 * The `tailnet` transport (ADR-0013, ADR-0005): HTTP through factory-net.
 *
 * - **Calling.** `NetClient.fetch` reaches a peer by its tailnet name, with a timeout per request
 *   and an abort signal, so a 30 s long-poll neither times out at 10 s nor outlives its caller.
 * - **Listening.** The sync listener is a 0600 Unix socket in a 0700 directory, and factory-net
 *   exposes it on a tailnet port as a private target. Only factory-net connects to it, so the
 *   `Factory-Net-Remote-Addr` it sets can't come from a local process (ADR-0015).
 * - **Identity.** WhoIs on that address says which node called. Its declared id must be the
 *   node's host name, and the id stays bound to the first stable node key seen under it.
 */
import type { NodeId, Principal } from "@agentrail/contracts";
import { listenPrivateUnix, type NetClient, REMOTE_ADDR_HEADER, type WhoIs } from "@agentrail/net";
import type { DirectoryView } from "@agentrail/workflow";
import { errorResponse, isNodeId, splitPath, syncError } from "./codec.ts";
import {
  FACTORY_CAPABILITY,
  type InboundPeerRequest,
  NODE_HEADER,
  type NodeGrant,
  type NodeRole,
  type PeerAuthenticator,
  type PeerIdentity,
  type PeerListener,
  type PeerResponse,
  type PeerTransport,
  SYNC_LIMITS,
  SYNC_PREFIX,
  SYNC_ROUTES,
  type SyncError,
  type TransportError,
} from "./contract.ts";
import { serveAdmittedHttp } from "./http.ts";
import type { NodeKeys } from "./keys.ts";

export type TailnetTransportOptions = {
  net: Pick<NetClient, "fetch">;
  /** This node's id: its tailnet host name, declared in `NODE_HEADER` on every request. */
  node: NodeId;
  /** The peer's sync port when an address names none. */
  port?: number;
  /** A request's timeout when it sets none. Default 10 s. */
  timeoutMs?: number;
};

/** factory-net's failures that mean "ask again later", as the transport contract names them. */
function transportError(code: string, message: string): TransportError {
  if (code === "timeout" || code === "aborted") return { code, message };
  if (code === "bad_response" || code === "bad_request") return { code: "protocol", message };
  // Offline, no route, or a policy drop, which looks the same (ADR-0005).
  return { code: "unreachable", message: `${code}: ${message}` };
}

/** Reaches tailnet peers through this node's factory-net. Other addresses are `unreachable`. */
export function tailnetTransport(options: TailnetTransportOptions): PeerTransport {
  return {
    async request(peer, request) {
      if (peer.transport !== "tailnet")
        return {
          ok: false,
          error: {
            code: "unreachable",
            message: `the tailnet transport can't reach a ${peer.transport} address`,
          },
        };
      const port = peer.port ?? options.port;
      const host = peer.host.includes(":") ? `[${peer.host}]` : peer.host;
      const url = `http://${host}${port === undefined ? "" : `:${port}`}${request.path}`;
      const timeoutMs = request.timeoutMs ?? options.timeoutMs;
      const answer = await options.net.fetch(url, {
        method: request.method,
        headers: { ...request.headers, [NODE_HEADER]: options.node },
        ...(request.body === undefined ? {} : { body: request.body }),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
      });
      if (!answer.ok)
        return { ok: false, error: transportError(answer.error.code, answer.error.message) };
      const { status, headers, body } = answer.value;
      return { ok: true, value: { status, headers, body } };
    },
  };
}

export type TailnetListenerOptions = {
  net: Pick<NetClient, "expose" | "unexpose" | "status">;
  /** An absolute directory only this user can enter: the private socket is made under it. */
  stateDir: string;
  /** The tailnet port peers call. Never the browser API's. */
  port: number;
  authenticator: PeerAuthenticator;
  onError?: (error: unknown) => void;
};

function requiredRole(path: string): NodeRole | undefined {
  const { pathname } = splitPath(path);
  if (pathname.startsWith(SYNC_ROUTES.worker)) return "worker";
  if (pathname === SYNC_ROUTES.log) return "replica";
  if (!pathname.startsWith(`${SYNC_PREFIX}/`)) return undefined;
  const [first = "", ...parts] = pathname.slice(SYNC_PREFIX.length + 1).split("/");
  try {
    const route = decodeURIComponent(first);
    if ((route === "commits" && parts.length === 2) || (route === "blobs" && parts.length === 1))
      return "replica";
  } catch {
    // The route handler reports malformed paths.
  }
}

/**
 * Serves the sync routes on a tailnet port, behind a socket only factory-net reaches. A caller is
 * whatever `Factory-Net-Remote-Addr` says, which the authenticator resolves with WhoIs.
 */
export function tailnetListener(options: TailnetListenerOptions): {
  listen(
    handle: (peer: PeerIdentity, request: InboundPeerRequest) => Promise<PeerResponse>,
    signal: AbortSignal,
  ): ReturnType<PeerListener["listen"]>;
} {
  const { net, stateDir, port } = options;
  return {
    async listen(handle, signal) {
      const local = await listenPrivateUnix(
        serveAdmittedHttp(async (head) => {
          try {
            const who = await options.authenticator.authenticate({
              transport: "tailnet",
              declaredNode: head.headers[NODE_HEADER] ?? "",
              remoteAddr: head.headers[REMOTE_ADDR_HEADER] ?? "",
            });
            if (!who.ok) return errorResponse(who.error);
            const role = requiredRole(head.path);
            if (role && !who.value.roles.includes(role))
              return errorResponse(syncError("forbidden", `only a ${role} may call this route`));
            return {
              limit: head.method === "PUT" ? SYNC_LIMITS.blobBytes : SYNC_LIMITS.requestBytes,
              receive: (request) => handle(who.value, request),
            };
          } catch (error) {
            options.onError?.(error);
            throw error;
          }
        }),
        stateDir,
        { authorizeContinue: true },
      );
      let host: string;
      try {
        const exposed = await net.expose({ port, target: local.target, private: true });
        if (!exposed.ok)
          throw new Error(
            `factory-net refused to expose the sync listener: ${exposed.error.message}`,
          );
        const status = await net.status();
        const self = status.ok ? status.value.self : undefined;
        if (!self) {
          await net.unexpose(port);
          throw new Error("factory-net isn't on the tailnet, so the sync listener has no address");
        }
        host = self.hostName;
      } catch (error) {
        await local.close();
        throw error;
      }
      const closed = new Promise<void>((resolve) => {
        const stop = async () => {
          // factory-net may be gone already; the private socket closes either way.
          await net.unexpose(port).catch(() => undefined);
          await local.close();
          resolve();
        };
        if (signal.aborted) void stop();
        else signal.addEventListener("abort", () => void stop(), { once: true });
      });
      return { address: { transport: "tailnet", host, port }, closed };
    },
  };
}

// ─── Identity ────────────────────────────────────────────────────────────────────────────────────

const ROLES = new Set<string>(["worker", "replica"]);
const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/** The grants a capability map carries under `FACTORY_CAPABILITY`. Anything else is ignored. */
export function nodeGrants(capMap: Record<string, unknown[]>): NodeGrant[] {
  const grants: NodeGrant[] = [];
  for (const entry of capMap[FACTORY_CAPABILITY] ?? []) {
    if (typeof entry !== "object" || entry === null) continue;
    const { role, pools, tags } = entry as Record<string, unknown>;
    if (typeof role !== "string" || !ROLES.has(role)) continue;
    if ((pools !== undefined && !strings(pools)) || (tags !== undefined && !strings(tags)))
      continue;
    grants.push({
      role: role as NodeRole,
      ...(pools === undefined ? {} : { pools }),
      ...(tags === undefined ? {} : { tags }),
    });
  }
  return grants;
}

export type TailnetAuthenticatorOptions = {
  /** WhoIs on a tailnet `ip:port` (`NetClient.whois`). */
  whois: NetClient["whois"];
  /** The directory as it stands now: who a tailnet user is, and what they may do. */
  directory: () => DirectoryView | Promise<DirectoryView>;
  /** Which stable node key each node id is bound to. */
  keys: NodeKeys;
};

/**
 * Says who a tailnet caller is (ADR-0013's table):
 *
 * - **A tagged node** holds the roles its grants give it, and a worker's pools and tags come
 *   from its worker grants. No grant, no role.
 * - **A person's node** is a `replica` when, and only when, its owner, resolved through the
 *   directory as it stands now, may `read_restricted`: a replica holds the whole log, restricted
 *   events included, so a `replica` grant on a person's node gives nothing by itself. Its
 *   `worker` grants count as a tagged node's do.
 * - **The node id** a caller declares must be its WhoIs host name, and that id stays bound to
 *   the first stable node key seen under it.
 */
/** A DNS name as a tailnet gives one: labels of letters, digits and hyphens, 253 bytes at most. */
const DNS_NAME =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

/**
 * The names WhoIs proves a node answers to (P2-49): its host name, then its MagicDNS name
 * (`node.name`, which factory-net gives as the node's fully qualified name without the trailing
 * dot), each lowercased and kept only when it is a DNS name, once each.
 */
export function tailnetNames(who: Pick<WhoIs, "node">): string[] {
  const out: string[] = [];
  for (const raw of [who.node.hostName, who.node.name]) {
    const name = raw.trim().toLowerCase().replace(/\.$/, "");
    if (DNS_NAME.test(name) && !out.includes(name)) out.push(name);
  }
  return out;
}

export function tailnetAuthenticator(options: TailnetAuthenticatorOptions): PeerAuthenticator {
  const refuse = (error: SyncError) => ({ ok: false, error }) as const;
  return {
    async authenticate(caller) {
      if (caller.transport !== "tailnet" || caller.remoteAddr === "")
        return refuse(
          syncError("unauthenticated", "the request didn't arrive through factory-net"),
        );
      const answer = await options.whois(caller.remoteAddr);
      if (!answer.ok) {
        const { code, message } = answer.error;
        return code === "unreachable" || code === "timeout" || code === "unavailable"
          ? refuse(
              syncError("unavailable", `factory-net couldn't answer WhoIs: ${message}`, {
                retryAfterMs: 1000,
              }),
            )
          : refuse(syncError("unauthenticated", `WhoIs doesn't know the caller: ${message}`));
      }
      const who: WhoIs = answer.value;
      const node = who.node.hostName;
      if (!isNodeId(node) || caller.declaredNode !== node)
        return refuse(
          syncError(
            "forbidden",
            `the node id in ${NODE_HEADER} isn't the caller's tailnet host name`,
          ),
        );
      if (who.node.id === "")
        return refuse(syncError("unauthenticated", "WhoIs gave no stable node key"));

      const grants = nodeGrants(who.capMap);
      const roles = new Set<NodeRole>();
      let owner: Principal | undefined;
      if (who.kind === "user") {
        // A person's machine replicates on its owner's standing, read from the directory on
        // every request. A grant can't stand in for it: grant-only replicas are tagged nodes.
        const directory = await options.directory();
        owner = directory.resolve({ kind: "tailnet", login: who.user.loginName, id: who.user.id });
        for (const grant of grants) if (grant.role !== "replica") roles.add(grant.role);
        if (directory.can(owner, "read_restricted")) roles.add("replica");
      } else for (const grant of grants) roles.add(grant.role);
      if (roles.size === 0)
        return refuse(
          syncError(
            "forbidden",
            who.kind === "tagged"
              ? "this tagged node has no factory grant"
              : "this node's owner may not hold a replica, and the node has no grant",
          ),
        );
      const bound = await options.keys.bind(node, who.node.id);
      if (bound !== who.node.id)
        return refuse(
          syncError(
            "forbidden",
            `node id ${node} is bound to another node key; an admin must forget the node first`,
          ),
        );
      const workers = grants.filter((grant) => grant.role === "worker");
      const identity: PeerIdentity = {
        transport: "tailnet",
        node,
        key: who.node.id,
        roles: [...roles],
        ...(workers.length > 0
          ? {
              pools: [...new Set(workers.flatMap((grant) => grant.pools ?? []))],
              tags: [...new Set(workers.flatMap((grant) => grant.tags ?? []))],
            }
          : {}),
        ...(owner ? { owner } : {}),
        tailnetNames: tailnetNames(who),
      };
      return { ok: true, value: identity };
    },
  };
}
