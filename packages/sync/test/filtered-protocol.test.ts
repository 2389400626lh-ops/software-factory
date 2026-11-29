import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Sha256 } from "@agentrail/contracts";
import { engine } from "@agentrail/core";
import { journal, openSqlite } from "@agentrail/store";
import { canonical, hashBytes, memoryStore } from "@agentrail/workflow";
import { expect, it } from "vitest";
import { SYNC_PREFIX } from "../src/contract.ts";
import {
  type FContext,
  filteredCommit,
  filteredCursor,
  genesis,
  nextCommit,
} from "../src/filtered-contract.ts";
import {
  FILTERED_BOOTSTRAP_STREAM,
  type FilteredInputs,
  filteredBootstrapDomain,
  filteredProjection,
  publishedFilteredSnapshot,
  publishFilteredTransaction,
} from "../src/filtered-projection.ts";
import { replicateFiltered } from "../src/filtered-replicator.ts";
import { filteredGrant, filteredRoutes } from "../src/filtered-routes.ts";
import { filteredStore } from "../src/filtered-store.ts";

const { open } = process.versions.bun
  ? await import("@agentrail/store/sqlite-bun")
  : await import("@agentrail/store/sqlite-node");
const at = "2026-11-01T00:00:00.000Z";
const hash = hashBytes("public"),
  privateHash = hashBytes("private");
const base: FilteredInputs = {
  runs: [
    {
      kind: "run",
      id: "r_x",
      status: "running",
      createdAt: at,
      updatedAt: at,
      stage: "build",
      repo: "acme/repo",
    },
  ],
  approvals: [],
  inbox: [],
  context: [],
  artifacts: [
    {
      kind: "artifact",
      id: "a_x",
      runId: "r_x",
      artifactType: "test/log",
      sensitivity: "normal",
      sourceHash: hash,
      blob: { sha256: hash, mediaType: "text/plain", sizeBytes: 6 },
    },
    {
      kind: "artifact",
      id: "secret-marker",
      runId: "r_x",
      artifactType: "test/log",
      sensitivity: "restricted",
      sourceHash: privateHash,
      blob: { sha256: privateHash, mediaType: "text/plain", sizeBytes: 7 },
    },
  ],
  publicHash: (h) => h === hash,
};

it("freezes FContext bytes and chain independently of API history", () => {
  const record: FContext = {
    id: "ctx_1",
    actor: "system",
    body: "hello",
    title: "Note",
    scope: { level: "team" },
    kind: "note",
    revision: 1,
    digest: hash,
    paths: [],
    relations: [],
    tags: [],
    updatedAt: at,
  };
  const encoded = canonical(record);
  expect(encoded).toBe(
    '{"actor":"system","body":"hello","digest":"sha256:efa1f375d76194fa51a3556a97e641e61685f914d446979da50a551a4333ffd7","id":"ctx_1","kind":"note","paths":[],"relations":[],"revision":1,"scope":{"level":"team"},"tags":[],"title":"Note","updatedAt":"2026-11-01T00:00:00.000Z"}',
  );
  const commit = nextCommit(genesis("stream"), [
    { op: "put", row: { kind: "context", id: "ctx_1", record } },
  ]);
  expect(filteredCommit(commit)).toBe(true);
  expect(commit.chain).toBe(
    "sha256:2b5961d3dfa73f0213b29fa2774e4af4cf7ea1a29fe5a5dbd63e7e8439b7928d",
  );
  expect(filteredCommit({ ...commit, receipt: "private" })).toBe(false);
  expect(filteredCursor({ ...genesis("stream"), writer: "secret" })).toBe(false);
});
it("pins the stream and authenticated source, replays deterministic public bytes, atomically expires the cache and refuses authoritative opening", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sf-filtered-"));
  const path = join(dir, "filtered.sqlite");
  const projection = filteredProjection("stream");
  const peerProjection = filteredProjection("stream");
  expect(projection.apply(base)).toEqual(peerProjection.apply(base));
  const run = base.runs[0]!;
  expect(
    projection.apply({
      ...base,
      runs: [{ ...run, updatedAt: new Date().toISOString() }],
      artifacts: [base.artifacts[0]!],
    }),
  ).toBeUndefined();
  let granted = true;
  const route = filteredRoutes({
    node: "peer",
    state: () => "coordinator",
    authorized: async () => granted,
    snapshot: async () => projection.snapshot(),
    livePublic: async (h) => projection.snapshot().blob(h).status === 200,
    bytes: async () => new TextEncoder().encode("public"),
  });
  const wire: string[] = [];
  const peer = {
    node: "peer",
    request: async (
      method: string,
      path: string,
      body: Uint8Array = new Uint8Array(),
      headers: Record<string, string> = {},
    ) => {
      const r = await route({ method, path, body, headers, signal: new AbortController().signal });
      wire.push(new TextDecoder().decode(r.body));
      return r;
    },
  };
  let store = filteredStore(open(path), "team-source", "stream");
  try {
    await replicateFiltered(peer, new Set(["peer"]), store);
    expect(store.ready()).toBe(true);
    expect(store.rows()).toHaveLength(2);
    const c = projection.snapshot().commit(1)!;
    store.apply([c], projection.snapshot().head, false);
    const wrong = nextCommit(store.cursor(), [{ op: "delete", kind: "run", id: "r_x" }]);
    expect(() => store.apply([wrong, { ...wrong, seq: 3 }], { ...wrong, seq: 3 }, false)).toThrow();
    expect(store.rows()).toHaveLength(2);
    expect(store.cache(hash, new TextEncoder().encode("public"))).toBe(true);
    expect(store.cache(privateHash, new TextEncoder().encode("private"))).toBe(false);
    const { blob: _, ...artifact } = base.artifacts[0]!;
    projection.apply({ ...base, artifacts: [{ ...artifact, expiredAt: at }] });
    await replicateFiltered(peer, new Set(["peer"]), store);
    expect(store.availability(hash)).toMatchObject({ status: 410 });
    expect(store.cached(hash)).toBeUndefined();
    expect((await peer.request("GET", SYNC_PREFIX + "/blobs/" + hash)).status).toBe(410);
    expect((await peer.request("GET", SYNC_PREFIX + "/blobs/" + privateHash)).status).toBe(404);
    const slice = await peer.request("GET", SYNC_PREFIX + "/filtered-commits/stream/1", undefined, {
      range: "bytes=0-39",
    });
    expect(slice.status).toBe(206);
    expect(slice.body.length).toBe(40);
    granted = false;
    expect((await peer.request("GET", SYNC_PREFIX + "/filtered-log")).status).toBe(403);
    expect(wire.join("")).not.toContain("secret-marker");
    expect(wire.join("")).not.toContain(privateHash);
    store.close();
    expect(readFileSync(path).includes(Buffer.from(privateHash))).toBe(false);
    expect(readFileSync(path).includes(Buffer.from("secret-marker"))).toBe(false);
    await expect(openSqlite(open, path)).rejects.toThrow("Unsupported event store schema version");
    store = filteredStore(open(path), "team-source", "stream");
    expect(store.availability(hash).status).toBe(410);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("bootstraps an oversized transaction from filtered ranges and rechecks membership after a long poll", async () => {
  const context: FilteredInputs["context"] = Array.from({ length: 145 }, (_, n) => ({
    id: "ctx_" + n,
    kind: "note",
    revision: 1,
    digest: hash,
    sensitivity: "normal",
    status: "active",
    supersededBy: [],
    created: { at, by: "user:private-identity" },
    written: { at, by: "user:private-identity" },
    content: { title: "note", body: "x".repeat(32000), scope: { level: "team" } },
  }));
  const projection = filteredProjection("big");
  projection.apply({
    ...base,
    context,
    directory: {
      owner: "test.owner",
      users: [
        {
          id: "test.owner",
          identities: [{ kind: "github", login: "secret-login", id: 123 }],
          roles: ["admin"],
          status: "active",
        },
      ],
      groups: [],
    },
  });
  let allowed = true;
  const route = filteredRoutes({
    node: "peer",
    authorized: async () => allowed,
    snapshot: async () => projection.snapshot(),
    state: () => "coordinator",
    bytes: async () => null,
    livePublic: async () => false,
    changed: async () => {
      allowed = false;
    },
  });
  let ranges = 0;
  const peer = {
    node: "peer",
    request: async (
      method: string,
      path: string,
      body: Uint8Array = new Uint8Array(),
      headers: Record<string, string> = {},
    ) => {
      const r = await route({ method, path, body, headers, signal: new AbortController().signal });
      if (headers.range) {
        ranges++;
        expect(path).toContain("filtered-commits/big/");
      }
      const bytes = Buffer.from(r.body);
      for (const marker of ["private-identity", "secret-marker", "secret-login", privateHash])
        expect(bytes.includes(Buffer.from(marker))).toBe(false);
      return r;
    },
  };
  const store = filteredStore(open(":memory:"), "peer", "big");
  try {
    await replicateFiltered(peer, new Set(["peer"]), store);
    expect(ranges).toBe(2);
    expect(store.rows()).toHaveLength(148);
    const { seq, stream, chain } = store.cursor();
    const r = await peer.request(
      "GET",
      `${SYNC_PREFIX}/filtered-log?after=${seq}&stream=${stream}&chain=${chain}&waitMs=1`,
    );
    expect(r.status).toBe(403);
  } finally {
    store.close();
  }
});

it("requires a live bound device and explicit active directory member", () => {
  const binding = {
    view: "filtered/v1",
    active: true,
    node: "peer",
    key: "device",
    userId: "test.user",
  };
  const peer = { node: "peer", key: "device", transport: "https" as const };
  const directory = {
    user: (id: string) =>
      id === "test.user"
        ? { id, identities: [], roles: ["viewer" as const], status: "active" as const }
        : undefined,
    can: () => true,
  };
  expect(filteredGrant(peer, binding, directory)).toBe(true);
  expect(filteredGrant(peer, { ...binding, active: false }, directory)).toBe(false);
  expect(filteredGrant(peer, { ...binding, userId: "unbound" }, directory)).toBe(false);
  expect(filteredGrant({ ...peer, transport: "tailnet" }, binding, directory)).toBe(false);
  expect(
    filteredGrant(
      { ...peer, transport: "tailnet", owner: { kind: "user", id: "test.user" } },
      binding,
      directory,
    ),
  ).toBe(true);
});

it("journals the bootstrap cut and mixed legacy classifications, then rotates the stream only for verified lossy recovery", async () => {
  let lossy = false;
  const core = engine(
    memoryStore(),
    "node",
    filteredBootstrapDomain(() => lossy),
  );
  const stream = FILTERED_BOOTSTRAP_STREAM,
    actor = { kind: "system", component: "filtered-bootstrap" } as const;
  const cut = { writer: "node", seq: 1, chain: hash };
  const send = (key: string, body: Parameters<typeof core.handle>[0]["body"]) =>
    core.handle({ key, stream, actor, body });
  await send("a", { kind: "begin", stream: "old", cut });
  await send("b", { kind: "inventory", stream: "old", classes: { [hash]: "restricted" } });
  await send("c", { kind: "inventory", stream: "old", classes: { [hash]: "normal" } });
  await send("d", { kind: "seal", stream: "old" });
  expect((await core.projections(stream)).filteredBootstrap).toMatchObject({
    stream: "old",
    classes: { [hash]: "restricted" },
    sealed: true,
  });
  expect((await core.replay()).matches).toBe(true);
  const replacement = { kind: "begin" as const, stream: "new", replaces: "old", cut };
  await expect(send("e", replacement)).rejects.toThrow("continuity");
  lossy = true;
  await send("f", replacement);
  expect((await core.projections(stream)).filteredBootstrap).toMatchObject({
    stream: "new",
    sealed: false,
  });
});

it("checkpoints private-only commits atomically and restores byte-identical filtered commits from SQLite", async () => {
  const store = await openSqlite(open, ":memory:");
  const core = engine(
    store,
    "node",
    filteredBootstrapDomain(() => false),
  );
  try {
    await core.handle({
      key: "a",
      stream: FILTERED_BOOTSTRAP_STREAM,
      actor: { kind: "system", component: "filtered-bootstrap" },
      body: { kind: "begin", stream: "public", cut: { writer: "node", seq: 1, chain: hash } },
    });
    const head = await store.transaction((tx) => journal(tx).head());
    if (!head) throw new Error("missing head");
    const bootstrap = {
      stream: "public",
      cut: { writer: head.writer, seq: head.seq, chain: head.chain as Sha256 },
      sealed: true,
      classes: { [hash]: "normal" as const, [privateHash]: "restricted" as const },
    };
    const expected = filteredProjection("public").apply(base);
    for (let position = 1; position <= head.position; position++)
      await store.transaction((tx) =>
        publishFilteredTransaction(tx, bootstrap, position, async () => base),
      );
    const snapshot = await publishedFilteredSnapshot(store, "public");
    expect(snapshot.head.seq).toBe(1);
    expect(canonical(await snapshot.commit(1))).toEqual(canonical(expected));
    expect(snapshot.blob(privateHash)).toEqual({ status: 404 });
    await expect(
      store.transaction((tx) =>
        publishFilteredTransaction(tx, bootstrap, head.position + 2, async () => base),
      ),
    ).rejects.toThrow();
    expect((await publishedFilteredSnapshot(store, "public")).head).toEqual(snapshot.head);
  } finally {
    await store.close();
  }
});
