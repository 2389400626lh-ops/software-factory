/**
 * `factory replica --coordinator <addr> [--rebuild]` (ADR-0013, ADR-0018): a trusted, read-only
 * copy of a team coordinator's log on this machine, for its owner to browse offline.
 *
 * | Piece | From |
 * |---|---|
 * | the copy | `replicaLog` over `sqliteReplicaStore` (@agentrail/sync): each commit ingested in one transaction, its chain and writer checked; a store holding anything else is refused, never adopted |
 * | following | `replicator`: hello, then the commits after the last one held, long-polled; it binds the authority it first sees and stops on a fork or `ahead` until `--rebuild` |
 * | blobs | `replicaBlobs`: the local cache, then the coordinator's sync route, each checked against its hash; a pinned run's blobs are fetched as their commits arrive |
 * | the domain | the run and directory domains in one engine (`composeDomains`), so the replica holds the directory's projection beside the runs' |
 * | serving | the replica's server (P2-21, `packages/server`): the owner socket in the state directory and `factory login` sessions, read-only, 503 `replica_syncing` until the baseline. Passed in as `ReplicaRuntime.serve`; without it the replica copies and serves nothing |
 *
 * A replica writes nothing the coordinator sees and never promotes (Phase 3). It is granted only
 * to tagged replica nodes and to machines whose owner may `read_restricted`; the coordinator
 * decides that from the transport (WhoIs and the directory), not from anything said here.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { approvalPolicies } from "@agentrail/approvals";
import { budgetPolicy } from "@agentrail/budgets";
import type { NodeId, Principal } from "@agentrail/contracts";
import { composeDomains, type Domain, engine, type Json, type Views } from "@agentrail/core";
import { type DirectorySnapshot, directoryDomain } from "@agentrail/directory";
import { createNetClient, type NetClient } from "@agentrail/net";
import { coreSource, eventDisclosure, type Serve, startServer } from "@agentrail/server";
import { type EventStore, openSqlite, type SqliteOpen } from "@agentrail/store";
import {
  deviceKey,
  httpsTransport,
  type LocalReplicaBlobs,
  type LocalReplicaLog,
  type LocalReplicator,
  type PeerAddress,
  type PeerTransport,
  type ReplicaCore,
  type ReplicaStatus,
  replicaBlobs,
  replicaLog,
  replicaReads,
  replicator,
  tailnetTransport,
  unixTransport,
} from "@agentrail/sync";
import { directoryBlobStore } from "@agentrail/verify";
import { runBlobReferences, runDomain } from "@agentrail/workflow";
import { nodeIdFromHost, OWNER_SOCKET } from "./coordinator-identity.ts";
import { VERSION } from "./main.ts";
import { readDeviceProfile } from "./node.ts";
import type { ReplicaArgs } from "./replica-args.ts";
import { defaultStateDir } from "./up.ts";
import { showAddress } from "./up-serve-workers.ts";

/**
 * The domains a team's log is made of, for a replica's engine: the run domain (every catalog
 * event, as the coordinator's run engine accepts them) and the directory (`directory` stream).
 * A replica decides nothing, so the run domain's policies are never consulted; its projections
 * fold what it ingests.
 */
export function replicaDomain(): Domain<Json, Views> {
  const nobody = { kind: "system", id: "replica", displayName: "replica" } as never;
  const run = runDomain({
    configs: new Map(),
    contents: { get: () => undefined, stats: () => undefined },
    approvals: approvalPolicies(),
    budget: budgetPolicy(),
    effectors: { requiresApproval: () => undefined },
    identity: { owner: nobody, agent: nobody },
  });
  return composeDomains([
    { prefix: "", domain: run },
    { prefix: "directory", domain: directoryDomain() },
  ]);
}

/** What the replica's server is given (P2-21's replica mode). */
export type ReplicaServeInput = {
  node: NodeId;
  stateDir: string;
  /** The replica's own store, which only the replicator writes: what the server reads. */
  store: EventStore;
  /** `<state dir>/owner.sock`: the owner's socket, 0600, in the 0700 state directory. */
  ownerSocket: string;
  coordinator: PeerAddress;
  /** The local copy. `log.core()` is the engine on the current store (a rebuild replaces it). */
  log: LocalReplicaLog<ReplicaCore>;
  blobs: LocalReplicaBlobs;
  /** The replicator's status: `copying` until the baseline, then how stale the copy is. */
  status(): ReplicaStatus;
};

/** Starts the replica's owner-only server. P2-21's `packages/server` provides it. */
export type ReplicaServe = (
  input: ReplicaServeInput,
) => Promise<{ address?: string; close(): Promise<void> }>;

/** What tests replace. Everything else has a production default. */
export type ReplicaRuntime = {
  cwd: string;
  out: (text: string) => void;
  err: (text: string) => void;
  /** Resolves with a signal name when the replica should stop. */
  stop: Promise<string>;
  /** The SQLite driver for this runtime (`@agentrail/store/sqlite-bun` or `sqlite-node`). */
  sqlite: SqliteOpen;
  /** The replica's server. Absent: the replica copies the log and serves nothing. */
  serve?: ReplicaServe;
  transport?: PeerTransport;
  net?: Pick<NetClient, "fetch" | "status">;
  /** The CA an https:// coordinator's certificate is checked against (default: the system's). */
  ca?: string | Buffer;
  host?: () => string;
  /** The replicator's long-poll and backoff (tests make them short). */
  waitMs?: number;
  backoffMs?: { first: number; most: number };
};

export type ReplicaStarted = {
  node: NodeId;
  coordinator: PeerAddress;
  storePath: string;
  replicator: LocalReplicator;
  log: LocalReplicaLog<ReplicaCore>;
  /** What `--rebuild` exported, when it ran. */
  rebuilt?: { exported: number; path: string };
  done: Promise<void>;
  close(): Promise<void>;
};

const REPLICA_FILE = "replica.json";

/**
 * A replica's engine on a SQLite file, as `sqliteReplicaStore` (@agentrail/sync) opens it, keeping
 * the open store for the replica's server to read. `--rebuild` replaces it before anything serves.
 */
function replicaStoreFile(options: {
  open: SqliteOpen;
  path: string;
  node: NodeId;
  domain: Domain<Json, Views>;
}) {
  let current: EventStore | undefined;
  return {
    store: () => current,
    async open() {
      const store = await openSqlite(options.open, options.path);
      current = store;
      const core = engine(store, options.node, options.domain, Date.now, { role: "replica" });
      return { core, close: () => store.close() };
    },
    async destroy() {
      for (const suffix of ["", "-wal", "-shm", "-journal"])
        await rm(`${options.path}${suffix}`, { force: true });
    },
  };
}

/**
 * The replica's owner-only server (P2-21's replica mode): the web app and the API over this
 * replica's copy, read-only, on its owner socket and to `factory login` sessions (loopback
 * TCP proves nothing), 503 `replica_syncing` until the copy holds the coordinator's baseline.
 */
export function replicaServer(options: {
  serve: Serve;
  /** The replica owner's directory user: whom the owner socket and its sessions act as. */
  owner: Principal;
  /** The browser's loopback port, for `factory login` sessions. */
  port: number;
  webDir?: string;
}): ReplicaServe {
  return async (input) => {
    // Read only: nothing here appends, so its engine never writes the replica's store.
    const source = await coreSource(input.store, { node: input.node, pollMs: 500 });
    const reads = replicaReads({
      node: input.node,
      log: input.log,
      status: input.status,
      disclosure: eventDisclosure,
    });
    const views = input.log.core() as unknown as {
      projections(stream: string): Promise<{ directory?: DirectorySnapshot | null }>;
    };
    try {
      const server = await startServer({
        serve: options.serve,
        source,
        version: VERSION,
        me: options.owner,
        port: options.port,
        webDir: options.webDir,
        blobs: input.blobs,
        ownerSocket: input.ownerSocket,
        team: {
          node: input.node,
          directory: async () => (await views.projections("directory")).directory ?? null,
          replica: { owner: options.owner, reads, blobs: input.blobs },
        },
      });
      return {
        address: server.url,
        async close() {
          await server.close();
          await source.close();
        },
      };
    } catch (error) {
      await source.close();
      throw error;
    }
  };
}

function prepareDir(dir: string) {
  const fresh = !existsSync(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ignore = join(dir, ".gitignore");
  if (fresh || !existsSync(ignore))
    writeFileSync(ignore, "# A replica's copy of a team's log. Never commit it.\n*\n");
}

function unixNode(stateDir: string, node: string | undefined, host: () => string): NodeId {
  const file = join(stateDir, REPLICA_FILE);
  let kept: string | undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { node?: unknown };
    if (typeof parsed.node === "string") kept = parsed.node;
  } catch {
    // First start.
  }
  const chosen =
    node ?? kept ?? `${nodeIdFromHost(host()).slice(0, 50)}-r${randomBytes(3).toString("hex")}`;
  if (chosen !== kept)
    writeFileSync(file, `${JSON.stringify({ node: chosen })}\n`, { mode: 0o600 });
  return chosen;
}

/** One line for a status change a person reads. */
export function statusLine(status: ReplicaStatus): string {
  const lag = status.lagCommits === undefined ? "" : `, ${status.lagCommits} commits behind`;
  const why = status.error ? `: ${status.error.code}: ${status.error.message}` : "";
  switch (status.state) {
    case "copying":
      return `copying the coordinator's history; nothing is served until it holds the whole baseline${lag}`;
    case "tailing":
      return `up to date with ${status.coordinator ?? "the coordinator"}${lag}`;
    case "stopped":
      return `stopped${why}${status.error?.code === "fork" || status.error?.code === "ahead" ? ". This copy and the coordinator's log aren't one history (a coordinator restored from a copy?): run factory replica --rebuild" : ""}`;
    case "failed":
      return `can't follow the coordinator${why}`;
    default:
      return `${status.state}${why}`;
  }
}

export async function startReplica(
  args: ReplicaArgs,
  rt: ReplicaRuntime,
): Promise<{ ok: true; started: ReplicaStarted } | { ok: false; message: string }> {
  const host = rt.host ?? hostname;
  const stateDir = args.stateDir
    ? resolve(rt.cwd, args.stateDir)
    : join(defaultStateDir(rt.cwd), "replica");
  try {
    prepareDir(stateDir);
  } catch (error) {
    return {
      ok: false,
      message: `cannot create the state directory ${stateDir}: ${String(error)}`,
    };
  }
  const coordinator: PeerAddress =
    args.coordinator.transport === "unix"
      ? { transport: "unix", socketPath: resolve(rt.cwd, args.coordinator.socketPath) }
      : args.coordinator;
  let node: NodeId;
  let transport: PeerTransport;
  if (coordinator.transport === "unix") {
    node = unixNode(stateDir, args.node, host);
    transport = rt.transport ?? unixTransport({ node });
  } else if (coordinator.transport === "https") {
    // A device joined to this coordinator (`factory node join … --state-dir <this dir>`): its
    // node id and key are the ones the coordinator's directory binds.
    let profile: { node: string; origin: string };
    try {
      profile = await readDeviceProfile(stateDir);
    } catch {
      return {
        ok: false,
        message: `this state directory hasn't joined ${coordinator.origin}: run factory node join ${coordinator.origin} <token> --state-dir ${stateDir} first`,
      };
    }
    if (profile.origin !== coordinator.origin)
      return {
        ok: false,
        message: `this state directory joined ${profile.origin}, not ${coordinator.origin}`,
      };
    node = profile.node;
    transport =
      rt.transport ??
      httpsTransport({ node, key: await deviceKey(stateDir), ...(rt.ca ? { ca: rt.ca } : {}) });
  } else {
    const net =
      rt.net ?? createNetClient({ socketPath: resolve(rt.cwd, args.tailnetSocket as string) });
    const status = await net.status();
    const self = status.ok ? status.value.self : undefined;
    if (!self)
      return {
        ok: false,
        message: `factory-net isn't on the tailnet${status.ok ? "" : ` (${status.error.message})`}: start factory-net node first`,
      };
    node = self.hostName;
    transport =
      rt.transport ??
      tailnetTransport({ net, node, ...(coordinator.port ? { port: coordinator.port } : {}) });
  }

  const storePath = join(stateDir, "replica.sqlite");
  const files = replicaStoreFile({
    open: rt.sqlite,
    path: storePath,
    node,
    domain: replicaDomain(),
  });
  let log: LocalReplicaLog<ReplicaCore>;
  try {
    log = await replicaLog({
      store: files,
      exportDir: join(stateDir, "exports"),
    });
  } catch (error) {
    const text = String((error as Error)?.message ?? error);
    return {
      ok: false,
      message: /locked|busy/i.test(text)
        ? `the replica's store ${storePath} is in use by another process (is another \`factory replica\` running?)`
        : `cannot open the replica's store ${storePath}: ${text}`,
    };
  }
  const blobs = replicaBlobs({
    cache: directoryBlobStore(join(stateDir, "blobs")),
    transport,
    coordinator,
  });
  let last = "";
  const follower = replicator(
    { log, transport, coordinator, roles: ["replica"], blobRefs: runBlobReferences, blobs },
    {
      version: VERSION,
      ...(rt.waitMs === undefined ? {} : { waitMs: rt.waitMs }),
      ...(rt.backoffMs ? { backoffMs: rt.backoffMs } : {}),
      onStatus(status) {
        const line = statusLine(status);
        if (line === last) return;
        last = line;
        (status.state === "failed" || status.state === "stopped" ? rt.err : rt.out)(
          `factory replica: ${line}\n`,
        );
      },
    },
  );

  let rebuilt: { exported: number; path: string } | undefined;
  if (args.rebuild) {
    const r = await follower.rebuild();
    if (!r.ok) {
      await log.close();
      return { ok: false, message: `--rebuild: ${r.error.message}` };
    }
    rebuilt = r.value;
    rt.out(
      `factory replica: exported ${r.value.exported} commits of the old copy to ${r.value.path}; copying the coordinator's log from the start\n`,
    );
  }

  let server: Awaited<ReturnType<ReplicaServe>> | undefined;
  if (rt.serve) {
    try {
      server = await rt.serve({
        node,
        stateDir,
        store: files.store() as EventStore,
        ownerSocket: join(stateDir, OWNER_SOCKET),
        coordinator,
        log,
        blobs,
        status: () => follower.status(),
      });
    } catch (error) {
      await log.close();
      return { ok: false, message: `the replica's server didn't start: ${String(error)}` };
    }
  }

  const stop = new AbortController();
  const done = follower.run(stop.signal);
  let closing: Promise<void> | undefined;
  return {
    ok: true,
    started: {
      node,
      coordinator,
      storePath,
      replicator: follower,
      log,
      ...(rebuilt ? { rebuilt } : {}),
      done,
      close() {
        closing ??= (async () => {
          stop.abort();
          await done;
          await server?.close();
          await log.close();
        })();
        return closing;
      },
    },
  };
}

/** Runs `factory replica` until `rt.stop` resolves. Returns the exit code. */
export async function replica(args: ReplicaArgs, rt: ReplicaRuntime): Promise<number> {
  const result = await startReplica(args, rt);
  if (!result.ok) {
    rt.err(`factory replica: ${result.message}\n`);
    return 1;
  }
  const s = result.started;
  if (args.readyJson)
    rt.out(
      `${JSON.stringify({ event: "ready", node: s.node, store: s.storePath, version: VERSION })}\n`,
    );
  rt.out(
    `factory replica: ${s.node} following ${showAddress(s.coordinator)}; copy in ${s.storePath}${rt.serve ? "" : ". This build has no replica server, so the copy isn't served yet"}. Press Ctrl+C to stop.\n`,
  );
  const signal = await rt.stop;
  rt.out(`factory replica: ${signal}, shutting down\n`);
  await s.close();
  rt.out("factory replica: stopped\n");
  return 0;
}
