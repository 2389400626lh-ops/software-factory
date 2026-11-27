/**
 * Who a team's coordinator is (ADR-0018), and where its sockets are.
 *
 * - **The identity** core binds a store to is `{ coordinator, key }`. Once bound, an engine started
 *   under any other identity, or under none, may not write the store, so a store copied to a
 *   second machine is not a second coordinator.
 *   - `coordinator` is this node's id. It is chosen once (`--node`, else the host name) and kept in
 *     `coordinator.json` in the state directory, so a restart names the same node. The file is a
 *     note of it, written only once the store has admitted the name (`keepCoordinatorNode`): the
 *     store's binding is what decides, so a refused start leaves no name behind (P2-R2d N10).
 *   - `key` names this installation, not the state directory and not the machine's name. It is the
 *     digest of the **installation id**: 256 random bits, made on first use and kept 0600 in the
 *     user's configuration directory (`installationDir`), never in or beside the store. The store
 *     records only the digest, so a state directory copied to another machine carries nothing
 *     that produces the key there: that machine has its own id, and the store is refused. A
 *     layout that would put the id inside the state directory, or the state directory around it,
 *     is refused before an id is made or read (`installationApart`, P2-R2d N6).
 *   - A store bound to any other identity is refused (`admitCoordinator`). Nothing rebinds a store.
 * - **The sockets** live in the 0700 state directory, found the way `factory up` finds it
 *   (`--state-dir`, else the default): `sync.sock` serves the sync and worker routes (ADR-0013),
 *   `owner.sock` is the owner's socket that the server listens on in team mode and replica mode
 *   (ADR-0015, P2-21). Both are 0600.
 * - **What a worker on this machine reads** (`coordinator.json`, 0600): the coordinator's node id
 *   and its model proxy's loopback address, which a sandbox on this host reaches directly
 *   (ADR-0014, "On one host"). No secret is in it.
 */
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  type Stats,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { NodeId } from "@agentrail/contracts";
import { type Stored, storedRole } from "@agentrail/core";
import type { EventStore } from "@agentrail/store";

export const SYNC_SOCKET = "sync.sock";
export const OWNER_SOCKET = "owner.sock";
export const COORDINATOR_FILE = "coordinator.json";

/** macOS caps a Unix socket's path at 104 bytes (Linux at 108). */
export const MAX_SOCKET_PATH = 103;

export const syncSocketPath = (stateDir: string) => join(stateDir, SYNC_SOCKET);
export const ownerSocketPath = (stateDir: string) => join(stateDir, OWNER_SOCKET);

/** The identity core binds a team's store to (`EngineOptions.identity` in `@agentrail/core`). */
export type CoordinatorIdentity = { coordinator: NodeId; key: string };

/** What `coordinator.json` holds. */
export type CoordinatorInfo = {
  node: NodeId;
  /** The model proxy on this host's loopback, for workers on this machine. */
  modelProxy?: string;
};

const NODE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;

export const isNodeId = (value: string) => NODE_ID.test(value);

/** A valid node id from a host name: `mini.local` → `mini.local`, `My Mac` → `My-Mac`. */
export function nodeIdFromHost(host: string): NodeId {
  const cleaned = host
    .replace(/[^A-Za-z0-9_.-]/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "")
    .slice(0, 63)
    .replace(/[.-]+$/, "");
  return cleaned || "coordinator";
}

export const isInstallationKey = (key: string) => /^install:[0-9a-f]{64}$/.test(key);

/** The installation id's file name in `installationDir()`. */
export const INSTALLATION_FILE = "installation-id";

/**
 * Where this user's installation id is kept: `$XDG_CONFIG_HOME/agentrail` when that is set, else
 * `~/Library/Application Support/agentrail` on macOS and `~/.config/agentrail` elsewhere. Never
 * the state directory: what is copied with a store must not be what proves the host.
 */
export function installationDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
  platform: string = process.platform,
): string {
  const xdg = env.XDG_CONFIG_HOME;
  if (xdg?.startsWith("/")) return join(xdg, "agentrail");
  if (platform === "darwin") return join(home, "Library", "Application Support", "agentrail");
  return join(home, ".config", "agentrail");
}

const codeOf = (error: unknown) => (error as { code?: unknown } | null)?.code;
const textOf = (error: unknown) => String((error as Error)?.message ?? error);

/**
 * Where `path` really is: every symbolic link in it followed, as far as the path exists. What
 * isn't there yet is kept as written under its nearest existing directory, and a link that points
 * at nothing yet is followed to where it points. The native call, because it also gives a
 * directory its one spelling where letter case doesn't tell two names apart. Throws when the
 * file system can't say.
 */
function locate(path: string, hops = 40): string {
  let at = resolve(path);
  const rest: string[] = [];
  for (;;) {
    try {
      return join((realpathSync.native ?? realpathSync)(at), ...rest);
    } catch (error) {
      if (codeOf(error) !== "ENOENT" && codeOf(error) !== "ENOTDIR") throw error;
    }
    let target: string | undefined;
    try {
      if (lstatSync(at).isSymbolicLink()) target = readlinkSync(at);
    } catch {
      // Not there at all: its parent decides.
    }
    if (target !== undefined) {
      if (hops <= 0) throw new Error(`too many symbolic links at ${at}`);
      return locate(join(resolve(dirname(at), target), ...rest), hops - 1);
    }
    const parent = dirname(at);
    if (parent === at) return join(at, ...rest);
    rest.unshift(basename(at));
    at = parent;
  }
}

/** Whether `inner` is `outer` or under it. Both are `locate`d. */
const within = (inner: string, outer: string) =>
  inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : `${outer}${sep}`);

/**
 * Whether the installation id's directory and a state directory are apart (ADR-0018, P2-R2d N6):
 * neither the same directory nor one inside the other, wherever symbolic links lead. An id kept
 * in or under the state directory is copied with the store, and a state directory under the id's
 * directory is copied with the id, so either way one copy carries both the store and what proves
 * its installation. Asked before an id is made or read, and before the store is admitted. It only
 * reads; `dir` needn't exist yet.
 */
export function installationApart(
  dir: string,
  stateDir: string,
): { ok: true } | { ok: false; error: string } {
  let id: string;
  let state: string;
  try {
    id = locate(dir);
    state = locate(stateDir);
  } catch (error) {
    return {
      ok: false,
      error: `can't tell whether this installation's id directory ${dir} is apart from the state directory ${stateDir}: ${textOf(error)}. The id is never kept in a state directory, so factory up --serve-workers doesn't start until it can tell. No id was made or read, and the store wasn't started.`,
    };
  }
  const idInState = within(id, state);
  if (!idInState && !within(state, id)) return { ok: true };
  // Where a link led is said only when the paths as written don't show the trouble themselves.
  const [asGiven, stateAsGiven] = [resolve(dir), resolve(stateDir)];
  const plain = within(asGiven, stateAsGiven) || within(stateAsGiven, asGiven);
  const shown = (given: string, real: string) =>
    plain || resolve(given) === real ? given : `${given} (which is ${real})`;
  const idDir = shown(dir, id);
  const stateShown = shown(stateDir, state);
  const where =
    id === state
      ? `${idDir} is the state directory ${stateShown} itself`
      : idInState
        ? `${idDir} is inside the state directory ${stateShown}`
        : `the state directory ${stateShown} is inside ${idDir}`;
  const file = join(dir, INSTALLATION_FILE);
  const move = idInState
    ? `Keep the id somewhere else: it lives in $XDG_CONFIG_HOME/agentrail when XDG_CONFIG_HOME is set, else under your home directory, so point XDG_CONFIG_HOME outside the state directory (or unset it), or move the state directory and pass its new place as --state-dir. If ${file} exists and a store is bound to it, move that file into the id's new directory first (mv, keeping its mode 600), so the store still starts.`
    : `Move the state directory out of it: stop factory up, move ${stateDir} somewhere outside ${dir}, and pass that place as --state-dir. Or pass another --state-dir for a new store.`;
  return {
    ok: false,
    error: `this installation's id would be kept with the store: ${where}. A copy or backup of that directory would then carry both a team's store and the id that proves its installation, so the copy would start as this coordinator. ${move} No id was made or read, and the store wasn't started.`,
  };
}

export type InstallationKey = {
  /** What a store is bound by: `install:` and the digest of the id. The id itself stays in `file`. */
  key: string;
  file: string;
  /** This call made the id. */
  created: boolean;
};

const INSTALLATION_ID = /^[0-9a-f]{64}$/;

/** Writes a new id, whole and on disk, unless one is there already. Throws when it can't. */
function createInstallationId(dir: string, file: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    const fd = openSync(temp, "wx", 0o600);
    try {
      writeSync(fd, `${randomBytes(32).toString("hex")}\n`);
      // On disk before any store is bound by it: a crash must not leave a bound store without it.
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    try {
      // A link fails when the name exists, so two first starts keep one id, never half of one.
      linkSync(temp, file);
    } catch (error) {
      // A file system without hard links: an exclusive copy, which also keeps an existing id.
      if (codeOf(error) !== "EEXIST")
        try {
          copyFileSync(temp, file, constants.COPYFILE_EXCL);
        } catch (copyError) {
          if (codeOf(copyError) !== "EEXIST") throw copyError;
        }
    }
  } finally {
    rmSync(temp, { force: true });
  }
  try {
    const fd = openSync(dir, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // A directory that can't be synced: the file itself was.
  }
}

/**
 * This installation's key, from its id file; the id is made on first use (`create`, the default).
 * An id that can't be read, isn't one, isn't this user's private file, or can't be made is an
 * error to report: nothing is derived in its place, and a damaged id is never replaced.
 */
export function installationKey(
  options: { dir?: string; create?: boolean } = {},
): { ok: true; value: InstallationKey } | { ok: false; error: string } {
  const dir = options.dir ?? installationDir();
  const file = join(dir, INSTALLATION_FILE);
  const fail = (error: string) => ({ ok: false as const, error });
  let created = false;
  let stat: Stats | undefined;
  try {
    stat = lstatSync(file);
  } catch (error) {
    // Not there (ENOTDIR: nor can its directory be): made below, or reported as missing.
    if (codeOf(error) !== "ENOENT" && codeOf(error) !== "ENOTDIR")
      return fail(`can't read this installation's id ${file}: ${textOf(error)}`);
  }
  if (!stat) {
    if (options.create === false) return fail(`this installation has no id: ${file} is missing`);
    try {
      createInstallationId(dir, file);
      stat = lstatSync(file);
      created = true;
    } catch (error) {
      return fail(`can't create this installation's id ${file}: ${textOf(error)}`);
    }
  }
  if (!stat.isFile())
    return fail(`this installation's id ${file} isn't a regular file, so it isn't trusted`);
  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid)
    return fail(`this installation's id ${file} belongs to another user (uid ${stat.uid})`);
  if ((stat.mode & 0o077) !== 0)
    return fail(
      `this installation's id ${file} is readable or writable by other users (mode ${(stat.mode & 0o777).toString(8).padStart(3, "0")}): it must be private (chmod 600)`,
    );
  let id: string;
  try {
    id = readFileSync(file, "utf8").trim();
  } catch (error) {
    return fail(`can't read this installation's id ${file}: ${textOf(error)}`);
  }
  if (!INSTALLATION_ID.test(id))
    return fail(
      `${file} doesn't hold an installation id (64 hex digits). It is never replaced automatically: restore the file, or remove it if no store is bound to it`,
    );
  const digest = createHash("sha256").update(`agentrail installation key v1\n${id}`).digest("hex");
  return { ok: true, value: { key: `install:${digest}`, file, created } };
}

function readInfo(file: string): CoordinatorInfo | undefined {
  if (!existsSync(file)) return undefined;
  const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<CoordinatorInfo>;
  if (typeof parsed.node !== "string" || !isNodeId(parsed.node))
    throw new Error(`${file} doesn't name a node id`);
  return {
    node: parsed.node,
    ...(typeof parsed.modelProxy === "string" ? { modelProxy: parsed.modelProxy } : {}),
  };
}

/** Writes `coordinator.json` whole: to a temporary name, then renamed, 0600. */
function writeInfo(file: string, info: CoordinatorInfo) {
  const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(temp, `${JSON.stringify(info, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, file);
}

/**
 * This coordinator's identity, derived and nothing more: no file is written, so a start the
 * store then refuses leaves nothing behind (P2-R2d N10).
 *
 * - The node id is `node` (`--node`) when given, else the one `coordinator.json` keeps, else the
 *   host name. Whether the name is right is the store's to say (`admitCoordinator`): a bound
 *   store is bound to one name for good, and an unbound one takes the name it is started under.
 *   The caller keeps the name with `keepCoordinatorNode` once the store admits it. `kept` says
 *   whether `coordinator.json` already names it.
 * - The key is this installation's (`installationKey`; `key` replaces it). A key that can't be
 *   had is an error.
 */
export function coordinatorIdentity(
  stateDir: string,
  options: { node?: string; key?: () => string; host?: () => string } = {},
): { ok: true; value: CoordinatorIdentity & { kept: boolean } } | { ok: false; error: string } {
  const file = join(stateDir, COORDINATOR_FILE);
  let kept: CoordinatorInfo | undefined;
  try {
    kept = readInfo(file);
  } catch (error) {
    return { ok: false, error: `can't read ${file}: ${(error as Error).message}` };
  }
  if (options.node !== undefined && !isNodeId(options.node))
    return { ok: false, error: `--node ${options.node} isn't a node id` };
  let key: string;
  if (options.key) {
    try {
      key = options.key();
    } catch (error) {
      return { ok: false, error: textOf(error) };
    }
  } else {
    const installation = installationKey();
    if (!installation.ok) return installation;
    key = installation.value.key;
  }
  const node = options.node ?? kept?.node ?? nodeIdFromHost((options.host ?? hostname)());
  return { ok: true, value: { coordinator: node, key, kept: kept?.node === node } };
}

/**
 * Keeps this coordinator's node id in `coordinator.json`, for the next start and for workers on
 * this machine. Call it only for a name the store has admitted (`admitCoordinator`). A file that
 * names the node already is left as it is; one that names another node was left by a start that
 * never bound the store (or by a version that wrote it before asking the store), and is replaced.
 */
export function keepCoordinatorNode(stateDir: string, node: NodeId) {
  const file = join(stateDir, COORDINATOR_FILE);
  let kept: CoordinatorInfo | undefined;
  try {
    kept = readInfo(file);
  } catch {
    // Not a file this version wrote whole: replaced.
  }
  if (kept?.node !== node) writeInfo(file, { node });
}

/**
 * What a store's authority record says the store is (ADR-0018), read without starting an engine
 * on it, so nothing is migrated, bound or served by asking.
 *
 * - `unbound`: no record yet, or a solo store's, promoted or not. Any `factory up` starts it.
 * - `coordinator`: bound to a team coordinator's identity. Only that coordinator starts it.
 * - `replica`: a replica's copy. `factory up` never starts it.
 */
export type StoreBinding =
  | { kind: "unbound" }
  | { kind: "coordinator"; identity: CoordinatorIdentity }
  | { kind: "replica"; following?: NodeId };

/** Core's record (`storedRole`), as a binding. Throws on a record that isn't one of core's. */
function bindingOf(stored: Stored | undefined): StoreBinding {
  if (stored === undefined) return { kind: "unbound" };
  if (stored.role === "replica") {
    const following = stored.following?.coordinator;
    return { kind: "replica", ...(typeof following === "string" ? { following } : {}) };
  }
  if (stored.role === "coordinator") {
    const { coordinator, writer, key } = stored.authority;
    if (stored.identity === undefined) {
      // A solo `start` names the writer as coordinator, with no key.
      if (key === "" && typeof coordinator === "string" && coordinator === writer)
        return { kind: "unbound" };
    }
    const held = stored.identity ?? { coordinator, key };
    if (typeof held.coordinator === "string" && typeof held.key === "string")
      return { kind: "coordinator", identity: { coordinator: held.coordinator, key: held.key } };
  }
  throw new Error("neither a coordinator's record nor a replica's");
}

/**
 * What `store` is bound to, from core's own record of it. Throws when the record can't be read
 * as one: a store whose standing isn't known is never started.
 */
export function storeBinding(store: EventStore): Promise<StoreBinding> {
  return store.transaction(async (tx) => {
    try {
      return bindingOf(await storedRole(tx));
    } catch {
      throw new Error("the store's authority record isn't one this version can read");
    }
  });
}

const named = (identity: CoordinatorIdentity) =>
  `coordinator ${identity.coordinator}, installation ${identity.key}`;

/**
 * Whether this coordinator may start `store`, checked before any engine opens it. An unbound
 * store is admitted (core binds it in its first transaction), and so is a store bound to this
 * identity. Anything else is refused with both identities named. This only reads: a store is
 * never rebound to whoever happens to start it.
 */
export async function admitCoordinator(
  store: EventStore,
  identity: CoordinatorIdentity,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const binding = await storeBinding(store);
  if (binding.kind === "unbound") return { ok: true };
  if (binding.kind === "replica")
    return { ok: false, error: "this store is a replica's copy, and a replica never writes" };
  const held = binding.identity;
  if (held.coordinator === identity.coordinator && held.key === identity.key) return { ok: true };
  // This installation's store, started under another name: said as that, with the name to use.
  if (held.key === identity.key)
    return {
      ok: false,
      error: `this store's coordinator is ${held.coordinator}, not ${identity.coordinator}: a team's coordinator keeps its node id for good (its store is bound to it). The store's: ${named(held)}. This one: ${named(identity)}. Start it with --node ${held.coordinator}. Nothing was rebound or written.`,
    };
  return {
    ok: false,
    error: `this store is bound to another coordinator identity. The store's: ${named(held)}. This one: ${named(identity)}. A team has one coordinator, and its store stays on the installation that started it: this is a store copied from another machine, another --node, or an installation id that was replaced. If this is the store's own machine, restore its installation id file; otherwise start this coordinator on a new store (--state-dir <dir>). Nothing was rebound or written.`,
  };
}

/** Records the model proxy's address for workers on this machine, keeping the node id. */
export function publishCoordinatorInfo(stateDir: string, info: CoordinatorInfo) {
  writeInfo(join(stateDir, COORDINATOR_FILE), info);
}

/**
 * What a worker on this machine reads beside the coordinator's socket: the state directory that
 * holds `sync.sock` holds `coordinator.json` too.
 */
export function coordinatorInfoBeside(socketPath: string): CoordinatorInfo | undefined {
  try {
    return readInfo(join(dirname(socketPath), COORDINATOR_FILE));
  } catch {
    return undefined;
  }
}
