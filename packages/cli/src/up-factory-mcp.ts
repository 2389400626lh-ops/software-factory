import { join } from "node:path";
import type { ContextService } from "@agentrail/context";
import type { FactoryMcpSessionResponse } from "@agentrail/contracts";
import {
  type ClaimRun,
  canonicalMcpOrigin,
  type ExtraTool,
  factoryMcpHandler,
  factorySessions,
  remoteFactoryAdapter,
  remoteFactoryIngress,
  type Session,
  type SessionPeer,
  type SessionRelay,
  sessionMismatch,
  sessionRequest,
  sessionResponseFor,
  sessionRevoke,
} from "@agentrail/factory-mcp";
import {
  createDataPlaneClient,
  type DataPlaneGrant,
  listenPrivateUnix,
  loopbackHttpOrigin,
  type NetClient,
  relayGitRemote,
} from "@agentrail/net";
import { deviceKey, tlsHttpServer } from "@agentrail/sync";
import {
  accessIn,
  type Dispatcher,
  type LeaseAccess,
  leaseRecords,
  leaseState,
  type WorkerGrant,
  type WorkflowEngine,
} from "@agentrail/workflow";
import metadata from "../package.json" with { type: "json" };
import { credentialRequest } from "./credential-lane.ts";
import { type CoordinatorTools, coordinatorMcpHandler } from "./up-factory-mcp-tools.ts";
import { startHttpsLeaseRelay } from "./up-https-relay.ts";

type GitAccess = NonNullable<LeaseAccess["git"]>;

/** Solo mode's in-process executor opens its own git session. Only the untrusted MCP
 * worker needs the dispatcher to open one and retain push evidence for its report. */
export function factoryMcpGitAccess(
  proxy: GitAccess["proxy"],
  credential: GitAccess["credential"],
) {
  return {
    proxy,
    credential,
    reach: () => "loopback" as const,
    enabledFor: (worker: WorkerGrant) => !worker.trusted,
  };
}

/** Mount handle at POST /mcp. Keep the issuer on the coordinator side of the gateway. */
export function wireFactoryMcp(opts: {
  origin: string;
  publicOrigin?: string;
  allowedOrigins?: readonly string[];
  teamControl?: boolean;
  extraTools?: readonly ExtraTool[];
  sessionRelay?: SessionRelay;
  engine: WorkflowEngine;
  context: ContextService;
  dispatcher: Dispatcher;
  coordinator?: CoordinatorTools;
  /** Default: the dispatcher's own `claimRun` (P2-32b). */
  claimRun?: ClaimRun;
}) {
  const { engine } = opts;
  const sessions = factorySessions(engine.options.store, engine.clock, (view) =>
    sessionMismatch(opts.dispatcher, view),
  );
  if (opts.publicOrigin) canonicalMcpOrigin(opts.publicOrigin);
  async function endRemoteLeases(removed: readonly Session[]) {
    const workers = new Set(removed.filter((s) => s.peer).map((s) => s.worker));
    if (!workers.size) return;
    for (const r of await leaseRecords(engine.options.store).open()) {
      if (workers.has(r.worker)) await opts.dispatcher.release(r.worker, r.fence, "shutdown");
    }
  }
  function handler(peer?: SessionPeer) {
    const settings = { ...opts, sessions, verifiedPeer: () => peer };
    const run = opts.coordinator
      ? coordinatorMcpHandler({ ...settings, version: metadata.version }, opts.coordinator)
      : factoryMcpHandler(settings);
    if (!opts.teamControl) return run;
    return async (request: Request) => {
      const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(
        request.headers.get("authorization") ?? "",
      )?.[1];
      const session = token && (await sessions.authenticate(token));
      if (!session) return run(request);
      const leases = (await leaseRecords(engine.options.store).open()).filter(
        (r) => r.worker === session.worker && r.runId === session.runId,
      );
      let forward = run;
      for (const lease of leases) {
        const next = forward;
        forward = (req) =>
          credentialRequest(
            req,
            opts.dispatcher.control.enterCredentialLane,
            lease.leaseId,
            "factory_mcp",
            next,
          );
      }
      return forward(request);
    };
  }
  return {
    sessions,
    heldFor: sessions.heldFor,
    invalidateRemote: async () => endRemoteLeases(await sessions.invalidateRemote()),
    remoteLeaseExpiry: (grantId: string, peer: SessionPeer) =>
      engine.options.store.transaction(async (tx) => {
        if (!grantId.startsWith("dp:")) return;
        const r = await accessIn(tx, grantId.slice(3));
        if (!r || r.closed || r.handingBack || r.dataPlane?.grantId !== grantId) return;
        const session = await sessions.forWorker(r.worker, tx);
        if (
          !session?.peer ||
          session.peer.transport !== peer.transport ||
          session.peer.key !== peer.key ||
          session.runId !== r.runId ||
          !session.scopes.includes("work.claim")
        )
          return;
        if ((await leaseState(tx, r.fence, engine.clock())).live) return session.expiresAt;
      }),
    handle: handler(),
    handlePeer: (request: Request, peer: SessionPeer) => handler(peer)(request),
    async issueSession(body: unknown): Promise<Response> {
      const parsed = sessionRequest.safeParse(body);
      if (!parsed.success)
        return Response.json({ ok: false, error: "Invalid run, scopes or TTL" }, { status: 400 });
      const { runId, ttlSeconds, peer } = parsed.data;
      if (peer && !opts.publicOrigin)
        return Response.json({ error: "Remote origin unavailable" }, { status: 400 });
      const scopes = [...new Set(parsed.data.scopes)];
      const expiresAt = engine.clock() + ttlSeconds * 1000;
      const result = await sessions.issueHeld({ runId, scopes, expiresAt, ...(peer && { peer }) });
      if (!result.ok) {
        if (result.error === "ineligible")
          return Response.json({ ok: false, error: result.message }, { status: 422 });
        if (result.error === "already_held")
          return Response.json(
            { ok: false, error: "Another session holds this run" },
            { status: 409 },
          );
        return Response.json({ ok: false, error: "Unknown or finished run" }, { status: 404 });
      }
      const issued: FactoryMcpSessionResponse = {
        url: new URL("/mcp", peer ? opts.publicOrigin : opts.origin).href,
        token: result.token,
        scopes,
        expiresAt: new Date(expiresAt).toISOString(),
      };
      return Response.json(issued, { status: 201, headers: { "cache-control": "no-store" } });
    },
    async revokeSession(body: unknown): Promise<Response> {
      const parsed = sessionRevoke.safeParse(body);
      if (!parsed.success)
        return Response.json({ ok: false, error: "Expected a session token" }, { status: 400 });
      await sessions.revoke(parsed.data.token, endRemoteLeases);
      return new Response(null, { status: 204 });
    },
  };
}

/** Each ingress supplies its own canonical authority. Only a private socket carries WhoIs metadata. */
export async function listenRemoteFactoryMcp(
  opts: { origin: string; wire: ReturnType<typeof wireFactoryMcp> } & (
    | {
        transport: "https";
        host: string;
        port: number;
        cert: Buffer | string;
        key: Buffer | string;
        roleFor: (binding: { node: string; key: string }) => Promise<string | undefined>;
      }
    | {
        transport: "tailnet";
        net: Pick<NetClient, "whois" | "expose" | "unexpose">;
        stateDir: string;
        port: number;
        owner: string;
        tlsFiles?: { certFile: string; keyFile: string };
      }
  ),
) {
  const { origin, wire } = opts;
  if (opts.transport === "https") {
    const receive = remoteFactoryIngress({ ...opts, handlePeer: wire.handlePeer });
    const server = tlsHttpServer(
      { cert: opts.cert, key: opts.key, minVersion: "TLSv1.3" },
      receive,
    );
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(opts.port, opts.host, resolve);
    });
    return {
      close: () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        }),
    };
  }
  const ingress = remoteFactoryIngress({
    origin,
    transport: "tailnet",
    handlePeer: wire.handlePeer,
    async whoisKey(addr) {
      const r = await opts.net.whois(addr);
      if (
        r.ok &&
        r.value.capMap["agentrail.dev/cap/factory"]?.some(
          (entry) =>
            entry && typeof entry === "object" && "role" in entry && entry.role === "mcp_client",
        )
      )
        return r.value.node.id;
    },
  });
  const socket = await listenPrivateUnix(ingress, opts.stateDir, { authorizeContinue: true });
  const r = await opts.net.expose({
    port: opts.port,
    target: socket.target,
    private: true,
    owner: opts.owner,
    ...(opts.tlsFiles
      ? { tls: "files" as const, tlsFiles: opts.tlsFiles }
      : { tls: "tailnet-cert" as const }),
  });
  if (!r.ok) {
    await socket.close();
    throw new Error(r.error.message);
  }
  return {
    async close() {
      try {
        await opts.net.unexpose(opts.port, opts.owner);
      } finally {
        await socket.close();
      }
    },
  };
}

/** Tailnet external-session access uses the existing per-host relay and an exclusive git grant. */
export function factoryTailnetGitRelay(opts: {
  socketPath: string;
  port: number;
  leaseExpiry: (id: string, peer: SessionPeer) => Promise<number | undefined>;
}) {
  const plane = createDataPlaneClient({ socketPath: opts.socketPath });
  const sessionRelay: SessionRelay = {
    ready: (peer) =>
      peer.transport === "tailnet" ? plane.tailnetReady(opts.port) : Promise.resolve(false),
    confirms: async (id, peer) =>
      peer.transport === "tailnet" &&
      !!(await opts.leaseExpiry(id, peer)) &&
      (await plane.confirmsTailnetGit(id, peer.key)),
  };
  return {
    sessionRelay,
    /** Install only for a Factory session's dispatcher lease. Normal workers use their own plane adapter. */
    async installGrant(grant: DataPlaneGrant) {
      const until = await opts.leaseExpiry(grant.id, { transport: "tailnet", key: grant.peerId });
      if (!grant.gitSessionId || !until || until < grant.expiresAt)
        return {
          ok: false,
          error: { code: "forbidden", message: "Expected live Factory git session" },
        } as const;
      return plane.installGrant({
        id: grant.id,
        peerId: grant.peerId,
        gitSessionId: grant.gitSessionId,
        expiresAt: grant.expiresAt,
        maxExpiresAt: Math.min(until, grant.maxExpiresAt ?? grant.expiresAt),
        mcpClient: true,
      });
    },
    renewGrant: plane.renewGrant,
    revokeGrant: plane.revokeGrant,
  };
}

/** Tailnet host adapter for a local MCP client and its running factory-net git relay. */
export function openFactoryTailnetAdapter(opts: {
  session: unknown;
  origin: string;
  relayOrigin: string;
  net: Pick<NetClient, "fetch">;
}) {
  const relay = loopbackHttpOrigin(opts.relayOrigin);
  if (!relay) throw new Error("Expected the host git relay's loopback origin");
  return remoteFactoryAdapter({
    origin: opts.origin,
    session: opts.session,
    tailnetPost: (url, req) => opts.net.fetch(url, req),
    localGitRemote: async (_, url) => relayGitRemote(url, relay.origin),
  });
}

/** Host client for an owner-issued HTTPS handoff. Both origins are operator configuration. */
export async function openFactoryHttpsAdapter(opts: {
  session: unknown;
  origin: string;
  dataOrigin: string;
  stateDir: string;
  node: string;
  binary: string;
  caFile?: string;
  ca?: Buffer | string;
}) {
  if (canonicalMcpOrigin(opts.dataOrigin) === canonicalMcpOrigin(opts.origin))
    throw new Error("Factory MCP and relay require distinct HTTPS origins");
  const session = sessionResponseFor([opts.origin]).parse(opts.session);
  const lifetime = Date.parse(session.expiresAt) - Date.now();
  if (lifetime <= 0 || lifetime > 8 * 3600_000) throw new Error("Invalid Factory session lifetime");
  const stop = new AbortController();
  const leases = new Map<string, ReturnType<typeof startHttpsLeaseRelay>>();
  const closeLease = async (id: string) => {
    const opening = leases.get(id);
    leases.delete(id);
    if (opening) await (await opening).close();
  };
  const device = await deviceKey(opts.stateDir);
  const adapter = await remoteFactoryAdapter({
    session,
    origin: opts.origin,
    device: { key: device, node: opts.node, ...(opts.ca && { ca: opts.ca }) },
    endGit: closeLease,
    async localGitRemote(leaseId, remoteUrl) {
      let opening = leases.get(leaseId);
      if (!opening) {
        opening = startHttpsLeaseRelay({
          binary: opts.binary,
          expectedOrigin: opts.dataOrigin,
          access: { origin: opts.dataOrigin, grantId: `dp:${leaseId}` },
          signal: stop.signal,
          node: opts.node,
          deviceKeyFile: join(opts.stateDir, "device-key.pem"),
          ...(opts.caFile && { caFile: opts.caFile }),
        });
        leases.set(leaseId, opening);
        void opening.catch(() => leases.delete(leaseId));
      }
      return relayGitRemote(remoteUrl, (await opening).loopback);
    },
  });
  let closing: Promise<void> | undefined;
  const close = () => {
    clearTimeout(timer);
    stop.abort();
    closing ??= Promise.all([adapter.close(), ...Array.from(leases.keys(), closeLease)]).then(
      () => undefined,
    );
    return closing;
  };
  const timer = setTimeout(() => void close().catch(() => undefined), lifetime);
  return { ...adapter, close };
}
