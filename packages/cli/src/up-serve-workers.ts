/**
 * `factory up --serve-workers`: a team's coordinator (ADR-0013, ADR-0014, ADR-0018). The engine,
 * the outbox, the timers, the effectors, gate passes, the model proxy and the git proxy stay here;
 * agent attempts run on workers (`factory worker`), which claim them through `WORKER_ROUTES`, and
 * trusted replicas (`factory replica`) copy the log through the sync routes.
 *
 * | Piece | Here |
 * |---|---|
 * | identity | `coordinatorIdentity` (coordinator-identity.ts): the node id kept in the state directory, the machine's key; core binds the store to it |
 * | lease access | the git proxy's sessions, a model-proxy token per lease (`mt:<leaseId>`), factory-net's data-plane grants on the tailnet |
 * | sync listener | `<state dir>/sync.sock` (0600, `unixListener`), and with `--tailnet-socket` a private socket factory-net exposes on `--sync-port` (`tailnetListener`) |
 * | routes | `syncRoutes` over core's commit log (`sourceLog`), and `workerRoutes` over the dispatcher, re-proving a worker's grant before an assignment with `reauthenticateWith`; the device-key HTTPS listener serves `syncRoutes` only, and refuses every worker route (`noWorkersOverHttps`): it has no data plane |
 * | authentication | the Unix socket's owner (every pool, both roles), or WhoIs on the tailnet with the directory as it stands now |
 *
 * **Startup order** (ADR-0018, "Restart"):
 * 1. the store is migrated if it is a Phase 1 store, and bound to this coordinator, by the
 *    engine's first transaction (`checkAuthority`, which also refuses a store promoted in solo
 *    mode, `PromotedStore`, and a store bound to another coordinator);
 * 2. the lease table is swept: every lease that expired while the coordinator was down loses its
 *    git session, model token and data-plane grant, and its attempt is reclaimed;
 * 3. the data plane and the sync and worker listeners open;
 * 4. only then does the scheduler start (the outbox, under core's ambiguity wait).
 *
 * **A restart within a lease's TTL** (ADR-0014; P2-R2a H3). factory-net outlives the coordinator,
 * and with it the data plane, its grants and the coordinator's exposures. Step 3 reclaims them: the
 * data plane is started again on its port (factory-net keeps the listener and every grant, and
 * points it at the model proxy as it is now), and a listener exposed to a socket that died with
 * the old process is taken over. An orderly stop leaves the data plane and its grants alone, as a
 * crash does, so a worker's lease still within its TTL renews and keeps its access once the
 * coordinator is back; each grant lapses on factory-net's clock otherwise. A renewal whose grant,
 * git session or model token is gone (factory-net or a proxy restarted too: their secrets aren't
 * kept, so nothing can put them back) hands the lease back and tells the worker so
 * (`surfaceLostAccess`), and the attempt is offered again at once.
 *
 * **MCP on a worker** (P2-F48, `serveWorkersMcp`). A lease whose profile names MCP servers, on a
 * worker whose hello said `mcp`, gets a run token for the coordinator's MCP gateway, minted in
 * the lease's handover beside its model token (the same grants as a local attempt, through
 * `wireMcp`'s broker), named in its data-plane grant, and sent as `access.mcp`. The broker's
 * deadline for the lease (`leaseAccess`) and the data-plane grant move with each renewal and end
 * with the lease, as the model token does. A relayed worker's `/mcp` reaches the gateway's
 * loopback TLS front through the data plane; a worker on this host dials that front itself.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { approvalPolicies } from "@agentrail/approvals";
import type { EventEnvelope, NodeId, NodeSummary, Principal } from "@agentrail/contracts";
import { enableStandby, missingBlobHolds, PromotedStore, storedRole } from "@agentrail/core";
import {
  DirectoryCommandError,
  type DirectorySnapshot,
  directoryDomain,
  directoryView,
  soloDirectory,
} from "@agentrail/directory";
import { createDataPlaneClient, createNetClient, type NetClient } from "@agentrail/net";
import type { McpGateway } from "@agentrail/sandbox/gateway";
import type { CoreSource, TeamOptions } from "@agentrail/server";
import type { EventStore } from "@agentrail/store";
import type { LeaseMcpAccess } from "@agentrail/sync";
import {
  type CoreLog,
  errorResponse,
  fileNodeKeys,
  handoffHandler,
  type PeerAddress,
  type PeerAuthenticator,
  type PeerSeen,
  promotionSourceLog,
  reauthenticateWith,
  SYNC_ROUTES,
  type SyncRoutes,
  syncError,
  syncPeerHandler,
  syncRoutes,
  syncServer,
  tailnetAuthenticator,
  tailnetListener,
  unixAuthenticator,
  unixListener,
  type WorkerRoutesService,
  workerRoutes,
} from "@agentrail/sync";
import {
  type AccessRecord,
  type AgentStageRequest,
  type ApprovalPolicies,
  accessIn,
  type BlobStore,
  type DirectoryView,
  type GitProxy,
  type LeaseAccess,
  leaseRecords,
  leaseState,
  type Scheduler,
  userActor,
  type WorkerGrant,
  type WorkflowEngine,
  type WorkflowEngineOptions,
} from "@agentrail/workflow";
import { readInventory } from "./coordinator.ts";
import {
  type CoordinatorIdentity,
  coordinatorIdentity,
  MAX_SOCKET_PATH,
  publishCoordinatorInfo,
  syncSocketPath,
} from "./coordinator-identity.ts";
import { wireDeviceCoordinator } from "./node-admin.ts";
import { DEFAULT_DATA_PLANE_PORT, DEFAULT_SYNC_PORT, type UpArgs } from "./up-args.ts";
import { coordinatorFiltered } from "./up-filtered.ts";
import { GIT_PROXY_PERSISTENCE } from "./up-git-proxy.ts";
import { openHttpsWorkerPlane } from "./up-https-relay.ts";
import type { RemoteMcpLease } from "./up-mcp.ts";
import { MODEL_TOKEN_PERSISTENCE } from "./up-model-proxy.ts";
import { coordinatorRetention } from "./up-retention.ts";

// The dispatcher logs adapter failures after extending its lease. Keep this failure scoped to
// the renewal that observed it, so the worker can retry without releasing the lease.
/**
 * What a renewal's access adapters couldn't make durable (P2-F41, P2-F43): the git keeper's
 * metadata or the model token's expiry. The worker is then refused retryably.
 */
type RenewalAccess = { gitPersistenceError?: string; modelPersistenceError?: string };
const renewalAccess = new AsyncLocalStorage<RenewalAccess>();

/** factory-net's data plane, as the coordinator drives it (`createDataPlaneClient`). */
export type DataPlane = Pick<
  ReturnType<typeof createDataPlaneClient>,
  "start" | "stop" | "installGrant" | "renewGrant" | "revokeGrant"
>;

/** What tests replace. Everything has a production default. */
export type ServeWorkersRuntime = {
  /** factory-net's node API (WhoIs, expose). Default: a client on `--tailnet-socket`. */
  net?: Pick<NetClient, "whois" | "expose" | "unexpose" | "status">;
  /** factory-net's data plane. Default: a client on `--tailnet-socket`. */
  dataPlane?: DataPlane;
  /** This machine's key (`machineKey`). */
  machineKey?: () => string;
  /** The host name a first start names the node after. */
  host?: () => string;
};

/** What `--serve-workers` decided before anything starts. */
export type ServeWorkersPlan = {
  identity: CoordinatorIdentity;
  /** The sync socket's path. */
  socketPath: string;
  tailnet?: {
    owner: string;
    socketPath: string;
    net: NonNullable<ServeWorkersRuntime["net"]>;
    dataPlane: DataPlane;
    syncPort: number;
    dataPlanePort: number;
  };
  /**
   * Access a renewal found gone, by id (a git session, a data-plane grant, a model token): what
   * `serveWorkersAccess` saw its enforcer answer, and `startServeWorkers` reports to the worker.
   */
  lost?: Set<string>;
  httpsData?: { origin: string; socketPath: string; certFile: string; keyFile: string };
  tailnetMcp?: ReturnType<typeof import("./up-factory-mcp.ts").factoryTailnetGitRelay>;
  devicePlane?: Awaited<ReturnType<typeof openHttpsWorkerPlane>>;
  /** Device-key HTTPS (P2-23): the listener's address, certificate and key. */
  https?: {
    host: string;
    port: number;
    cert: Buffer;
    key: Buffer;
    advertisedOrigin?: string;
  };
};

const fail = (message: string): never => {
  throw new Error(message);
};

/** The identity and the addresses, checked before anything starts. Throws what the user can fix. */
export function planServeWorkers(
  args: UpArgs,
  stateDir: string,
  cwd: string,
  rt: ServeWorkersRuntime = {},
): ServeWorkersPlan {
  const identity = coordinatorIdentity(stateDir, {
    ...(args.node ? { node: args.node } : {}),
    ...(rt.machineKey ? { key: rt.machineKey } : {}),
    ...(rt.host ? { host: rt.host } : {}),
  });
  if (!identity.ok) return fail(identity.error);
  const socketPath = args.syncSocket ? resolve(cwd, args.syncSocket) : syncSocketPath(stateDir);
  if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH)
    fail(
      `the sync socket's path ${socketPath} is longer than a Unix socket's may be (${MAX_SOCKET_PATH} bytes); pass --sync-socket <shorter path>`,
    );
  mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
  const { coordinator, key } = identity.value;
  const plan: ServeWorkersPlan = { identity: { coordinator, key }, socketPath, lost: new Set() };
  if (args.httpsPort !== undefined && args.tlsCert && args.tlsKey) {
    const read = (flag: string, file: string) => {
      try {
        return readFileSync(resolve(cwd, file));
      } catch (error) {
        return fail(`${flag} ${file}: ${(error as Error).message}`);
      }
    };
    if (args.httpsDataOrigin && args.httpsDataSocket) {
      if (
        args.tailnetSocket &&
        resolve(cwd, args.tailnetSocket) === resolve(cwd, args.httpsDataSocket)
      )
        fail("HTTPS and tailnet require separate factory-net sockets");
      plan.httpsData = {
        origin: args.httpsDataOrigin,
        socketPath: resolve(cwd, args.httpsDataSocket),
        certFile: resolve(cwd, args.tlsCert),
        keyFile: resolve(cwd, args.tlsKey),
      };
    }
    plan.https = {
      host: args.httpsHost ?? "127.0.0.1",
      port: args.httpsPort,
      cert: read("--tls-cert", args.tlsCert),
      key: read("--tls-key", args.tlsKey),
      ...(args.httpsOrigin ? { advertisedOrigin: args.httpsOrigin } : {}),
    };
  }
  if (args.tailnetSocket) {
    const netSocket = resolve(cwd, args.tailnetSocket);
    const owner = createHash("sha256")
      .update(JSON.stringify([coordinator, key, realpathSync(stateDir)]))
      .digest("hex");
    const net = rt.net ?? createNetClient({ socketPath: netSocket });
    plan.tailnet = {
      owner,
      socketPath: netSocket,
      net: {
        whois: (addr) => net.whois(addr),
        status: () => net.status(),
        expose: (req) => net.expose({ ...req, owner }),
        unexpose: (port) => net.unexpose(port, owner),
      },
      dataPlane: rt.dataPlane ?? createDataPlaneClient({ socketPath: netSocket }),
      syncPort: args.syncPort ?? DEFAULT_SYNC_PORT,
      dataPlanePort: args.dataPlanePort ?? DEFAULT_DATA_PLANE_PORT,
    };
  }
  return plan;
}

/**
 * Startup step 1: the engine's first transaction migrates a Phase 1 store and binds the store to
 * this coordinator, or refuses. `PromotedStore` (a store solo mode promoted, ADR-0018) and a store
 * bound to another coordinator (or, for a solo start, to a team's) are reported plainly, before
 * anything else starts. Throws the message.
 */
export async function checkAuthority(
  engine: Pick<WorkflowEngine, "core">,
  identity: CoordinatorIdentity | undefined,
): Promise<void> {
  let state: Awaited<ReturnType<WorkflowEngine["core"]["authority"]>>;
  try {
    state = await engine.core.authority();
  } catch (error) {
    if (error instanceof PromotedStore)
      return fail(
        error.bound
          ? `this store is bound to a team's coordinator, but its lease generation is ${error.generation}: a team's log starts and stays at epoch 1, so it can't be served. Start the coordinator on a new store (--state-dir <dir>). Nothing was written.`
          : `this store was promoted in solo mode (its lease generation is ${error.generation}), so it can't become a team coordinator's store: a team's log starts and stays at epoch 1. Keep running it without --serve-workers, or start the coordinator on a new store (--state-dir <dir>). Nothing was written.`,
      );
    throw error;
  }
  if (
    state.state === "coordinator" ||
    (identity &&
      (state.state === "retired" || state.state === "handing_off" || state.state === "recovering"))
  )
    return;
  if (state.following)
    return fail(
      `this store is a replica's copy of ${state.following.coordinator}'s log, and a replica never writes. Start factory up on its own state directory.`,
    );
  return fail(
    identity
      ? `this store is bound to another coordinator than ${identity.coordinator} on this machine (a store copied from another machine, or another --node): a team has one coordinator, and its store stays on its machine. Start this coordinator on a new store (--state-dir <dir>).`
      : "this store is bound to a team's coordinator: start it with `factory up --agents --serve-workers` on that machine. A copy of a team's store can't be run as a solo factory.",
  );
}

/** Whether a lease is live in the coordinator's lease table: its record open, its fence current. */
export async function liveLease(store: EventStore, leaseId: string, now: number): Promise<boolean> {
  return store.transaction(async (tx) => {
    const record = await accessIn(tx, leaseId);
    if (!record || record.closed) return false;
    return (await leaseState(tx, record.fence, now)).live;
  });
}

/**
 * Where an attempt's sandbox reaches the git proxy from: always loopback (P2-R2a H1). A coordinator
 * serving workers runs no agent itself, and each worker lane reaches the proxy from this host's
 * loopback or through its relay's: a relayed worker's relay dials the data plane; on this host,
 * the Docker egress gateway forwards to loopback (a bridge address is refused by its allowlist),
 * an SSH box's reverse tunnel ends on loopback, and the local provider is loopback.
 */
export function gitReach(_request: AgentStageRequest, _worker: WorkerGrant): "loopback" | "docker" {
  return "loopback";
}

/**
 * What each lease gets (ADR-0014, ADR-0018): its git session, its model token, its relay grant.
 * A renewal that its enforcer answers with "no such grant" (a session, grant or token gone) is
 * noted in `plan.lost`, for `surfaceLostAccess`.
 */
export function serveWorkersAccess(input: {
  plan: ServeWorkersPlan;
  store: EventStore;
  gitProxy: GitProxy;
  gitCredential: NonNullable<LeaseAccess["git"]>["credential"];
  model: NonNullable<LeaseAccess["model"]>;
  /** MCP on workers (P2-F48): its token minted with each lease's model token. */
  mcp?: ServeWorkersMcp;
}): LeaseAccess {
  const access = leaseAccessOf(input);
  return input.mcp ? input.mcp.access(access) : access;
}

function leaseAccessOf(input: {
  plan: ServeWorkersPlan;
  store: EventStore;
  gitProxy: GitProxy;
  gitCredential: NonNullable<LeaseAccess["git"]>["credential"];
  model: NonNullable<LeaseAccess["model"]>;
}): LeaseAccess {
  input.plan.lost ??= new Set();
  const lost = input.plan.lost;
  const tailPlane = input.plan.tailnet?.dataPlane;
  const httpsData = input.plan.httpsData;
  const devicePlane = httpsData
    ? createDataPlaneClient({ socketPath: httpsData.socketPath })
    : undefined;
  const plane = devicePlane
    ? {
        async installGrant(grant: Parameters<DataPlane["installGrant"]>[0]) {
          if (tailPlane && !grant.peerId.startsWith("sha256:"))
            return tailPlane.installGrant(grant);
          const ready = input.plan.devicePlane;
          if (!ready || !(await ready.ready()))
            return {
              ok: false,
              error: { code: "unavailable", message: "HTTPS worker plane unavailable" },
            } as const;
          return ready.plane.installGrant(grant);
        },
        async renewGrant(id: string, until: number) {
          const result = await devicePlane.renewGrant(id, until);
          return !result.ok && result.error.code === "not_found" && tailPlane
            ? tailPlane.renewGrant(id, until)
            : result;
        },
        async revokeGrant(id: string, cap?: number) {
          const results = await Promise.all([
            devicePlane.revokeGrant(id, cap),
            ...(tailPlane ? [tailPlane.revokeGrant(id, cap)] : []),
          ]);
          return (
            results.find((r) => !r.ok && r.error.code !== "not_found") ??
            results.find((r) => r.ok) ??
            results[0]!
          );
        },
      }
    : tailPlane;
  const git = input.gitProxy;
  const model = input.model;
  /** A renewal's answer: `codes` say the thing renewed is gone. */
  const noted = <T extends { ok: boolean; error?: { code: string } }>(
    id: string,
    result: T,
    codes: readonly string[],
  ): T => {
    if (!result.ok && result.error && codes.includes(result.error.code)) lost.add(id);
    return result;
  };
  const extend = git.extend?.bind(git);
  const freeze = git.freeze?.bind(git);
  const renewToken = model.renew?.bind(model);
  return {
    git: {
      proxy: {
        open: (request) => git.open(request),
        pushes: (sessionId) => git.pushes(sessionId),
        close: (sessionId) => {
          lost.delete(sessionId);
          return git.close(sessionId);
        },
        ...(extend
          ? {
              extend: async (sessionId: string, expiresAt: number) => {
                const result = await extend(sessionId, expiresAt);
                const renewal = renewalAccess.getStore();
                if (!result.ok && result.error.code === GIT_PROXY_PERSISTENCE && renewal)
                  renewal.gitPersistenceError = result.error.message;
                return noted(sessionId, result, ["not_found"]);
              },
            }
          : {}),
        ...(freeze ? { freeze } : {}),
      },
      credential: input.gitCredential,
      reach: gitReach,
    },
    model: {
      ...model,
      mint: (lease) => model.mint(lease),
      revoke: (id) => {
        lost.delete(id);
        return model.revoke(id);
      },
      ...(renewToken
        ? {
            renew: async (id: string, expiresAt: number) => {
              const result = await renewToken(id, expiresAt);
              const renewal = renewalAccess.getStore();
              if (!result.ok && result.error.code === MODEL_TOKEN_PERSISTENCE && renewal)
                renewal.modelPersistenceError = result.error.message;
              return noted(id, result, ["model_token"]);
            },
          }
        : {}),
    },
    ...(plane
      ? {
          dataPlane: {
            async installGrant(grant) {
              if (input.plan.tailnetMcp && grant.id.startsWith("dp:")) {
                const record = await input.store.transaction((tx) =>
                  accessIn(tx, grant.id.slice(3)),
                );
                if (record && /^mcp-[0-9a-f-]{36}$/.test(record.worker))
                  return input.plan.tailnetMcp.installGrant(grant);
              }
              return plane.installGrant(grant);
            },
            renewGrant: async (id, expiresAt) =>
              noted(id, await plane.renewGrant(id, expiresAt), ["not_found"]),
            async revokeGrant(id) {
              const leaseId = leaseOfId("dp:", id);
              const cap =
                leaseId !== undefined
                  ? await input.store.transaction(async (tx) => (await accessIn(tx, leaseId))?.cap)
                  : undefined;
              lost.delete(id);
              return cap === undefined ? plane.revokeGrant(id) : plane.revokeGrant(id, cap);
            },
          },
        }
      : {}),
  };
}

/** What `serveWorkersMcp` needs: the minting, the dispatcher's lease records, the gateway. */
export type ServeWorkersMcpOptions = {
  /**
   * Mints a lease's MCP access (`remoteMcpAccess` over `wireMcp`, in up-mcp.ts). Undefined: the
   * profile names no MCP server. A throw fails the lease's handover, which revokes what it opened.
   */
  mint(lease: RemoteMcpLease): Promise<LeaseMcpAccess | undefined>;
  /** The dispatcher's record of a lease (`Dispatcher.lease`): its request, worker, grant and cap. */
  lease(
    leaseId: string,
  ): Promise<Pick<AccessRecord, "request" | "worker" | "grantedAt" | "cap"> | undefined>;
  /** The gateway's loopback TLS front (`wireMcp`'s `gateway`): the data plane's MCP target. */
  gateway: McpGateway;
};

export type ServeWorkersMcp = ReturnType<typeof serveWorkersMcp>;

/** The lease a model token or data-plane grant id names (`mt:<lease>`, `dp:<lease>`). */
const leaseOfId = (prefix: "mt:" | "dp:", id: string) =>
  id.startsWith(prefix) ? id.slice(prefix.length) : undefined;

/**
 * MCP for a team's workers (P2-F48; ADR-0014, ADR-0018). One object, given to both
 * `serveWorkersAccess` (the lease's access, as the dispatcher opens and ends it) and
 * `startServeWorkers` (the worker routes and the data plane):
 *
 * - **Minted in the handover.** When the dispatcher mints a lease's model token, under writer
 *   authority and the lease's fence, a lease whose profile names MCP servers, on a worker whose
 *   hello said `mcp`, gets its MCP run token too. A failure fails the mint, so the handover ends
 *   and the dispatcher revokes what it opened, the broker's lease among them.
 * - **Named in the data-plane grant.** A relayed worker's grant (`dp:<lease>`) names the token, so
 *   the data plane forwards `/mcp` only with it, from that worker, while the grant lives: renewed
 *   with the lease, revoked when it ends, lapsing on factory-net's clock otherwise.
 * - **Sent with the assignment** as `access.mcp` (`LeaseMcpAccess`), a replayed claim's too.
 * - **Forgotten** when the lease's model token is revoked, which the dispatcher does when the
 *   lease ends. The broker's lease, which the token is checked against at every exchange, is ended
 *   then too (`leaseAccess.revokeLease`).
 * - **Not on a data plane that can't forward it.** factory-net outlives the coordinator, so a
 *   coordinator may start against an older one (`withoutRelay`): relayed workers then get no MCP
 *   token, and their MCP attempts fail closed, while workers on this host keep theirs.
 */
export function serveWorkersMcp(options: ServeWorkersMcpOptions) {
  const leases = new Map<string, LeaseMcpAccess>();
  /** What each worker's latest hello said. The dispatcher, too, keeps only the latest. */
  const capable = new Map<NodeId, boolean>();
  /** Whether each worker's grant is behind the relay, as the transport proved it last. */
  const relayed = new Map<NodeId, boolean>();
  let relayMcp = true;
  return {
    gateway: options.gateway,
    /** factory-net's data plane can't forward `/mcp`: relayed workers get no MCP token. */
    withoutRelay() {
      relayMcp = false;
    },
    /** The lease's MCP access now, by lease id (tests). */
    held: (leaseId: string) => leases.get(leaseId),
    /** The lease's access, with its MCP token minted beside its model token. */
    access(access: LeaseAccess): LeaseAccess {
      const model = access.model;
      const plane = access.dataPlane;
      return {
        ...access,
        ...(model
          ? {
              model: {
                ...model,
                async mint(lease) {
                  const minted = await model.mint(lease);
                  if (!minted.ok) return minted;
                  const record = await options.lease(lease.leaseId);
                  if (!record?.request.profile?.spec.mcp?.length) return minted;
                  if (capable.get(record.worker) !== true) return minted;
                  if (!relayMcp && relayed.get(record.worker) !== false) return minted;
                  try {
                    const mcp = await options.mint({
                      request: record.request,
                      leaseId: lease.leaseId,
                      grantedAt: record.grantedAt,
                      expiresAt: lease.expiresAt,
                      cap: lease.cap,
                    });
                    if (mcp) leases.set(lease.leaseId, mcp);
                  } catch (error) {
                    return {
                      ok: false,
                      error: {
                        code: "mcp_unavailable",
                        message: `its MCP token wasn't minted: ${error instanceof Error ? error.message : String(error)}`,
                      },
                    };
                  }
                  return minted;
                },
                revoke(id) {
                  const lease = leaseOfId("mt:", id);
                  if (lease !== undefined) leases.delete(lease);
                  return model.revoke(id);
                },
              },
            }
          : {}),
        ...(plane
          ? {
              dataPlane: {
                ...plane,
                installGrant(grant) {
                  const lease = leaseOfId("dp:", grant.id);
                  const mcp = lease === undefined ? undefined : leases.get(lease);
                  // factory-net's grant takes `mcpToken` beside `modelToken`; the client sends
                  // the grant as given (`DataPlaneGrant` in @agentrail/net doesn't name it yet).
                  const named: typeof grant & { mcpToken?: string } = mcp
                    ? { ...grant, mcpToken: mcp.token }
                    : grant;
                  return plane.installGrant(named);
                },
              },
            }
          : {}),
      };
    },
    /** The worker routes' service: each hello noted, each assignment with its MCP access. */
    service(service: WorkerRoutesService): WorkerRoutesService {
      return {
        ...service,
        admit(worker, grant, check) {
          relayed.set(worker, grant.relay);
          return service.admit(worker, grant, check);
        },
        hello(worker, hello) {
          capable.set(worker, hello.mcp === true);
          return service.hello(worker, hello);
        },
        async claim(worker, claim, signal) {
          const claimed = await service.claim(worker, claim, signal);
          if (!claimed.ok || !claimed.value) return claimed;
          const mcp = leases.get(claimed.value.lease.leaseId);
          if (!mcp) return claimed;
          return {
            ok: true,
            value: { ...claimed.value, access: { ...claimed.value.access, mcp } },
          };
        },
      };
    },
  };
}

/**
 * A worker's renewal, after the dispatcher renewed its lease: if any of the lease's access is gone
 * (`plan.lost`: its enforcer no longer holds it, and its secret was never kept, so it can't be put
 * back), the lease is handed back, so the attempt is offered again at once, and the worker hears
 * plainly why (`stale_fence`, `released`) rather than renewing a lease its sandbox can't use.
 */
export function surfaceLostAccess(
  service: WorkerRoutesService,
  store: EventStore,
  lost: Set<string>,
): WorkerRoutesService {
  return {
    ...service,
    async renew(worker, fence) {
      const access: RenewalAccess = {};
      const renewed = await renewalAccess.run(access, () => service.renew(worker, fence));
      if (renewed.ok && access.gitPersistenceError !== undefined)
        return {
          ok: false,
          error: {
            code: "unavailable",
            message: `The Git session could not be renewed: ${access.gitPersistenceError}`,
          },
        };
      if (renewed.ok && access.modelPersistenceError !== undefined)
        return {
          ok: false,
          error: {
            code: "unavailable",
            message: `The model token could not be renewed: ${access.modelPersistenceError}`,
          },
        };
      if (!renewed.ok || lost.size === 0) return renewed;
      const record = await store.transaction((tx) => accessIn(tx, renewed.value.leaseId));
      const held: { id: string; what: string }[] = [];
      if (record?.git) held.push({ id: record.git.sessionId, what: "its git session" });
      if (record?.dataPlane)
        held.push({ id: record.dataPlane.grantId, what: "its data-plane grant" });
      if (record?.model) held.push({ id: record.model.id, what: "its model token" });
      const gone = held.filter((g) => lost.has(g.id));
      if (gone.length === 0) return renewed;
      for (const g of gone) lost.delete(g.id);
      await service.release(worker, fence, "shutdown");
      return {
        ok: false,
        error: {
          code: "stale_fence",
          reason: "released",
          message: `The lease can't keep its access: ${gone.map((g) => g.what).join(" and ")} ${gone.length > 1 ? "are" : "is"} gone (factory-net or a proxy restarted, and access is never kept in a form that can be put back). The lease was handed back, and the attempt is offered again.`,
        },
      };
    },
  };
}

/**
 * The directory as it stands now, folded from the log as it grows, for WhoIs on the tailnet: a
 * person's node is a replica only while its owner may `read_restricted`. A factory with no
 * directory (`factory team init` not run) is solo: only its owner.
 */
export function directoryNow(store: EventStore, owner: Principal) {
  const projection = directoryDomain().projections.directory;
  let snapshot: DirectorySnapshot | null = null;
  let cursor: number | string = 0;
  let chain: Promise<unknown> = Promise.resolve();
  const read = async (): Promise<DirectoryView> => {
    for (;;) {
      const page = await store.transaction((tx) => tx.historyPage(cursor, 256));
      for (const { position, event } of page) {
        cursor = position;
        const e = event as EventEnvelope;
        if (projection.appliesTo?.(e) !== false)
          snapshot = projection.reduce(snapshot, e) as DirectorySnapshot | null;
      }
      if (page.length < 256) break;
    }
    return snapshot ? directoryView(snapshot) : soloDirectory(owner);
  };
  return (): Promise<DirectoryView> => {
    const next = chain.then(read, read);
    chain = next.catch(() => undefined);
    return next;
  };
}

/**
 * The team's directory in the run engine (P2-24, ADR-0015): its domain composed beside the run
 * domain (`composeDomains`), so a run command's transaction reads the directory's row, and the
 * approval policies resolve roles through it. With no directory yet (`factory team init` not run),
 * the view is undefined and runs behave as in solo mode.
 */
export const teamDirectory: NonNullable<WorkflowEngineOptions["directory"]> = {
  domain: directoryDomain(),
  view: (views) =>
    views.directory ? directoryView(views.directory as DirectorySnapshot) : undefined,
  approvals: (directory) => approvalPolicies({ directory }) as unknown as ApprovalPolicies,
};

/**
 * The nodes this coordinator has heard from (`TEAM_API_ROUTES.nodes`): workers as the worker
 * routes admitted them (their grant) and as they said hello, replicas as they said hello.
 */
export function nodeList(heartbeatMs: number, now: () => number = Date.now) {
  const seen = new Map<NodeId, NodeSummary & { at: number }>();
  const touch = (id: NodeId, change: (n: NodeSummary) => NodeSummary) => {
    const at = now();
    const was: NodeSummary = seen.get(id) ?? {
      id,
      key: "",
      roles: [],
      transport: "unix",
      lastSeenAt: new Date(at).toISOString(),
      state: "connected",
    };
    seen.set(id, { ...change(was), lastSeenAt: new Date(at).toISOString(), at });
  };
  const role = (roles: NodeSummary["roles"], r: NodeSummary["roles"][number]) =>
    roles.includes(r) ? roles : [...roles, r];
  return {
    /** The dispatcher, recording each worker call before it is served. */
    observe(service: WorkerRoutesService): WorkerRoutesService {
      return {
        ...service,
        admit(worker, grant, check) {
          touch(worker, (n) => ({
            ...n,
            key: grant.key,
            roles: role(n.roles, "worker"),
            transport: grant.relay ? "tailnet" : "unix",
            ...(grant.pools === "*" ? {} : { pools: [...grant.pools] }),
            ...(grant.tags === "*" ? {} : { tags: [...grant.tags] }),
          }));
          return service.admit(worker, grant, check);
        },
        hello(worker, hello) {
          touch(worker, (n) => ({
            ...n,
            version: hello.version,
            capacity: { agents: hello.capacity.agents, free: hello.capacity.agents },
          }));
          return service.hello(worker, hello);
        },
        claim(worker, claim, signal) {
          touch(worker, (n) => ({
            ...n,
            ...(n.capacity ? { capacity: { ...n.capacity, free: claim.free } } : {}),
          }));
          return service.claim(worker, claim, signal);
        },
      };
    },
    /** A replica's (or a worker's) sync hello. */
    peer(event: PeerSeen) {
      if (event.kind !== "hello") return;
      const { peer, hello } = event;
      touch(peer.node, (n) => ({
        ...n,
        key: peer.key,
        roles: peer.roles.reduce(role, n.roles),
        transport: peer.transport,
        ...(peer.owner ? { owner: peer.owner } : {}),
        version: hello.version,
      }));
    },
    nodes(): NodeSummary[] {
      const at = now();
      return [...seen.values()].map(({ at: last, ...n }) => ({
        ...n,
        state: at - last <= 2 * heartbeatMs ? "connected" : at - last <= 600_000 ? "stale" : "gone",
      }));
    },
  };
}

/**
 * What the server serves a team from (P2-21's `TeamOptions`): the directory's row from the run
 * engine, directory changes as commands on its `directory` stream, and the node list. Passed
 * before `factory team init` too: the owner socket initializes the directory through it.
 */
export function teamOptions(input: {
  node: NodeId;
  engine: WorkflowEngine;
  nodes: NonNullable<TeamOptions["nodes"]>;
}): TeamOptions {
  const { engine } = input;
  return {
    node: input.node,
    async authorityView() {
      const state = await engine.core.authority();
      if (state.state === "replica") throw Error("coordinator binding unavailable");
      const missing = await engine.options.store.transaction(missingBlobHolds);
      return {
        id: input.node,
        role: "coordinator",
        epoch: state.authority.epoch,
        authority: state.state === "coordinator" ? "active" : state.state,
        ...(state.state === "retired" || state.state === "handing_off"
          ? { successor: { node: state.successor.node } }
          : {}),
        ...(missing.length && { missingBlobHolds: missing }),
      };
    },
    async directory() {
      const views = (await engine.core.projections("directory")) as {
        directory?: DirectorySnapshot | null;
      };
      return views.directory ?? null;
    },
    async changeDirectory(command, actor, key) {
      try {
        const result = await engine.handle({
          key: `directory:${key}`,
          stream: "directory",
          actor: userActor(actor),
          body: command as never,
        });
        if (result.ok) return { ok: true };
        throw new Error(`the directory change wasn't recorded: ${result.error}`);
      } catch (error) {
        if (error instanceof DirectoryCommandError)
          return { ok: false, error: error.code as never };
        throw error;
      }
    },
    nodes: () => input.nodes(),
  };
}

/** The Host values the coordinator's tailnet browser listener answers (P2-21's allowlist). */
export async function tailnetHosts(
  net: Pick<NetClient, "status">,
  port: number,
): Promise<string[]> {
  const status = await net.status();
  const self = status.ok ? status.value.self : undefined;
  if (!self) return fail("factory-net isn't on the tailnet: the web app can't be served there");
  const names = [self.hostName, self.dnsName.replace(/\.$/, "")].filter(Boolean);
  return [...new Set(names)].map((name) => (port === 80 ? name : `${name}:${port}`));
}

/**
 * The worker routes on the device-key HTTPS listener: refused, every one. A worker's sandboxes
 * need the coordinator's data plane for their git and model traffic, which only the Unix socket
 * (this host) and the tailnet (factory-net's) have, so an attempt claimed here couldn't run.
 */
export const noWorkersOverHttps: SyncRoutes = {
  prefix: SYNC_ROUTES.worker,
  async handle() {
    return errorResponse(
      syncError(
        "forbidden",
        "this coordinator serves workers over its Unix socket and the tailnet, where its data plane is; its HTTPS listener serves replicas and device enrollment only",
      ),
    );
  },
};

export type ServingWorkers = {
  identity: CoordinatorIdentity;
  /** Where workers and replicas reach this coordinator. */
  addresses: PeerAddress[];
  /** The nodes it has heard from. */
  nodes(): Promise<NodeSummary[]>;
  retentionChanged?(): Promise<void>;
  nodeAdmin?: Awaited<ReturnType<typeof wireDeviceCoordinator>>["nodeAdmin"];
  close(): Promise<void>;
};

/**
 * Startup steps 2 and 3: sweeps the lease table, acquires the listeners, then opens the data plane. The
 * caller starts the scheduler afterwards (step 4). On a failure, what opened is closed again.
 */
export async function startServeWorkers(input: {
  plan: ServeWorkersPlan;
  stateDir: string;
  engine: WorkflowEngine;
  scheduler: Pick<Scheduler, "workers">;
  store: EventStore;
  source: Pick<CoreSource, "sync" | "referencesBlob">;
  blobs: BlobStore;
  owner: Principal;
  /** Every pool the factory's workflows name: what a worker on this machine may serve. */
  pools: readonly string[];
  /** The model proxy on loopback, for workers on this machine and the data plane. */
  modelProxyUrl: string;
  heartbeatMs: number;
  log: (line: string) => void;
  warn: (message: string) => void;
  /** MCP on workers (P2-F48): the same object `serveWorkersAccess` was given. */
  mcp?: ServeWorkersMcp;
  remoteLeaseExpiry?: NonNullable<
    Parameters<typeof openHttpsWorkerPlane>[0]["mcpClient"]
  >["leaseExpiry"];
}): Promise<ServingWorkers> {
  const { plan, engine } = input;
  const node: NodeId = plan.identity.coordinator;
  const known = nodeList(input.heartbeatMs);
  const records = leaseRecords(input.store);
  // 2. Every lease that ran out while the coordinator was down loses its access first.
  await input.scheduler.workers.sweep();

  const stop = new AbortController();
  const closing: Promise<void>[] = [];
  let ready = false;
  const closeAll = async () => {
    ready = false;
    stop.abort();
    await Promise.allSettled(closing);
  };
  const inventoryFile = process.env.FACTORY_OPERATOR_INVENTORY;
  const inventory = inventoryFile ? await readInventory(inventoryFile) : undefined;
  const local = { node, key: plan.identity.key };
  const candidate = inventory?.candidates[0];
  const standby =
    candidate &&
    inventory &&
    (await input.store.transaction(async (tx) => {
      const role = await storedRole(tx);
      const retired =
        role?.role === "coordinator" && role.lifecycle?.state === "retired"
          ? { epoch: role.authority.epoch, successor: role.lifecycle.successor }
          : undefined;
      const entry = retired
        ? inventory.epochs.find((e) => e.epoch === retired.epoch)
        : inventory.epochs.at(-1);
      if (entry?.key !== local.key)
        throw Error("operator inventory belongs to a different coordinator");
      if (retired) {
        // Later inventories may appoint another standby. Serve the sealed log, and
        // grant the transfer route only when its peer still matches this retirement.
        const { successor } = retired;
        return successor.key === candidate.key && successor.node === candidate.node
          ? candidate
          : undefined;
      }
      if (candidate.key === local.key) return;
      const successor = { node: candidate.node, key: candidate.key };
      if (role?.role !== "coordinator" || !role.lifecycle)
        await enableStandby(tx, local, successor);
      else {
        const old = JSON.parse((await tx.get("authority", "standby")) ?? "null");
        if (old?.key !== successor.key || old.node !== successor.node)
          throw Error("standby appointment changed");
      }
      return candidate;
    }));
  let transfer: ReturnType<typeof handoffHandler> | undefined;
  if (standby && inventory) {
    transfer = handoffHandler(
      input.store,
      local,
      standby,
      async (operation) => {
        const deadline = await input.store.transaction(async (tx) => {
          const key = "handoff:" + operation;
          const record = JSON.parse((await tx.get("authority", key)) ?? "null");
          if (!record || record.canceled) throw Error("handoff_canceled");
          // Handoffs begun by an older binary start their full waiting interval here.
          if (record.startedAt === undefined) {
            record.startedAt = engine.clock();
            await tx.put("authority", key, JSON.stringify(record));
          }
          return record.startedAt + inventory.maxCapabilityLifetimeMs;
        });
        if (!(await input.scheduler.workers.drainForHandoff(operation, deadline)))
          return { revoked: false, inFlight: [] };
        if (!inventory.holders.length || engine.clock() >= deadline)
          return { revoked: true, inFlight: [] };
        const path = process.env.FACTORY_HANDOFF_ACKS;
        if (!path || !existsSync(path)) return { revoked: false, inFlight: [] };
        const proof = JSON.parse(await readFile(path, "utf8"));
        const revoked =
          proof.operation === operation &&
          proof.revision === inventory.revision &&
          proof.coordinatorKey === local.key &&
          Array.isArray(proof.revoked) &&
          inventory.holders.every((id) => proof.revoked.includes(id));
        return { revoked, inFlight: [] };
      },
      engine.clock,
    );
  }
  const log = promotionSourceLog(engine.core as unknown as CoreLog, node, {}, transfer);
  const filtered = coordinatorFiltered(engine, node, input.owner);
  const syncFor = (routes: SyncRoutes): SyncRoutes => ({
    ...routes,
    handle(peer, req) {
      if (peer.roles.includes("filtered_replica")) return filtered(peer, req);
      const appointed =
        transfer &&
        standby &&
        peer.roles.includes("replica") &&
        !peer.roles.includes("filtered_replica") &&
        peer.node === standby.node &&
        peer.key === (standby.transportKey ?? standby.key);
      return routes.handle(appointed ? { ...peer, roles: [...peer.roles, "standby"] } : peer, req);
    },
  });
  const blobs = {
    store: input.blobs,
    async referenced(hash: string) {
      await input.source.sync();
      return input.source.referencesBlob(hash);
    },
  };
  const onPeer = (seen: PeerSeen) => {
    known.peer(seen);
    if (seen.kind === "hello")
      input.log(
        `${seen.peer.node} said hello over ${seen.peer.transport} (${seen.peer.roles.join(", ")}, factory ${seen.hello.version})`,
      );
    else
      input.warn(
        `${seen.peer.node} claims a log this coordinator doesn't hold (${seen.code}); it was refused`,
      );
  };
  plan.lost ??= new Set();
  const lost = surfaceLostAccess(input.scheduler.workers, input.store, plan.lost);
  const workers = input.mcp ? input.mcp.service(lost) : lost;
  const onError = (error: unknown) =>
    input.warn(`sync route: ${(error as Error)?.message ?? String(error)}`);
  const router = (authenticator: PeerAuthenticator) => ({
    routes: [
      syncFor(syncRoutes({ log, blobs, onPeer })),
      // Without reauthentication, a tailnet worker's claim is refused (R1a-H8).
      workerRoutes(known.observe(workers), {
        reauthenticate: reauthenticateWith(authenticator),
      }),
    ],
    onError,
  });
  const starting = () =>
    Promise.resolve(errorResponse(syncError("unavailable", "The coordinator is starting.")));

  try {
    const addresses: PeerAddress[] = [];
    // 3. Acquire the listeners before changing the model route that existing grants use.
    // The sync handlers wait for the data plane before serving workers.
    const tailnet = plan.tailnet;
    const unixAuth = unixAuthenticator({ roles: ["worker", "replica"], pools: input.pools });
    const unixHandler = syncServer({ authenticator: unixAuth, ...router(unixAuth) });
    const unix = await unixListener({ socketPath: plan.socketPath }).listen(
      (caller, request) => (ready ? unixHandler(caller, request) : starting()),
      stop.signal,
    );
    closing.push(unix.closed);
    addresses.push(unix.address);
    if (tailnet) {
      const authenticator = tailnetAuthenticator({
        whois: (addr) => tailnet.net.whois(addr),
        directory: directoryNow(input.store, input.owner),
        keys: fileNodeKeys(join(input.stateDir, "node-keys.json")),
      });
      const handle = syncPeerHandler(router(authenticator));
      const exposed = await tailnetListener({
        net: tailnet.net,
        stateDir: input.stateDir,
        port: tailnet.syncPort,
        authenticator,
        onError,
      }).listen((peer, request) => (ready ? handle(peer, request) : starting()), stop.signal);
      closing.push(exposed.closed);
      addresses.push(exposed.address);
    }
    // Device-key HTTPS (P2-23): its own authenticator and the node-admin socket beside it. It
    // serves replicas and device enrollment only: it has no data plane for a worker's sandboxes,
    // so a worker's call is refused before the dispatcher sees it (P2-R2a M2).
    const https = plan.https;
    let nodeAdmin: ServingWorkers["nodeAdmin"];
    if (https) {
      const up = await wireDeviceCoordinator({
        stateDir: input.stateDir,
        engine: engine.core as unknown as Parameters<typeof wireDeviceCoordinator>[0]["engine"],
        tls: https,
        routes: () =>
          (plan.httpsData
            ? [syncRoutes({ log, blobs, onPeer })]
            : [syncRoutes({ log, blobs, onPeer }), noWorkersOverHttps]
          ).map(syncFor),
        ...(plan.httpsData && {
          plane: async (directory) => {
            const cfg = plan.httpsData!;
            const gateway = input.mcp?.gateway;
            const plane = await openHttpsWorkerPlane({
              authority: stop.signal,
              stateDir: input.stateDir,
              socketPath: cfg.socketPath,
              request: {
                port: Number(new URL(cfg.origin).port || 443),
                modelTarget: input.modelProxyUrl,
                owner: plan.identity.key,
                ...(gateway && {
                  mcp: { port: gateway.port, serverName: gateway.serverName, caPem: gateway.caPem },
                }),
                https: {
                  origin: cfg.origin,
                  bindIp: https.host,
                  certFile: cfg.certFile,
                  keyFile: cfg.keyFile,
                },
              },
              directory,
              service: known.observe(workers),
              ...(input.remoteLeaseExpiry && {
                mcpClient: {
                  active: async (d) => (await directory.grant(d))?.role === "mcp_client",
                  leaseExpiry: input.remoteLeaseExpiry,
                },
              }),
              grantCap: (id) =>
                input.store.transaction(async (tx) => (await accessIn(tx, id.slice(3)))?.cap),
              nodeForKey: async (key) =>
                (
                  (await engine.core.projections("directory")) as unknown as {
                    directory: DirectorySnapshot | null;
                  }
                ).directory?.nodes?.find((n) => n.key === key && !n.inactive)?.node,
            });
            plan.devicePlane = plane;
            return plane;
          },
        }),
        signal: stop.signal,
      });
      closing.push(up.closed);
      addresses.push(up.address);
      nodeAdmin = up.nodeAdmin;
    }
    // Publish the local address before reconciling the plane, the last fallible step.
    publishCoordinatorInfo(input.stateDir, { node, modelProxy: input.modelProxyUrl });
    if (tailnet) {
      const gateway = input.mcp?.gateway;
      // With MCP, a worker's `/mcp` goes to the gateway's TLS front, its certificate pinned.
      const request: Parameters<DataPlane["start"]>[0] & { mcp?: McpGateway } = {
        port: tailnet.dataPlanePort,
        modelTarget: input.modelProxyUrl,
        owner: tailnet.owner,
        ...(gateway
          ? { mcp: { port: gateway.port, serverName: gateway.serverName, caPem: gateway.caPem } }
          : {}),
      };
      let started = await tailnet.dataPlane.start(request);
      if (!started.ok && request.mcp) {
        // An older factory-net (it outlives the coordinator) knows no MCP target: without it,
        // relayed workers' MCP attempts fail closed, and everything else works.
        const { mcp: _mcp, ...plain } = request;
        const again = await tailnet.dataPlane.start(plain);
        if (again.ok) {
          input.mcp?.withoutRelay();
          input.warn(
            `MCP: factory-net's data plane can't forward a worker's MCP requests (${started.error.message}): it is older than this coordinator. Attempts whose profiles name MCP servers won't run on workers over the tailnet until factory-net is restarted.`,
          );
          started = again;
        }
      }
      if (!started.ok)
        fail(`factory-net refused to start the data plane: ${started.error.message}`);
    }
    // Let grants for leases that outlive this process lapse on factory-net's clock.
    const sweeper = coordinatorRetention(input.store, engine, input.warn);
    stop.signal.addEventListener("abort", () => closing.push(sweeper.close()), { once: true });
    ready = true;
    let closed: Promise<void> | undefined;
    return {
      retentionChanged: sweeper.trigger,
      identity: plan.identity,
      addresses,
      ...(nodeAdmin && { nodeAdmin }),
      async nodes() {
        const open = await records.open();
        const running = await input.store.transaction(async (tx) => {
          const at = Date.now();
          const byWorker = new Map<NodeId, NonNullable<NodeSummary["running"]>>();
          for (const { leaseId } of open) {
            const record = await accessIn(tx, leaseId);
            if (!record || record.closed) continue;
            const lease = await leaseState(tx, record.fence, at);
            if (!lease.live) continue;

            const entries = byWorker.get(record.worker) ?? [];
            entries.push({
              runId: record.runId,
              stage: record.stage,
              leaseExpiresAt: new Date(lease.expires).toISOString(),
            });
            byWorker.set(record.worker, entries);
          }
          return byWorker;
        });
        return known.nodes().map((node) => ({
          ...node,
          ...(node.roles.includes("worker") ? { running: running.get(node.id) ?? [] } : {}),
        }));
      },
      close: () => {
        closed ??= closeAll();
        return closed;
      },
    };
  } catch (error) {
    await closeAll();
    throw error;
  }
}

/** A peer address as a person writes it: `unix:<path>`, a tailnet `host[:port]`, an HTTPS origin. */
export function showAddress(address: PeerAddress): string {
  if (address.transport === "unix") return `unix:${address.socketPath}`;
  if (address.transport === "https") return address.origin;
  return `${address.host}${address.port === undefined ? "" : `:${address.port}`}`;
}
