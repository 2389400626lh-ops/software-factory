/**
 * `factory up` on a store that is bound already (ADR-0018; P2-R2a H2 and M10): what the store is
 * decides whether this start may read or serve it, before replay, verification or any listener.
 *
 * The fixtures are SQLite stores as a team's coordinator, a replica and solo mode leave them. The
 * "machines" are temporary configuration directories, each with its own installation id.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { API_ROUTES } from "@agentrail/contracts";
import { engine } from "@agentrail/core";
import { coreSource, demoData, type Serve } from "@agentrail/server";
import { serveNode } from "@agentrail/server/serve-node";
import { type EventStore, openSqlite } from "@agentrail/store";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type CoordinatorIdentity,
  INSTALLATION_FILE,
  installationKey,
  storeBinding,
} from "../src/coordinator-identity.ts";
import { replicaDomain } from "../src/replica.ts";
import { boundStoreRefusal, startUp, type UpRuntime } from "../src/up.ts";
import type { UpArgs } from "../src/up-args.ts";

const sqliteOpen = (
  process.versions.bun
    ? await import("@agentrail/store/sqlite-bun")
    : await import("@agentrail/store/sqlite-node")
).open;

const OWNER = { kind: "user", id: "tester", displayName: "Tester" } as const;

let dir = "";
let state = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sf-p2-f37-up-"));
  state = join(dir, "state");
  mkdirSync(state, { mode: 0o700 });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const storePath = () => join(state, "factory.sqlite");
const openStore = () => openSqlite(sqliteOpen, storePath());
async function onStore<T>(work: (store: EventStore) => Promise<T>): Promise<T> {
  const store = await openStore();
  try {
    return await work(store);
  } finally {
    await store.close();
  }
}
const record = () => onStore((store) => store.transaction((tx) => tx.get("authority", "role")));
const binding = () => onStore(storeBinding);

/** A machine's configuration directory. */
const machine = (name: string) => join(dir, name, "agentrail");
function keyOf(name: string): string {
  const key = installationKey({ dir: machine(name) });
  if (!key.ok) throw new Error(key.error);
  return key.value.key;
}

/** A team coordinator's store, with a run in its history. */
async function coordinatorStore(identity: CoordinatorIdentity) {
  await onStore(async (store) => {
    const source = await coreSource(store, { node: "workflow", owner: OWNER, identity });
    const seed = demoData(Date.parse("2026-11-27T10:00:00Z"), OWNER).seed;
    await source.append(seed.map((fact, i) => ({ ...fact, key: `fixture:${i}` })));
    await source.close();
  });
}

/** A replica's copy: a store that follows a coordinator. */
async function replicaStore() {
  await onStore(async (store) => {
    const replica = engine(store, "laptop", replicaDomain(), Date.now, { role: "replica" });
    const followed = await replica.follow({
      epoch: 1,
      coordinator: "mini",
      writer: "workflow",
      key: "install:coordinator",
      how: "initial",
    });
    expect(followed).toMatchObject({ ok: true });
  });
}

/** A solo store with history; `promote` makes it one solo mode promoted. */
async function soloStore(promote = false) {
  await onStore(async (store) => {
    const source = await coreSource(store, { node: "local", owner: OWNER });
    const seed = demoData(Date.parse("2026-11-27T10:00:00Z"), OWNER).seed;
    await source.append(seed.map((fact, i) => ({ ...fact, key: `fixture:${i}` })));
    await source.close();
    if (promote) {
      const solo = engine(store, "local", replicaDomain(), Date.now);
      expect(await solo.leases.promote()).toMatchObject({ ok: true });
    }
  });
}

type Start = { serves: number; errors: string[]; rt: UpRuntime };
function runtime(extra: Partial<UpRuntime> = {}): Start {
  const start: Start = { serves: 0, errors: [], rt: undefined as never };
  const serve: Serve = (...input) => {
    start.serves++;
    return serveNode(...input);
  };
  start.rt = {
    serve,
    openStore: (path) => openSqlite(sqliteOpen, path),
    cwd: dir,
    out: () => {},
    err: (text) => start.errors.push(text),
    stop: new Promise(() => {}),
    owner: OWNER,
    ...extra,
  };
  return start;
}

const args = (extra: Partial<UpArgs> = {}): UpArgs => ({
  port: 0,
  stateDir: state,
  webDir: undefined,
  demo: false,
  ...extra,
});
const TEAM = { agents: true, serveWorkers: true } as const;
/** The same host name on every machine, as identically provisioned hosts have. */
const named = (name: string): Partial<UpRuntime> => ({
  installation: { dir: machine(name), legacyKey: () => "machine:same-on-every-host" },
  agents: { serveWorkers: { host: () => "mini" } },
});

/** Starts, expecting a refusal: its message, with nothing served and the store left as it was. */
async function refused(start: Start, flags: Partial<UpArgs>): Promise<string> {
  const before = await record();
  const result = await startUp(args(flags), start.rt);
  if (result.ok) {
    await result.started.close();
    throw new Error("factory up started");
  }
  expect(start.serves).toBe(0);
  expect(await record()).toBe(before);
  return result.message;
}

describe("factory up on a store that is bound already (P2-R2a H2)", () => {
  it("refuses a team coordinator's store without --serve-workers, before any server starts", async () => {
    await coordinatorStore({ coordinator: "mini", key: keyOf("a") });
    for (const flags of [{}, { verify: true }, { agents: true }] satisfies Partial<UpArgs>[]) {
      const message = await refused(runtime(), flags);
      expect(message).toContain("bound to the team coordinator mini");
      expect(message).toContain("factory up --agents --serve-workers");
      expect(message).toContain("Nothing was read or served");
    }
  }, 60_000);

  it("refuses a replica's copy, whatever the flags", async () => {
    await replicaStore();
    for (const flags of [{}, { verify: true }, TEAM] satisfies Partial<UpArgs>[]) {
      const message = await refused(runtime(named("a")), flags);
      expect(message).toContain("a replica's copy of mini's log");
      expect(message).toContain("factory replica");
    }
    // Nothing was made for it either: no node id, no installation id.
    expect(existsSync(join(state, "coordinator.json"))).toBe(false);
    expect(existsSync(join(machine("a"), INSTALLATION_FILE))).toBe(false);
  }, 60_000);

  it("refuses a store whose authority record it can't read", async () => {
    await onStore((store) => store.transaction((tx) => tx.put("authority", "role", "[]")));
    expect(await refused(runtime(), {})).toContain("authority record");
  }, 60_000);

  it("starts a solo store as before: never bound, with history, promoted or not", async () => {
    for (const promote of [false, true]) {
      rmSync(state, { recursive: true, force: true });
      mkdirSync(state, { mode: 0o700 });
      await soloStore(promote);
      const start = runtime();
      const result = await startUp(args(), start.rt);
      if (!result.ok) throw new Error(result.message);
      try {
        expect(start.serves).toBe(1);
        // Its history is served, as before (the server may still be reading it at first).
        let served = 0;
        for (const deadline = Date.now() + 30_000; served === 0 && Date.now() < deadline; ) {
          const runs = await fetch(`${result.started.url}${API_ROUTES.runs}`);
          expect(runs.status).toBe(200);
          served = ((await runs.json()) as unknown[]).length;
          if (served === 0) await new Promise((r) => setTimeout(r, 25));
        }
        expect(served).toBeGreaterThan(0);
      } finally {
        await result.started.close();
      }
      expect(await binding()).toEqual({ kind: "unbound" });
    }
  }, 60_000);

  it("says which start it refused", () => {
    const bound = {
      kind: "coordinator",
      identity: { coordinator: "mini", key: "install:a" },
    } as const;
    expect(boundStoreRefusal({ kind: "unbound" }, {})).toBeUndefined();
    expect(boundStoreRefusal(bound, TEAM)).toBeUndefined();
    expect(boundStoreRefusal(bound, {})).toContain("(plain)");
    expect(boundStoreRefusal(bound, { verify: true })).toContain("(--verify)");
    expect(boundStoreRefusal(bound, { agents: true })).toContain("without --serve-workers");
    expect(boundStoreRefusal({ kind: "replica" }, TEAM)).toContain("a team coordinator's log");
  });
});

/**
 * With `--agents --serve-workers` the store's check passes when the start goes on to the next
 * one, which this directory fails on purpose (it has no `.factory/`), so no agent runtime starts.
 */
const ADMITTED = /--agents needs a \.factory\/ directory/;

describe("factory up --serve-workers and the installation id (P2-R2a M10)", () => {
  it("a restart on the same host starts its store again, with the id made once", async () => {
    const first = await refused(runtime(named("a")), TEAM);
    expect(first).toMatch(ADMITTED);
    const key = keyOf("a");
    // Bound by a first start, as core does it.
    await coordinatorStore({ coordinator: "mini", key });
    const bound = await binding();
    expect(bound).toEqual({ kind: "coordinator", identity: { coordinator: "mini", key } });
    expect(await refused(runtime(named("a")), TEAM)).toMatch(ADMITTED);
    expect(keyOf("a")).toBe(key);
    expect(await binding()).toEqual(bound);
  }, 60_000);

  it("two hosts with the same host name and account: the copy is refused, naming both ids", async () => {
    await coordinatorStore({ coordinator: "mini", key: keyOf("a") });
    // The state directory, copied to host b: the same node id, and b's own installation id.
    const b = keyOf("b");
    const message = await refused(runtime(named("b")), TEAM);
    expect(message).toContain(`coordinator mini, installation ${keyOf("a")}`);
    expect(message).toContain(`coordinator mini, installation ${b}`);
    expect(message).toContain("Nothing was rebound or written");
    // Copied to a host that has never had an id: refused too, and none is made to compare.
    const fresh = await refused(runtime(named("c")), TEAM);
    expect(fresh).toContain(`coordinator mini, installation ${keyOf("a")}`);
    expect(fresh).toContain("is missing");
    expect(existsSync(join(machine("c"), INSTALLATION_FILE))).toBe(false);
    // And host a still starts it.
    expect(await refused(runtime(named("a")), TEAM)).toMatch(ADMITTED);
  }, 60_000);

  it("a missing id file with a store bound to one: said plainly, and no new id is made", async () => {
    const key = keyOf("a");
    await coordinatorStore({ coordinator: "mini", key });
    rmSync(join(machine("a"), INSTALLATION_FILE));
    const message = await refused(runtime(named("a")), TEAM);
    expect(message).toContain(`coordinator mini, installation ${key}`);
    expect(message).toContain("is missing");
    expect(message).toContain("No new id was made");
    expect(existsSync(join(machine("a"), INSTALLATION_FILE))).toBe(false);
  }, 60_000);

  it("an id that can't be made: factory up fails explicitly, binding and writing nothing", async () => {
    const start = runtime({
      // Under /dev/null nothing can be created.
      installation: { dir: "/dev/null/agentrail" },
      agents: { serveWorkers: { host: () => "mini" } },
    });
    const message = await refused(start, TEAM);
    expect(message).toContain("can't create this installation's id");
    expect(message).toContain("--serve-workers doesn't start without one");
    expect(existsSync(join(state, "coordinator.json"))).toBe(false);
    expect(await binding()).toEqual({ kind: "unbound" });
  }, 60_000);

  it("a changed id with a store bound already: refused, and never rebound", async () => {
    const first = keyOf("a");
    await coordinatorStore({ coordinator: "mini", key: first });
    rmSync(join(machine("a"), INSTALLATION_FILE));
    const second = keyOf("a");
    expect(second).not.toBe(first);
    for (let i = 0; i < 2; i++) {
      const message = await refused(runtime(named("a")), TEAM);
      expect(message).toContain(`installation ${first}`);
      expect(message).toContain(`installation ${second}`);
    }
  }, 60_000);

  it("a store bound by the first version's key moves to the installation's id on its own host, once", async () => {
    await coordinatorStore({ coordinator: "mini", key: "machine:same-on-every-host" });
    // Another machine's derivation doesn't move it.
    const elsewhere = runtime({
      ...named("b"),
      installation: { dir: machine("b"), legacyKey: () => "machine:another-host" },
    });
    expect(await refused(elsewhere, TEAM)).toContain("machine:another-host");
    // Its own host's does: the start goes on, and says what replicas must do.
    const before = await record();
    const start = runtime(named("a"));
    const result = await startUp(args(TEAM), start.rt);
    expect(result).toMatchObject({ ok: false });
    expect((result as { message: string }).message).toMatch(ADMITTED);
    expect(start.serves).toBe(0);
    expect(await record()).not.toBe(before);
    expect(await binding()).toEqual({
      kind: "coordinator",
      identity: { coordinator: "mini", key: keyOf("a") },
    });
    expect(start.errors.join("")).toContain("factory replica --rebuild");
    expect(start.errors.join("")).toContain("machine:same-on-every-host");
    // Once: a host that derives the same key, with its own installation id, is refused now.
    keyOf("b");
    const copy = await refused(runtime(named("b")), TEAM);
    expect(copy).toContain(`installation ${keyOf("a")}`);
    expect(copy).toContain(`installation ${keyOf("b")}`);
    // And the store's own host starts it again without moving anything.
    const again = runtime(named("a"));
    expect(await refused(again, TEAM)).toMatch(ADMITTED);
    expect(again.errors.join("")).not.toContain("--rebuild");
  }, 60_000);
});
