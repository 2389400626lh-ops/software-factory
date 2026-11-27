/**
 * The coordinator's installation id (ADR-0018, P2-R2a M10): 256 random bits kept outside the state
 * directory, the key a store is bound by, and the one check that admits a coordinator to a store
 * that is bound already. Every "machine" here is a temporary configuration directory.
 *
 * And two rules of P2-R2d: the id is never kept with the state it proves (N6), and deriving an
 * identity writes nothing, so only a name the store admitted is kept in `coordinator.json` (N10).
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
  installationApart,
  installationDir,
  installationKey,
  isInstallationKey,
  keepCoordinatorNode,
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

describe("the installation id is kept apart from the state directory (P2-R2d N6)", () => {
  const refusal = (config: string, state: string) => {
    const apart = installationApart(config, state);
    if (apart.ok) throw new Error(`${config} and ${state} were taken as apart`);
    return apart.error;
  };
  let state = "";
  beforeEach(() => {
    state = join(dir, "state");
    mkdirSync(state, { mode: 0o700 });
  });

  it("an ordinary installation, with its own configuration directory, is apart", () => {
    // Made already or not, and beside the state directory or far from it.
    expect(installationApart(machine("a"), state)).toEqual({ ok: true });
    keyOf(machine("a"));
    expect(installationApart(machine("a"), state)).toEqual({ ok: true });
    expect(installationApart(join(dir, "agentrail"), state)).toEqual({ ok: true });
    // A name that only starts like the state directory's is another directory.
    expect(installationApart(join(dir, "state-config", "agentrail"), state)).toEqual({ ok: true });
    expect(installationApart(join(dir, "agentrail"), join(dir, "agentrail-state"))).toEqual({
      ok: true,
    });
    // And the user's real one, from any state directory a test makes.
    expect(installationApart(installationDir(), state)).toEqual({ ok: true });
  });

  it("refuses the same directory", () => {
    const error = refusal(state, state);
    expect(error).toContain("is the state directory");
    expect(error).toContain("No id was made or read");
    // Written another way, it is still the same directory.
    expect(refusal(join(state, "sub", ".."), `${state}/`)).toContain("is the state directory");
  });

  it("refuses an id inside the state directory, made already or not, and says how to move it", () => {
    for (const config of [join(state, "agentrail"), join(state, "deep", "config", "agentrail")]) {
      const error = refusal(config, state);
      expect(error).toContain(`${config} is inside the state directory ${state}`);
      expect(error).toContain("XDG_CONFIG_HOME");
      expect(error).toContain(`move that file into the id's new directory`);
      expect(error).toContain(join(config, INSTALLATION_FILE));
      // Asking made nothing.
      expect(existsSync(config)).toBe(false);
    }
    keyOf(join(state, "agentrail"));
    expect(refusal(join(state, "agentrail"), state)).toContain("is inside the state directory");
  });

  it("refuses a state directory inside the id's directory, and says how to move it", () => {
    const config = machine("a");
    for (const inner of [join(config, "state"), join(config, "teams", "one", "state")]) {
      const error = refusal(config, inner);
      expect(error).toContain(`the state directory ${inner} is inside ${config}`);
      expect(error).toContain("--state-dir");
    }
    mkdirSync(join(config, "state"), { recursive: true });
    expect(refusal(config, join(config, "state"))).toContain("is inside");
  });

  it("follows symbolic links: a path that only looks apart is refused", () => {
    // The configuration root is a link into the state directory.
    mkdirSync(join(state, "hidden"));
    symlinkSync(join(state, "hidden"), join(dir, "config-link"));
    const linked = join(dir, "config-link", "agentrail");
    const error = refusal(linked, state);
    expect(error).toContain("is inside the state directory");
    // Both spellings are shown, so the person sees where the link led.
    expect(error).toContain(linked);
    expect(error).toContain("hidden");

    // The id's own directory is a link to the state directory itself.
    mkdirSync(join(dir, "c"));
    symlinkSync(state, join(dir, "c", "agentrail"));
    expect(refusal(join(dir, "c", "agentrail"), state)).toContain("is the state directory");

    // The state directory is reached through a link, and the id is under the real one.
    symlinkSync(state, join(dir, "state-link"));
    expect(refusal(join(state, "agentrail"), join(dir, "state-link"))).toContain(
      "is inside the state directory",
    );
    // The state directory is a link into the id's directory.
    mkdirSync(join(machine("b"), "store"), { recursive: true });
    symlinkSync(join(machine("b"), "store"), join(dir, "state-in-config"));
    expect(refusal(machine("b"), join(dir, "state-in-config"))).toContain("is inside");

    // A link that points at a place under the state directory that isn't there yet.
    symlinkSync(join(state, "later", "config"), join(dir, "dangling"));
    expect(refusal(join(dir, "dangling", "agentrail"), state)).toContain(
      "is inside the state directory",
    );
    // Links that lead elsewhere change nothing.
    mkdirSync(join(dir, "elsewhere"));
    symlinkSync(join(dir, "elsewhere"), join(dir, "fine-link"));
    expect(installationApart(join(dir, "fine-link", "agentrail"), state)).toEqual({ ok: true });
  });

  it("refuses when it can't tell", () => {
    // Links in a loop: the file system can't say where the directory is.
    symlinkSync(join(dir, "loop-b"), join(dir, "loop-a"));
    symlinkSync(join(dir, "loop-a"), join(dir, "loop-b"));
    const error = refusal(join(dir, "loop-a", "agentrail"), state);
    expect(error).toContain("can't tell");
    expect(error).toContain("No id was made or read");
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
    const state = join(dir, "state");
    mkdirSync(state);
    const config = machine("a");
    const made = coordinatorIdentity(state, { host: () => "mini", key: () => keyOf(config) });
    expect(made).toEqual({
      ok: true,
      value: { coordinator: "mini", key: keyOf(config), kept: false },
    });
    keepCoordinatorNode(state, "mini");
    // The state directory holds the node id and nothing of the key or the id.
    const kept = readFileSync(join(state, "coordinator.json"), "utf8");
    expect(kept).not.toContain("install:");
    expect(kept).not.toContain(readFileSync(join(config, INSTALLATION_FILE), "utf8").trim());
  });
});

describe("the node id kept in coordinator.json (P2-R2d N10)", () => {
  const key = () => "install:test";
  const file = () => join(dir, "coordinator.json");

  it("deriving an identity writes nothing, whatever name it comes to", () => {
    for (const options of [{ node: "typo" }, { host: () => "mini" }, { node: "mini" }]) {
      expect(coordinatorIdentity(dir, { ...options, key })).toMatchObject({
        ok: true,
        value: { kept: false },
      });
      expect(readdirSync(dir)).toEqual([]);
    }
  });

  it("is written only when asked, private, and then names the node on every start", () => {
    keepCoordinatorNode(dir, "mini");
    expect(statSync(file()).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file(), "utf8"))).toEqual({ node: "mini" });
    // A restart, under a new host name: the kept name, and nothing to write.
    expect(coordinatorIdentity(dir, { host: () => "renamed", key })).toEqual({
      ok: true,
      value: { coordinator: "mini", key: "install:test", kept: true },
    });
    // --node names the candidate, and the file stays as it was until the store admits it.
    const before = readFileSync(file(), "utf8");
    expect(coordinatorIdentity(dir, { node: "other", key })).toEqual({
      ok: true,
      value: { coordinator: "other", key: "install:test", kept: false },
    });
    expect(readFileSync(file(), "utf8")).toBe(before);
    expect(readdirSync(dir)).toEqual(["coordinator.json"]);
  });

  it("keeps a file that names the node already, and replaces one that names another", () => {
    // What a running coordinator publishes for its workers stays when the name is the same.
    writeFileSync(file(), JSON.stringify({ node: "mini", modelProxy: "http://127.0.0.1:1" }));
    const before = readFileSync(file(), "utf8");
    keepCoordinatorNode(dir, "mini");
    expect(readFileSync(file(), "utf8")).toBe(before);
    // A name left by a start the store never took, or a file that isn't one: replaced.
    keepCoordinatorNode(dir, "other");
    expect(JSON.parse(readFileSync(file(), "utf8"))).toEqual({ node: "other" });
    writeFileSync(file(), "{");
    keepCoordinatorNode(dir, "mini");
    expect(JSON.parse(readFileSync(file(), "utf8"))).toEqual({ node: "mini" });
  });

  it("a file that can't be read as one stops the derivation, and --node must be a node id", () => {
    expect(coordinatorIdentity(dir, { node: "not a node", key })).toMatchObject({
      ok: false,
      error: expect.stringContaining("isn't a node id"),
    });
    writeFileSync(file(), "{");
    expect(coordinatorIdentity(dir, { key })).toMatchObject({
      ok: false,
      error: expect.stringContaining("can't read"),
    });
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
    const refused = await admitCoordinator(store, mini(B()));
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

  it("refuses another node id on the same installation, naming the one to start it as", async () => {
    const store = memoryStore();
    await bind(store, mini(A()));
    const before = await record(store);
    const refused = await admitCoordinator(store, { coordinator: "other", key: A() });
    expect(refused.ok).toBe(false);
    const error = (refused as { error: string }).error;
    expect(error).toContain("coordinator other");
    expect(error).toContain("this store's coordinator is mini, not other");
    expect(error).toContain("--node mini");
    expect(await record(store)).toBe(before);
    // On another installation the name isn't the trouble, so it isn't the advice.
    const copied = await admitCoordinator(store, { coordinator: "other", key: B() });
    expect((copied as { error: string }).error).not.toContain("--node mini");
  });

  it("refuses a store bound by any other kind of key, and never moves it", async () => {
    // A key that was derived from the machine (P2-20's, never released) is another identity.
    for (const startedSolo of [false, true]) {
      const store = memoryStore();
      if (startedSolo) await coreOn(store).authority();
      await bind(store, mini("machine:derived"));
      const before = await record(store);
      const refused = await admitCoordinator(store, mini(A()));
      expect(refused).toMatchObject({ ok: false });
      expect((refused as { error: string }).error).toContain("installation machine:derived");
      expect((refused as { error: string }).error).toContain(`installation ${A()}`);
      expect(await record(store)).toBe(before);
      expect(await storeBinding(store)).toEqual({
        kind: "coordinator",
        identity: mini("machine:derived"),
      });
    }
  });
});
