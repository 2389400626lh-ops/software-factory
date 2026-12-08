/**
 * `factory replica --coordinator <addr> [--rebuild]` (ADR-0013, ADR-0018): a trusted, read-only
 * copy of a team coordinator's log on this machine, for its owner to browse offline.
 *
 * | Piece | From |
 * |---|---|
 * | the copy | `replicaLog` over `sqliteReplicaStore` (@agentrail/sync): each commit ingested in one transaction, its chain and writer checked; a store holding anything else is refused, never adopted |
 * | following | `replicator`: hello, then the commits after the last one held, long-polled; it binds the authority it first sees and stops on a fork or `ahead` until `--rebuild` |
 * | blobs | `replicaBlobs`: the local cache, then the coordinator's sync route, each checked against its hash; a pinned run's blobs are fetched as their commits arrive |
 * | the domain | the run, directory and context domains in one engine (`composeDomains`), so the replica holds the directory's projection beside the runs', and ingests the team's context records (P2-38) |
 * | serving | the replica's server (P2-21, `packages/server`): the owner socket in the state directory and `factory login` sessions, read-only, 503 `replica_syncing` until the baseline, with context reads over the copy (P2-38). Passed in as `ReplicaRuntime.serve`; without it the replica copies and serves nothing |
 *
 * **A cold start offline** (P2-R2a M9). A tailnet replica's node id is its factory-net host name,
 * which factory-net reports only while it is on the tailnet. The replica keeps the name it joined
 * under in `replica.json`, so a copy that is already whole (it follows a coordinator and holds the
 * baseline) starts on the kept name when factory-net is down or still coming up: its owner reads
 * it from disk, stale and saying so, and the transport is retried on the replicator's backoff. No
 * request leaves until factory-net is back under that same name. A first copy, a partial one and
 * `--rebuild` still need the tailnet first.
 *
 * **How old the copy is** (P2-R2d N13). The time of the last page from the coordinator is kept in
 * the copy's own store, beside the log it came with (`syncedKeeper`), so a start that can't reach
 * the coordinator still reports the copy's real age in health, and the banner shows it. A copy
 * that has never had a page has no time. `--rebuild` deletes the store, and the time with it.
 *
 * A replica writes nothing the coordinator sees and never promotes (Phase 3). It is granted only
 * to tagged replica nodes and to machines whose owner may `read_restricted`; the coordinator
 * decides that from the transport (WhoIs and the directory), not from anything said here.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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
  discoverFiltered,
  FILTERED_BOOTSTRAP_STREAM,
  type FilteredPeer,
  filteredBootstrapDomain,
  filteredStore,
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
  replicaQuarantine,
  replicaReads,
  replicateFiltered,
  replicator,
  standbySnapshot,
  tailnetTransport,
  unixTransport,
} from "@agentrail/sync";
import { directoryBlobStore } from "@agentrail/verify";
import { runBlobReferences, runDomain } from "@agentrail/workflow";
import { readInventory } from "./coordinator.ts";
import { installationKey, isNodeId, nodeIdFromHost, OWNER_SOCKET } from "./coordinator-identity.ts";
import { VERSION } from "./main.ts";
import { readDeviceProfile } from "./node.ts";
import type { ReplicaArgs } from "./replica-args.ts";
import { defaultStateDir } from "./up.ts";
import { replicaContext, replicaContextDomain } from "./up-context.ts";
import { wirePolicy } from "./up-policy.ts";
import { showAddress } from "./up-serve-workers.ts";

/**
 * The domains a team's log is made of, for a replica's engine: the run domain (every catalog
 * event, as the coordinator's run engine accepts them), the directory (`directory` stream) and
 * the team's context records (`context:` streams) and its policy (`team_policy`); without one, a
 * replica refuses its events as `invalid-event`.
 * A replica decides nothing, so the run domain's policies are never consulted; its projections
 * fold what it ingests.
 */
export function replicaDomain(): Domain<Json, Views> {
  return composeDomains(replicaRoutes());
}

/** `replicaDomain`'s members, by stream prefix. */
export function replicaRoutes() {
  const nobody = { kind: "system", id: "replica", displayName: "replica" } as never;
  const run = runDomain({
    configs: new Map(),
    contents: { get: () => undefined, stats: () => undefined },
    approvals: approvalPolicies(),
    budget: budgetPolicy(),
    effectors: { requiresApproval: () => undefined },
    identity: { owner: nobody, agent: nobody },
  });
  return [
    { prefix: "", domain: run },
    { prefix: "directory", domain: directoryDomain() },
    replicaContextDomain(),
    { prefix: FILTERED_BOOTSTRAP_STREAM, domain: filteredBootstrapDomain(() => false) },
    ...wirePolicy().domains,
  ];
}

type ReplicaViewCore = ReplicaCore & Pick<ReturnType<typeof engine>, "projections" | "handle">;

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
  log: LocalReplicaLog<ReplicaViewCore>;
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
  log: LocalReplicaLog<ReplicaViewCore>;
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
        configStudio: { writable: false },
        benchmarks: {},
        resources: {},
        // One context reader for the process, over the store the server reads.
        context: { service: replicaContext(input.store, input.blobs) },
        // The team policy, read from the copy (ADR-0019 §2); a write is refused by its engine.
        wave4: {
          policy: wirePolicy().attach({
            projections: (stream) => input.log.core().projections(stream),
            handle: (command) => input.log.core().handle(command),
          }),
        },
        team: {
          node: input.node,
          directory: async () =>
            ((await input.log.core().projections("directory"))
              .directory as DirectorySnapshot | null) ?? null,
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

/** Where a replica's store keeps the time of its last page: core's `clock` bucket, its own key. */
const SYNCED_KEY = "replica-synced";

/**
 * The replicator's `synced` over the replica's store (P2-R2d N13): the time is read from, and
 * kept in, the store the commits are in, so the two can't tell different stories, and a rebuild
 * that deletes the store deletes the time. `store` is asked each time, because a rebuild replaces
 * the store. Nothing is written to a store that holds no time when there is none to keep: an
 * empty store stays empty until the replica adopts it.
 */
async function syncedKeeper(store: () => EventStore | undefined) {
  const read = (current: EventStore) =>
    current.transaction(async (tx) => {
      const raw = await tx.get("clock", SYNCED_KEY);
      const at = Number(raw);
      return raw && Number.isSafeInteger(at) && at > 0 ? at : undefined;
    });
  const first = store();
  const at = first ? await read(first) : undefined;
  return {
    ...(at === undefined ? {} : { at }),
    async keep(next: number | undefined) {
      const current = store();
      if (!current) return;
      await current.transaction(async (tx) => {
        if (next !== undefined) await tx.put("clock", SYNCED_KEY, String(Math.trunc(next)));
        else if (await tx.get("clock", SYNCED_KEY)) await tx.put("clock", SYNCED_KEY, "");
      });
    },
  };
}

function prepareDir(dir: string) {
  const fresh = !existsSync(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ignore = join(dir, ".gitignore");
  if (fresh || !existsSync(ignore))
    writeFileSync(ignore, "# A replica's copy of a team's log. Never commit it.\n*\n");
}

/** The replica's own identity, as `replica.json` keeps it: its node id, and the transport it is on. */
type KeptReplica = { node?: NodeId; transport?: string };

function keptReplica(stateDir: string): KeptReplica {
  try {
    const parsed = JSON.parse(readFileSync(join(stateDir, REPLICA_FILE), "utf8")) as {
      node?: unknown;
      transport?: unknown;
    };
    return {
      ...(typeof parsed.node === "string" && isNodeId(parsed.node) ? { node: parsed.node } : {}),
      ...(typeof parsed.transport === "string" ? { transport: parsed.transport } : {}),
    };
  } catch {
    // First start.
    return {};
  }
}

/** Writes `replica.json` whole: to a temporary name, then renamed, 0600. */
function keepReplica(stateDir: string, kept: KeptReplica) {
  const file = join(stateDir, REPLICA_FILE);
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(temp, `${JSON.stringify(kept)}\n`, { mode: 0o600 });
  renameSync(temp, file);
}

function unixNode(stateDir: string, node: string | undefined, host: () => string): NodeId {
  const kept = keptReplica(stateDir).node;
  const chosen =
    node ?? kept ?? `${nodeIdFromHost(host()).slice(0, 50)}-r${randomBytes(3).toString("hex")}`;
  if (chosen !== kept) keepReplica(stateDir, { node: chosen });
  return chosen;
}

type Net = Pick<NetClient, "fetch" | "status">;

/** This node's name on the tailnet, or why factory-net can't say (it is down, or not Running). */
async function tailnetSelf(
  net: Net,
): Promise<{ node: NodeId } | { node?: undefined; why: string }> {
  try {
    const status = await net.status();
    if (!status.ok) return { why: ` (${status.error.message})` };
    if (status.value.self) return { node: status.value.self.hostName };
    return { why: "" };
  } catch (error) {
    return { why: ` (${String((error as Error)?.message ?? error)})` };
  }
}

/**
 * The tailnet transport of a replica that joined as `node`. Unless factory-net was seen on the
 * tailnet under that name (`confirmed`), and again after any failed call, a request first asks
 * factory-net who it is: while it can't say, the call fails as `unreachable` and the replicator
 * retries on its backoff; under another name, nothing is sent as `node`.
 */
export function joinedTransport(
  inner: PeerTransport,
  net: Net,
  node: NodeId,
  confirmed: boolean,
): PeerTransport {
  let sure = confirmed;
  return {
    async request(peer, request) {
      if (!sure) {
        const self = await tailnetSelf(net);
        if (self.node === undefined)
          return {
            ok: false,
            error: {
              code: "unreachable",
              message: `factory-net isn't on the tailnet${self.why}; serving this copy from disk and retrying`,
            },
          };
        if (self.node !== node)
          return {
            ok: false,
            error: {
              code: "unreachable",
              message: `factory-net is on the tailnet as ${self.node}, and this replica joined as ${node}: nothing is sent under the old name. Restart factory replica to follow as ${self.node}`,
            },
          };
        sure = true;
      }
      const answer = await inner.request(peer, request);
      if (!answer.ok && answer.error.code !== "aborted") sure = false;
      return answer;
    },
  };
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
  /** Set when factory-net couldn't name this node, and the kept name stands in: why it couldn't. */
  let offline: string | undefined;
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
    const self = await tailnetSelf(net);
    const kept = keptReplica(stateDir);
    if (self.node !== undefined) {
      node = self.node;
      // Kept for a start without factory-net: the name this replica joined the tailnet under.
      if (kept.node !== node || kept.transport !== "tailnet")
        try {
          keepReplica(stateDir, { node, transport: "tailnet" });
        } catch (error) {
          return {
            ok: false,
            message: `cannot write ${join(stateDir, REPLICA_FILE)}: ${String(error)}`,
          };
        }
    } else {
      const down = `factory-net isn't on the tailnet${self.why}`;
      if (args.rebuild)
        return {
          ok: false,
          message: `${down}: --rebuild copies the coordinator's log from the start, so start factory-net node first`,
        };
      // Only a replica that joined over the tailnet from this state directory has a name to keep.
      if (kept.node === undefined || kept.transport !== "tailnet")
        return { ok: false, message: `${down}: start factory-net node first` };
      node = kept.node;
      offline = down;
    }
    transport =
      rt.transport ??
      joinedTransport(
        tailnetTransport({ net, node, ...(coordinator.port ? { port: coordinator.port } : {}) }),
        net,
        node,
        offline === undefined,
      );
  }

  const storePath = join(stateDir, "replica.sqlite");
  const domain = replicaDomain();
  const files = replicaStoreFile({
    open: rt.sqlite,
    path: storePath,
    node,
    domain,
  });
  let log: LocalReplicaLog<ReplicaViewCore>;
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
  // The copy's age, from its own store: what an offline start reports until a page arrives.
  let synced: Awaited<ReturnType<typeof syncedKeeper>>;
  try {
    synced = await syncedKeeper(files.store);
  } catch (error) {
    await log.close();
    return {
      ok: false,
      message: `cannot read the replica's store ${storePath}: ${String((error as Error)?.message ?? error)}`,
    };
  }
  if (offline !== undefined) {
    // Without the tailnet only a whole copy starts: one that follows a coordinator and holds the
    // baseline. A first copy has nothing to serve, and a partial one serves nothing either way.
    let whole = false;
    try {
      const state = await log.authority();
      whole =
        state.state === "replica" &&
        state.following !== undefined &&
        (await log.baseline()) === true;
    } catch {
      whole = false;
    }
    if (!whole) {
      await log.close();
      return {
        ok: false,
        message: `${offline}, and this replica doesn't hold a whole copy yet: start factory-net node first`,
      };
    }
    rt.err(
      `factory replica: ${offline}. Serving ${node}'s copy from disk, as of its last sync${synced.at === undefined ? "" : ` (${new Date(synced.at).toISOString()})`}; following resumes when factory-net is back on the tailnet as ${node}.\n`,
    );
  }
  const blobs = replicaBlobs({
    cache: directoryBlobStore(join(stateDir, "blobs")),
    transport,
    coordinator,
  });
  let last = "";
  const activeStore = () => {
    const store = files.store();
    if (!store) throw Error("replica store unavailable");
    return store;
  };
  const book = process.env.FACTORY_OPERATOR_INVENTORY;
  let candidates: Awaited<ReturnType<typeof readInventory>>["candidates"] | undefined;
  try {
    candidates = book ? (await readInventory(book)).candidates : undefined;
    if (args.standby) {
      const id = installationKey({ create: false });
      if (!id.ok || !candidates?.some((c) => c.node === node && c.key === id.value.key))
        throw Error("standby requires an appointed installation in FACTORY_OPERATOR_INVENTORY");
    }
  } catch (error) {
    await log.close();
    return { ok: false, message: String(error) };
  }
  const follower = replicator(
    {
      log: {
        ...log,
        quarantine: (adopted) =>
          replicaQuarantine({
            store: activeStore(),
            domain,
            dir: join(stateDir, "exports"),
            blobRefs: runBlobReferences,
            async pin(hashes) {
              const result = await blobs.pin(hashes);
              if (result.missing.length) throw Error("orphan blobs unavailable");
            },
          })(adopted),
      },
      transport,
      coordinator,
      roles: args.standby ? ["replica", "standby"] : ["replica"],
      blobRefs: runBlobReferences,
      blobs,
      ...(candidates && { candidates }),
      ...(args.standby && {
        standbySnapshot: () =>
          activeStore().transaction((tx) => standbySnapshot(tx, runBlobReferences, new Map())),
      }),
    },
    {
      version: VERSION,
      synced,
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
/** A fixed-view device has its own SQLite schema. It never opens the full replica database or takes authority. */
async function followFiltered(args: ReplicaArgs, rt: ReplicaRuntime, source: string) {
  const coordinator = args.coordinator;
  if (coordinator.transport !== "https") throw Error("a joined HTTPS device is required");
  const stateDir = resolve(rt.cwd, args.stateDir ?? join(defaultStateDir(rt.cwd), "replica"));
  prepareDir(stateDir);
  const profile = await readDeviceProfile(stateDir);
  if (profile.origin !== coordinator.origin)
    throw Error("device is bound to a different coordinator");
  const transport =
    rt.transport ??
    httpsTransport({
      node: profile.node,
      key: await deviceKey(stateDir),
      ...(rt.ca && { ca: rt.ca }),
    });
  const stop = new AbortController();
  void rt.stop.then(() => stop.abort());
  const peer: FilteredPeer = {
    node: source,
    async request(method, path, body, headers) {
      if (method !== "GET" && method !== "POST") throw Error("unsupported filtered request");
      const answer = await transport.request(coordinator, {
        method,
        path,
        signal: stop.signal,
        ...(body && { body }),
        ...(headers && { headers }),
      });
      if (!answer.ok) throw Error(answer.error.message);
      return answer.value;
    },
  };
  const candidates = new Set([source]);
  const head = await discoverFiltered(peer, candidates);
  const path = join(stateDir, "filtered.sqlite");
  const db = rt.sqlite(path);
  try {
    const store = filteredStore(db, source, head.stream);
    let ready = false;
    while (!stop.signal.aborted) {
      const cursor = await replicateFiltered(peer, candidates, store);
      if (!ready && args.readyJson)
        rt.out(
          JSON.stringify({ event: "ready", node: profile.node, store: path, view: cursor.view }) +
            "\n",
        );
      ready = true;
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          stop.signal.removeEventListener("abort", wake);
          resolve();
        };
        const timer = setTimeout(wake, rt.waitMs ?? 2000);
        if (stop.signal.aborted) wake();
        else stop.signal.addEventListener("abort", wake, { once: true });
      });
    }
  } catch (error) {
    if (!stop.signal.aborted) throw error;
  } finally {
    db.close();
  }
}
export async function replica(args: ReplicaArgs, rt: ReplicaRuntime): Promise<number> {
  if (args.filteredSource) {
    try {
      await followFiltered(args, rt, args.filteredSource);
      return 0;
    } catch (e) {
      rt.err("factory replica: " + String(e) + "\n");
      return 1;
    }
  }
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
