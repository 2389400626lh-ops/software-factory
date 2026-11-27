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
 * | routes | `syncRoutes` over core's commit log (`sourceLog`), and `workerRoutes` over the dispatcher, re-proving a worker's grant before an assignment with `reauthenticateWith` |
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
 */
import { mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { EventEnvelope, NodeId, Principal } from "@agentrail/contracts";
import { PromotedStore } from "@agentrail/core";
import {
  type DirectorySnapshot,
  directoryDomain,
  directoryView,
  soloDirectory,
} from "@agentrail/directory";
import { createDataPlaneClient, createNetClient, type NetClient } from "@agentrail/net";
import type { CoreSource } from "@agentrail/server";
import type { EventStore } from "@agentrail/store";
import {
  type CoreLog,
  fileNodeKeys,
  type PeerAddress,
  type PeerAuthenticator,
  type PeerListener,
  type PeerSeen,
  reauthenticateWith,
  type SyncRoutes,
  sourceLog,
  syncRoutes,
  syncServer,
  tailnetAuthenticator,
  tailnetListener,
  unixAuthenticator,
  unixListener,
  workerRoutes,
} from "@agentrail/sync";
import {
  type AgentStageRequest,
  accessIn,
  type BlobStore,
  type DirectoryView,
  type GitProxy,
  type LeaseAccess,
  leaseState,
  type Scheduler,
  type WorkerGrant,
  type WorkflowEngine,
} from "@agentrail/workflow";
import {
  type CoordinatorIdentity,
  coordinatorIdentity,
  MAX_SOCKET_PATH,
  publishCoordinatorInfo,
  syncSocketPath,
} from "./coordinator-identity.ts";
import { DEFAULT_DATA_PLANE_PORT, DEFAULT_SYNC_PORT, type UpArgs } from "./up-args.ts";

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
    socketPath: string;
    net: NonNullable<ServeWorkersRuntime["net"]>;
    dataPlane: DataPlane;
    syncPort: number;
    dataPlanePort: number;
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
  const plan: ServeWorkersPlan = { identity: { coordinator, key }, socketPath };
  if (args.tailnetSocket) {
    const netSocket = resolve(cwd, args.tailnetSocket);
    plan.tailnet = {
      socketPath: netSocket,
      net: rt.net ?? createNetClient({ socketPath: netSocket }),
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
  if (state.state === "coordinator") return;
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
 * Where an attempt's sandbox reaches the git proxy from: a relayed worker's relay and a sandbox on
 * this host's loopback reach it on loopback; a Docker box on this host, from the bridge.
 */
export function gitReach(request: AgentStageRequest, worker: WorkerGrant): "loopback" | "docker" {
  if (worker.relay) return "loopback";
  return request.pool.spec.providers.some((p) => p.type === "docker") ? "docker" : "loopback";
}

/** What each lease gets (ADR-0014, ADR-0018): its git session, its model token, its relay grant. */
export function serveWorkersAccess(input: {
  plan: ServeWorkersPlan;
  gitProxy: GitProxy;
  gitCredential: NonNullable<LeaseAccess["git"]>["credential"];
  model: NonNullable<LeaseAccess["model"]>;
}): LeaseAccess {
  const plane = input.plan.tailnet?.dataPlane;
  return {
    git: { proxy: input.gitProxy, credential: input.gitCredential, reach: gitReach },
    model: input.model,
    ...(plane
      ? {
          dataPlane: {
            installGrant: (grant) => plane.installGrant(grant),
            renewGrant: (id, expiresAt) => plane.renewGrant(id, expiresAt),
            revokeGrant: (id) => plane.revokeGrant(id),
          },
        }
      : {}),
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

export type ServingWorkers = {
  identity: CoordinatorIdentity;
  /** Where workers and replicas reach this coordinator. */
  addresses: PeerAddress[];
  close(): Promise<void>;
};

/**
 * Startup steps 2 and 3: sweeps the lease table, opens the data plane, then the listeners. The
 * caller starts the scheduler afterwards (step 4). On a failure, what opened is closed again.
 */
export async function startServeWorkers(input: {
  plan: ServeWorkersPlan;
  stateDir: string;
  engine: WorkflowEngine;
  scheduler: Pick<Scheduler, "workers">;
  store: EventStore;
  source: CoreSource;
  blobs: BlobStore;
  owner: Principal;
  /** Every pool the factory's workflows name: what a worker on this machine may serve. */
  pools: readonly string[];
  /** The model proxy on loopback, for workers on this machine and the data plane. */
  modelProxyUrl: string;
  log: (line: string) => void;
  warn: (message: string) => void;
}): Promise<ServingWorkers> {
  const { plan, engine } = input;
  const node: NodeId = plan.identity.coordinator;
  // 2. Every lease that ran out while the coordinator was down loses its access first.
  await input.scheduler.workers.sweep();

  const stop = new AbortController();
  const closing: Promise<void>[] = [];
  const opened: (() => Promise<unknown>)[] = [];
  const closeAll = async () => {
    stop.abort();
    await Promise.allSettled(closing);
    for (const undo of opened.reverse()) await undo().catch(() => undefined);
  };
  const log = sourceLog(engine.core as unknown as CoreLog, node);
  const blobs = {
    store: input.blobs,
    async referenced(hash: string) {
      await input.source.sync();
      return input.source.referencesBlob(hash);
    },
  };
  const onPeer = (seen: PeerSeen) => {
    if (seen.kind === "hello")
      input.log(
        `${seen.peer.node} said hello over ${seen.peer.transport} (${seen.peer.roles.join(", ")}, factory ${seen.hello.version})`,
      );
    else
      input.warn(
        `${seen.peer.node} claims a log this coordinator doesn't hold (${seen.code}); it was refused`,
      );
  };
  const serve = async (listener: PeerListener, authenticator: PeerAuthenticator) => {
    const routes: SyncRoutes[] = [
      syncRoutes({ log, blobs, onPeer }),
      // Without `reauthenticate` every tailnet worker's claim is refused (R1a-H8).
      workerRoutes(input.scheduler.workers, {
        reauthenticate: reauthenticateWith(authenticator),
      }),
    ];
    const handler = syncServer({
      authenticator,
      routes,
      onError: (error) => input.warn(`sync route: ${(error as Error)?.message ?? String(error)}`),
    });
    const up = await listener.listen(handler, stop.signal);
    closing.push(up.closed);
    return up.address;
  };

  try {
    const addresses: PeerAddress[] = [];
    // 3. The data plane first, then the listeners that hand out its grants.
    const tailnet = plan.tailnet;
    if (tailnet) {
      const started = await tailnet.dataPlane.start({
        port: tailnet.dataPlanePort,
        modelTarget: input.modelProxyUrl,
      });
      if (!started.ok)
        fail(`factory-net refused to start the data plane: ${started.error.message}`);
      opened.push(() => tailnet.dataPlane.stop());
    }
    addresses.push(
      await serve(
        unixListener({ socketPath: plan.socketPath }),
        unixAuthenticator({ roles: ["worker", "replica"], pools: input.pools }),
      ),
    );
    if (tailnet) {
      const directory = directoryNow(input.store, input.owner);
      addresses.push(
        await serve(
          tailnetListener({ net: tailnet.net, stateDir: input.stateDir, port: tailnet.syncPort }),
          tailnetAuthenticator({
            whois: (addr) => tailnet.net.whois(addr),
            directory,
            keys: fileNodeKeys(join(input.stateDir, "node-keys.json")),
          }),
        ),
      );
    }
    // Workers on this machine reach the model proxy directly; they read where it is here.
    publishCoordinatorInfo(input.stateDir, { node, modelProxy: input.modelProxyUrl });
    let closed: Promise<void> | undefined;
    return {
      identity: plan.identity,
      addresses,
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
