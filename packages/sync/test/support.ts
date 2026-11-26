// Shared by the replication tests: a small domain, a coordinator serving the sync routes on a
// real Unix socket, and a replica that follows it. Everything lives in one temporary directory.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EventEnvelope, Sha256 } from "@agentrail/contracts";
import { type Command, type Domain, type EngineOptions, engine, type Json } from "@agentrail/core";
import { type EventStore, openSqlite } from "@agentrail/store";
import type { BlobStore } from "@agentrail/workflow";
import {
  type InboundPeerRequest,
  type LocalReplicaLog,
  type LogCommit,
  type PeerAddress,
  type PeerRequest,
  type PeerResponse,
  type PeerTransport,
  type ReplicaStatus,
  type ReplicaStore,
  type ReplicatorOptions,
  type ReplicatorSettings,
  replicaLog,
  replicator,
  type SourceLogOptions,
  type SyncRoutesOptions,
  sameRef,
  sourceLog,
  syncRoutes,
  syncServer,
  type TransportCaller,
  unixAuthenticator,
  unixListener,
  unixTransport,
} from "../src/index.ts";

// The test edge picks the SQLite driver for this runtime (ADR-0007).
export const sqliteOpen = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;

// ─── The domain: notes, each posted by an effect and followed by a reminder timer ────────────────

export type Note =
  | { op: "add"; text: string; blob?: string }
  | { op: "result"; key: string; result: Json }
  | { op: "nothing" };
type Views = { notes: string[]; results: Json[] };

const user = { kind: "user", id: "test-user" } as const;
const system = { kind: "system", component: "test" } as const;

export const notes: Domain<Note, Views> = {
  projections: {
    notes: {
      perStream: true,
      initial: [],
      reduce: (all, e) =>
        e.type === "note.added" ? [...all, (e.payload as { text: string }).text] : all,
    },
    results: {
      initial: [],
      reduce: (all, e) => (e.type === "note.result" ? [...all, e.payload as Json] : all),
    },
  },
  decide(command) {
    const b = command.body;
    if (b.op === "nothing") return [];
    if (b.op === "result")
      return [{ type: "note.result", typeVersion: 1, payload: { key: b.key, result: b.result } }];
    return [
      {
        type: "note.added",
        typeVersion: 1,
        payload: { text: b.text, ...(b.blob === undefined ? {} : { blob: b.blob }) },
      },
    ];
  },
  intents(e) {
    if (e.type !== "note.added") return {};
    return {
      effects: [{ key: `post-${e.id}`, request: (e.payload as { text: string }).text }],
      timers: [
        {
          key: `remind-${e.id}`,
          due: 1000,
          event: { type: "note.reminded", typeVersion: 1, payload: null },
        },
      ],
    };
  },
  // A `null` result settles the outbox row with no event at all.
  completed: (effect, result) =>
    result === null || result === undefined
      ? undefined
      : {
          key: `result:${effect.key}`,
          stream: effect.stream,
          actor: system,
          body: { op: "result", key: effect.key, result },
        },
  accepts: (e) => e.typeVersion === 1 && e.type.startsWith("note."),
};

export const add = (key: string, text: string, stream = "board", blob?: string): Command<Note> => ({
  key,
  stream,
  actor: user,
  body: { op: "add", text, ...(blob === undefined ? {} : { blob }) },
});
export const nothing = (key: string): Command<Note> => ({
  key,
  stream: "board",
  actor: user,
  body: { op: "nothing" },
});

/** The blobs a note references, as `BlobReferences`. */
export const noteBlobs = (event: EventEnvelope): Sha256[] => {
  const blob = (event.payload as { blob?: Sha256 } | null)?.blob;
  return blob === undefined ? [] : [blob];
};

export type NotesEngine = ReturnType<typeof engine<Note, Views>>;

/** The coordinator's transport identity in these tests. Its store's node id is `writer`. */
export const MINI = { coordinator: "mini", key: "test-key-mini" } as const;
export const AUTHORITY = { epoch: 1, ...MINI, writer: "writer", how: "initial" } as const;

// ─── Small helpers ───────────────────────────────────────────────────────────────────────────────

export async function until(done: () => boolean | Promise<boolean>, what: string, ms = 10_000) {
  const end = Date.now() + ms;
  while (!(await done())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
}

/** Every commit in a log, whole. */
export async function allCommits(core: Pick<NotesEngine, "commits">): Promise<LogCommit[]> {
  const page = await core.commits(undefined, 1_000_000, Number.MAX_SAFE_INTEGER);
  if ("error" in page) throw new Error(page.error);
  return page.commits as LogCommit[];
}

/** The queue rows still pending in a store. */
export async function pendingRows(store: EventStore) {
  const rows = await store.transaction(async (tx) => (await tx.pending?.()) ?? []);
  return rows.map((row) => `${row.kind} ${row.key} ${row.body}`).sort();
}

/** An in-memory `BlobStore` that counts reads and can drop a blob. */
export function memoryBlobs() {
  const held = new Map<Sha256, { content: Uint8Array; mediaType: string }>();
  const hashOf = async (bytes: Uint8Array) => {
    const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
    const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    return `sha256:${hex}` as Sha256;
  };
  const store: BlobStore & { remove(hash: Sha256): Promise<void> } = {
    async put(content, mediaType) {
      const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
      const hash = await hashOf(bytes);
      if (!held.has(hash)) held.set(hash, { content: bytes, mediaType });
      return hash;
    },
    get: async (hash) => held.get(hash) ?? null,
    async remove(hash) {
      held.delete(hash);
    },
  };
  return { store, held, hashOf };
}

/** A transport that lets a test see, change or fail what passes through it. */
export function tapped(
  inner: PeerTransport,
  tap: {
    request?: (request: PeerRequest) => void;
    /** Returns the answer to give instead, or undefined to pass it on. */
    answer?: (request: PeerRequest, response: PeerResponse) => PeerResponse | undefined;
  },
): PeerTransport {
  return {
    async request(peer, request) {
      tap.request?.(request);
      const result = await inner.request(peer, request);
      if (!result.ok) return result;
      return { ok: true, value: tap.answer?.(request, result.value) ?? result.value };
    },
  };
}

export const body = <T>(response: PeerResponse): T =>
  JSON.parse(new TextDecoder().decode(response.body)) as T;
export const withBody = (response: PeerResponse, value: unknown): PeerResponse => ({
  ...response,
  body: new TextEncoder().encode(JSON.stringify(value)),
});

// ─── A coordinator and a replica ─────────────────────────────────────────────────────────────────

export type World = Awaited<ReturnType<typeof world>>;

/**
 * A coordinator process and a replica process, on one machine: the coordinator's store and its
 * sync listener on a Unix socket, the replica's store, and whatever replicators a test starts.
 * `clock` is shared, so a test moves time for both.
 */
export async function world(
  options: {
    /** Opens the coordinator's store instead of a new SQLite file (a Phase 1 store). */
    openCoordinator?: () => Promise<EventStore>;
    coordinatorNode?: string;
    domain?: Domain<never, never>;
    engineOptions?: EngineOptions;
    routes?: Partial<SyncRoutesOptions>;
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "sfs-"));
  const socketPath = join(dir, "sync.sock");
  const time = { now: 100 };
  const clock = () => time.now;
  const domain = (options.domain ?? notes) as Domain<Note, Views>;
  const coordinatorNode = options.coordinatorNode ?? "writer";
  const engineOptions = options.engineOptions ?? { identity: MINI };
  const openCoordinator =
    options.openCoordinator ?? (() => openSqlite(sqliteOpen, join(dir, "coordinator.db")));

  // The coordinator: a store, an engine on it, and the routes over that engine.
  let coordinatorStore = await openCoordinator();
  let coordinator = engine(coordinatorStore, coordinatorNode, domain, clock, engineOptions);
  let page: SourceLogOptions = {};
  const blobs = memoryBlobs();
  const referenced = new Set<Sha256>();
  const seen: Parameters<NonNullable<SyncRoutesOptions["onPeer"]>>[0][] = [];
  /** The requests the listener got, with whether each caller went away before its answer. */
  const served: { path: string; method: string; aborted: () => boolean }[] = [];
  let handler: (caller: TransportCaller, request: InboundPeerRequest) => Promise<PeerResponse>;
  function mount() {
    const node = engineOptions.identity?.coordinator ?? coordinatorNode;
    handler = syncServer({
      authenticator: unixAuthenticator({ roles: ["replica"] }),
      routes: [
        syncRoutes({
          log: sourceLog(coordinator, node, page),
          blobs: { store: blobs.store, referenced: async (hash) => referenced.has(hash) },
          clock,
          onPeer: (event) => seen.push(event),
          ...options.routes,
        }),
      ],
    });
  }
  mount();

  let listening: { stop: AbortController; closed: Promise<void> } | undefined;
  let address: PeerAddress = { transport: "unix", socketPath };
  async function listen() {
    const stop = new AbortController();
    const up = await unixListener({ socketPath }).listen((caller, request) => {
      served.push({
        path: request.path,
        method: request.method,
        aborted: () => request.signal.aborted,
      });
      return handler(caller, request);
    }, stop.signal);
    address = up.address;
    listening = { stop, closed: up.closed };
  }
  await listen();

  // The replica: its store is a file, so it can be closed, reopened, lost and rebuilt.
  const replicaPath = join(dir, "replica.db");
  let replicaStore: EventStore | undefined;
  const replicaStores: ReplicaStore<NotesEngine> = {
    async open() {
      const store = await openSqlite(sqliteOpen, replicaPath);
      replicaStore = store;
      const core = engine(store, "laptop", domain, clock, { role: "replica" });
      return { core, close: () => store.close() };
    },
    async destroy() {
      for (const suffix of ["", "-wal", "-shm", "-journal"])
        await rm(`${replicaPath}${suffix}`, { force: true });
    },
  };
  const exportDir = join(dir, "exports");
  let log: LocalReplicaLog<NotesEngine> = await replicaLog({
    store: replicaStores,
    exportDir,
    clock,
  });
  const transport = unixTransport({ node: "laptop", timeoutMs: 5000 });
  const running = new Set<{ stop: AbortController; done: Promise<void> }>();

  /** Starts a replicator. The log, transport and address default to the real ones. */
  function replicate(
    settings: ReplicatorSettings = {},
    overrides: Partial<ReplicatorOptions> = {},
  ) {
    const statuses: ReplicaStatus[] = [];
    const instance = replicator(
      { log, transport, coordinator: address, roles: ["replica"], ...overrides },
      {
        clock,
        waitMs: 200,
        timeoutMs: 5000,
        backoffMs: { first: 5, most: 20 },
        ...settings,
        onStatus: (status) => {
          statuses.push(status);
          settings.onStatus?.(status);
        },
      },
    );
    const stop = new AbortController();
    const entry = { stop, done: instance.run(stop.signal) };
    running.add(entry);
    return {
      ...instance,
      statuses,
      async stop() {
        stop.abort();
        await entry.done;
        running.delete(entry);
      },
    };
  }

  const caughtUp = async () => sameRef(await log.last(), await coordinator.head());

  return {
    dir,
    socketPath,
    time,
    clock,
    blobs,
    referenced,
    seen,
    served,
    transport,
    exportDir,
    replicaPath,
    get address() {
      return address;
    },
    get coordinator() {
      return coordinator;
    },
    get coordinatorStore() {
      return coordinatorStore;
    },
    get log() {
      return log;
    },
    get replica() {
      return log.core();
    },
    get replicaStore() {
      if (!replicaStore) throw new Error("the replica's store isn't open");
      return replicaStore;
    },
    /** Changes how the coordinator cuts pages from now on. */
    paging(next: SourceLogOptions) {
      page = next;
      mount();
    },
    replicate,
    caughtUp,
    /** Runs a replicator until the replica holds the coordinator's head, then stops it. */
    async sync(settings: ReplicatorSettings = {}) {
      const run = replicate(settings);
      try {
        await until(caughtUp, "the replica to catch up");
      } finally {
        await run.stop();
      }
      return run;
    },
    /** The coordinator's process stops: its listener and its store close. */
    async stopCoordinator() {
      listening?.stop.abort();
      await listening?.closed;
      listening = undefined;
      await coordinatorStore.close();
    },
    /** The coordinator's process starts again on its store: a new engine, the same socket. */
    async startCoordinator(open: () => Promise<EventStore> = openCoordinator) {
      coordinatorStore = await open();
      coordinator = engine(coordinatorStore, coordinatorNode, domain, clock, engineOptions);
      mount();
      await listen();
    },
    /** The replica's process restarts: its store closes and opens again. */
    async restartReplica() {
      await log.close();
      log = await replicaLog({ store: replicaStores, exportDir, clock });
    },
    /** The replica loses its disk. */
    async loseReplicaDisk() {
      await log.close();
      await replicaStores.destroy();
      log = await replicaLog({ store: replicaStores, exportDir, clock });
    },
    async close() {
      for (const entry of running) {
        entry.stop.abort();
        await entry.done;
      }
      await log.close();
      listening?.stop.abort();
      await listening?.closed;
      if (listening) await coordinatorStore.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** Runs `work` in a fresh world and closes it afterwards. */
export async function inWorld<T>(
  work: (w: World) => Promise<T>,
  options: Parameters<typeof world>[0] = {},
): Promise<T> {
  const w = await world(options);
  try {
    return await work(w);
  } finally {
    await w.close();
  }
}

/** Everything a replica must hold to equal its coordinator: what ADR-0013 condition 4 compares. */
export async function expectEqualLogs(
  w: World,
  expect: (actual: unknown, message?: string) => { toEqual(expected: unknown): void },
  keys: readonly string[],
  streams: readonly string[] = ["board", "side"],
) {
  const a = w.coordinator;
  const b = w.replica;
  expect(await b.head(), "head").toEqual(await a.head());
  expect(await b.history(), "history").toEqual(await a.history());
  for (const stream of streams)
    expect(await b.projections(stream), `projections of ${stream}`).toEqual(
      await a.projections(stream),
    );
  expect((await b.replay()).matches, "replay").toEqual(true);
  for (const key of keys)
    expect(await b.receipt(key), `receipt ${key}`).toEqual(await a.receipt(key));
  const commits = await allCommits(a);
  expect(await allCommits(b), "commits").toEqual(commits);
  const effects = commits.flatMap((c) =>
    (c.queue ?? []).flatMap((q) =>
      q.op === "enqueue" && q.row.kind === "effect" ? [q.row.key] : [],
    ),
  );
  for (const key of effects)
    expect(await b.attempts(key), `attempts of ${key}`).toEqual(await a.attempts(key));
  expect(await pendingRows(w.replicaStore), "pending rows").toEqual(
    await pendingRows(w.coordinatorStore),
  );
}
