/**
 * The coordinator's installation id (ADR-0018, P2-R2a M10): 256 random bits kept outside the state
 * directory, the key a store is bound by, and the one check that admits a coordinator to a store
 * that is bound already. Every "machine" here is a temporary configuration directory.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { engine } from "@agentrail/core";
import { memoryStore } from "@agentrail/workflow";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  admitCoordinator,
  type CoordinatorIdentity,
  coordinatorIdentity,
  INSTALLATION_FILE,
  installationDir,
  installationKey,
  isInstallationKey,
  isLegacyKey,
  legacyMachineKey,
  storeBinding,
} from "../src/coordinator-identity.ts";
import { replicaDomain } from "../src/replica.ts";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sf-p2-f37-id-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A machine's configuration directory, and its installation's key (made on first use). */
const machine = (name: string) => join(dir, name, "config", "agentrail");
function keyOf(config: string, create = true): string {
  const key = installationKey({ dir: config, create });
  if (!key.ok) throw new Error(key.error);
  return key.value.key;
}

type Store = ReturnType<typeof memoryStore>;
const coreOn = (store: Store, identity?: CoordinatorIdentity) =>
  engine(store, "workflow", replicaDomain(), Date.now, identity ? { identity } : {});
/** Binds `store` to `identity`, as a coordinator's first start does. */
async function bind(store: Store, identity: CoordinatorIdentity) {
  expect(await coreOn(store, identity).authority()).toMatchObject({ state: "coordinator" });
}
const record = (store: Store) => store.transaction((tx) => tx.get("authority", "role"));

describe("where the installation id lives", () => {
  it("is the user's configuration directory, never the state directory", () => {
    expect(installationDir({ XDG_CONFIG_HOME: "/x/cfg" }, "/home/u", "linux")).toBe(
      "/x/cfg/agentrail",
    );
    expect(installationDir({}, "/home/u", "linux")).toBe("/home/u/.config/agentrail");
    expect(installationDir({}, "/Users/u", "darwin")).toBe(
      "/Users/u/Library/Application Support/agentrail",
    );
    // An explicit XDG directory wins on macOS too; a relative one is ignored, as the spec says.
    expect(installationDir({ XDG_CONFIG_HOME: "/x/cfg" }, "/Users/u", "darwin")).toBe(
      "/x/cfg/agentrail",
    );
    expect(installationDir({ XDG_CONFIG_HOME: "cfg" }, "/home/u", "linux")).toBe(
      "/home/u/.config/agentrail",
    );
  });
});

describe("the installation id", () => {
  it("is 256 random bits, made once, 0600, and its key is a digest of it", () => {
    const config = machine("a");
    const first = installationKey({ dir: config });
    expect(first).toMatchObject({ ok: true, value: { created: true } });
    const file = join(config, INSTALLATION_FILE);
    const id = readFileSync(file, "utf8").trim();
    expect(id).toMatch(/^[0-9a-f]{64}$/);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(config).mode & 0o777).toBe(0o700);
    // Nothing but the id is left behind (no temporary file).
    expect(readdirSync(config)).toEqual([INSTALLATION_FILE]);
    const key = keyOf(config);
    expect(isInstallationKey(key)).toBe(true);
    expect(isLegacyKey(key)).toBe(false);
    // What a store records is the digest: the id itself is not in the key.
    expect(key).not.toContain(id);
    // A restart on the same machine: the same key, and nothing made.
    expect(installationKey({ dir: config })).toEqual({
      ok: true,
      value: { key, file, created: false },
    });
  });

  it("differs between two installations", () => {
    expect(keyOf(machine("a"))).not.toBe(keyOf(machine("b")));
  });

  it("fails explicitly when the id is missing and may not be made", () => {
    const config = machine("a");
    const missing = installationKey({ dir: config, create: false });
    expect(missing).toMatchObject({ ok: false, error: expect.stringContaining("is missing") });
    expect(existsSync(join(config, INSTALLATION_FILE))).toBe(false);
  });

  it("fails explicitly when the id can't be made", () => {
    // The configuration directory's parent is a file: nothing can be created under it.
    writeFileSync(join(dir, "blocked"), "");
    const made = installationKey({ dir: join(dir, "blocked", "agentrail") });
    expect(made).toMatchObject({ ok: false, error: expect.stringContaining("can't create") });
  });

  it("never replaces an id that is damaged, loose or not a plain file", () => {
    const config = machine("a");
    const file = join(config, INSTALLATION_FILE);
    const key = keyOf(config);
    const id = readFileSync(file, "utf8");

    writeFileSync(file, "not an id\n");
    expect(installationKey({ dir: config })).toMatchObject({
      ok: false,
      error: expect.stringContaining("doesn't hold an installation id"),
    });
    expect(readFileSync(file, "utf8")).toBe("not an id\n");

    writeFileSync(file, id);
    chmodSync(file, 0o644);
    expect(installationKey({ dir: config })).toMatchObject({
      ok: false,
      error: expect.stringContaining("chmod 600"),
    });
    chmodSync(file, 0o600);
    expect(keyOf(config)).toBe(key);

    // A link to an id elsewhere is not this installation's own file.
    const other = machine("b");
    mkdirSync(other, { recursive: true });
    symlinkSync(file, join(other, INSTALLATION_FILE));
    expect(installationKey({ dir: other })).toMatchObject({
      ok: false,
      error: expect.stringContaining("isn't a regular file"),
    });
  });
});

describe("the coordinator's identity and its key", () => {
  it("fails explicitly, and writes nothing, when the key can't be had", () => {
    const state = join(dir, "state");
    mkdirSync(state);
    const refused = coordinatorIdentity(state, {
      host: () => "mini",
      key: () => {
        throw new Error("this installation has no id");
      },
    });
    expect(refused).toEqual({ ok: false, error: "this installation has no id" });
    expect(existsSync(join(state, "coordinator.json"))).toBe(false);
  });

  it("no longer derives the key from the machine's name, id or account", () => {
    // The first version's derivation still computes, for the one-time move only.
    expect(legacyMachineKey()).toMatch(/^machine:[0-9a-f]{32}$/);
    expect(legacyMachineKey()).toBe(legacyMachineKey());
    const state = join(dir, "state");
    mkdirSync(state);
    const config = machine("a");
    const made = coordinatorIdentity(state, { host: () => "mini", key: () => keyOf(config) });
    expect(made).toEqual({
      ok: true,
      value: { coordinator: "mini", key: keyOf(config), created: true },
    });
    // The state directory holds the node id and nothing of the key or the id.
    const kept = readFileSync(join(state, "coordinator.json"), "utf8");
    expect(kept).not.toContain("install:");
    expect(kept).not.toContain(readFileSync(join(config, INSTALLATION_FILE), "utf8").trim());
  });
});

describe("what a store is bound to", () => {
  const mini = (key: string): CoordinatorIdentity => ({ coordinator: "mini", key });

  it("reads a new store, a solo store and a promoted solo store as unbound", async () => {
    const store = memoryStore();
    expect(await storeBinding(store)).toEqual({ kind: "unbound" });
    const solo = coreOn(store);
    expect(await solo.authority()).toMatchObject({ state: "coordinator" });
    expect(await storeBinding(store)).toEqual({ kind: "unbound" });
    expect(await solo.leases.promote()).toMatchObject({ ok: true });
    expect(await storeBinding(store)).toEqual({ kind: "unbound" });
  });

  it("reads a team coordinator's store, bound at its start or after a solo start", async () => {
    const fresh = memoryStore();
    await bind(fresh, mini("install:a"));
    expect(await storeBinding(fresh)).toEqual({
      kind: "coordinator",
      identity: mini("install:a"),
    });
    const solo = memoryStore();
    await coreOn(solo).authority();
    await bind(solo, mini("install:b"));
    expect(await storeBinding(solo)).toEqual({ kind: "coordinator", identity: mini("install:b") });
  });

  it("reads a replica's copy, and refuses a record it can't read", async () => {
    const store = memoryStore();
    const replica = engine(store, "laptop", replicaDomain(), Date.now, { role: "replica" });
    const followed = await replica.follow({
      epoch: 1,
      coordinator: "mini",
      writer: "workflow",
      key: "install:a",
      how: "initial",
    });
    expect(followed).toMatchObject({ ok: true });
    expect(await storeBinding(store)).toEqual({ kind: "replica", following: "mini" });
    const odd = memoryStore();
    await odd.transaction((tx) => tx.put("authority", "role", "{"));
    await expect(storeBinding(odd)).rejects.toThrow(/authority record/);
  });
});

describe("admitting a coordinator to a store", () => {
  const A = () => keyOf(machine("a"));
  const B = () => keyOf(machine("b"));
  const mini = (key: string): CoordinatorIdentity => ({ coordinator: "mini", key });

  it("a restart on the same host: the same installation starts its store again", async () => {
    const store = memoryStore();
    expect(await admitCoordinator(store, mini(A()))).toEqual({ ok: true });
    await bind(store, mini(A()));
    const before = await record(store);
    expect(await admitCoordinator(store, mini(A()))).toEqual({ ok: true });
    expect(await record(store)).toBe(before);
    await bind(store, mini(A()));
  });

  it("two hosts with the same host name and account: a copied store is refused, naming both", async () => {
    const store = memoryStore();
    await bind(store, mini(A()));
    const before = await record(store);
    // Host b is provisioned exactly like a: the same node id, and the same derived key.
    const refused = await admitCoordinator(store, mini(B()), { legacyKey: () => "machine:same" });
    expect(refused).toMatchObject({ ok: false });
    const error = (refused as { error: string }).error;
    expect(error).toContain(`coordinator mini, installation ${A()}`);
    expect(error).toContain(`coordinator mini, installation ${B()}`);
    expect(error).toContain("Nothing was rebound or written");
    expect(await record(store)).toBe(before);
    // Core refuses it too: the copy is no second writer.
    expect(await coreOn(store, mini(B())).authority()).toEqual({ state: "replica" });
  });

  it("a changed id with a store bound already: refused, and never rebound", async () => {
    const config = machine("a");
    const store = memoryStore();
    const first = keyOf(config);
    await bind(store, mini(first));
    const before = await record(store);
    // The id file is replaced (a reinstall, a restored home directory): another installation.
    rmSync(join(config, INSTALLATION_FILE));
    const second = keyOf(config);
    expect(second).not.toBe(first);
    for (let i = 0; i < 2; i++) {
      const refused = await admitCoordinator(store, mini(second));
      expect(refused).toMatchObject({ ok: false });
      expect((refused as { error: string }).error).toContain(`installation ${first}`);
      expect((refused as { error: string }).error).toContain(`installation ${second}`);
      expect(await record(store)).toBe(before);
    }
  });

  it("refuses another node id on the same installation", async () => {
    const store = memoryStore();
    await bind(store, mini(A()));
    expect(await admitCoordinator(store, { coordinator: "other", key: A() })).toMatchObject({
      ok: false,
      error: expect.stringContaining("coordinator other"),
    });
  });

  it("moves a store bound by the first version's key to the installation's id, once", async () => {
    for (const startedSolo of [false, true]) {
      const store = memoryStore();
      if (startedSolo) await coreOn(store).authority();
      await bind(store, mini("machine:old"));
      const legacyKey = () => "machine:old";
      const moved = await admitCoordinator(store, mini(A()), { legacyKey });
      expect(moved).toEqual({ ok: true, migratedFrom: "machine:old" });
      expect(await storeBinding(store)).toEqual({ kind: "coordinator", identity: mini(A()) });
      // Core takes the new identity as the store's, and advertises it.
      expect(await coreOn(store, mini(A())).authority()).toMatchObject({
        state: "coordinator",
        authority: { coordinator: "mini", key: A(), writer: "workflow", epoch: 1 },
      });
      // Once: the derived key opens nothing now, here or on a machine that derives the same.
      expect(await coreOn(store, mini("machine:old")).authority()).toEqual({ state: "replica" });
      expect(await admitCoordinator(store, mini(B()), { legacyKey })).toMatchObject({ ok: false });
      expect(await admitCoordinator(store, mini(A()), { legacyKey })).toEqual({ ok: true });
    }
  });

  it("doesn't move a first-version store on another machine, or under another node id", async () => {
    const store = memoryStore();
    await bind(store, mini("machine:old"));
    const before = await record(store);
    const elsewhere = await admitCoordinator(store, mini(A()), {
      legacyKey: () => "machine:other",
    });
    expect(elsewhere).toMatchObject({ ok: false });
    expect((elsewhere as { error: string }).error).toContain("machine:old");
    expect((elsewhere as { error: string }).error).toContain("machine:other");
    const renamed = await admitCoordinator(
      store,
      { coordinator: "other", key: A() },
      { legacyKey: () => "machine:old" },
    );
    expect(renamed).toMatchObject({ ok: false });
    // A derivation that fails now (the lookup is down) is a refusal to retry, not a rebinding.
    const failing = await admitCoordinator(store, mini(A()), {
      legacyKey: () => {
        throw new Error("ioreg timed out");
      },
    });
    expect(failing).toMatchObject({ ok: false, error: expect.stringContaining("ioreg timed out") });
    expect(await record(store)).toBe(before);
  });
});
