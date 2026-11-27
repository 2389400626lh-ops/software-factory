/**
 * Who a team's coordinator is (ADR-0018), and where its sockets are.
 *
 * - **The identity** core binds a store to is `{ coordinator, key }`. Once bound, an engine started
 *   under any other identity, or under none, may not write the store, so a store copied to a
 *   second machine is not a second coordinator.
 *   - `coordinator` is this node's id. It is chosen once (`--node`, else the host name) and kept in
 *     `coordinator.json` in the state directory, so a restart names the same node.
 *   - `key` names this installation, not the state directory and not the machine's name. It is the
 *     digest of the **installation id**: 256 random bits, made on first use and kept 0600 in the
 *     user's configuration directory (`installationDir`), never in or beside the store. The store
 *     records only the digest, so a state directory copied to another machine carries nothing
 *     that produces the key there: that machine has its own id, and the store is refused.
 *   - A store bound by the first version's key (`legacyMachineKey`, derived from the machine's id
 *     and the user) is moved to the installation's key the first time its own machine starts it
 *     (`admitCoordinator`). Nothing else ever rebinds a store.
 * - **The sockets** live in the 0700 state directory, found the way `factory up` finds it
 *   (`--state-dir`, else the default): `sync.sock` serves the sync and worker routes (ADR-0013),
 *   `owner.sock` is the owner's socket that the server listens on in team mode and replica mode
 *   (ADR-0015, P2-21). Both are 0600.
 * - **What a worker on this machine reads** (`coordinator.json`, 0600): the coordinator's node id
 *   and its model proxy's loopback address, which a sandbox on this host reaches directly
 *   (ADR-0014, "On one host"). No secret is in it.
 */
import { execFileSync } from "node:child_process";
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
  renameSync,
  rmSync,
  type Stats,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir, hostname, userInfo } from "node:os";
import { dirname, join } from "node:path";
import type { NodeId } from "@agentrail/contracts";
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

/** This machine's own id, where the OS keeps one, else its host name. */
function machineId(): string {
  for (const file of ["/etc/machine-id", "/var/lib/dbus/machine-id"]) {
    try {
      const id = readFileSync(file, "utf8").trim();
      if (id) return id;
    } catch {
      // Not Linux, or not there.
    }
  }
  if (process.platform === "darwin") {
    try {
      const out = execFileSync("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], {
        encoding: "utf8",
        timeout: 5000,
      });
      const uuid = /"IOPlatformUUID"\s*=\s*"([^"]+)"/.exec(out)?.[1];
      if (uuid) return uuid;
    } catch {
      // ioreg unavailable: fall back to the host name.
    }
  }
  return hostname();
}

/**
 * The first version's key: the machine's id and the user, hashed. Two machines provisioned alike
 * can share it, and an OS reinstall or a failed lookup changes it (P2-R2a M10), so no store is
 * bound by it any more. It is computed only to recognise a store this machine bound with it, once
 * (`admitCoordinator`).
 */
export function legacyMachineKey(): string {
  let user = String(process.getuid?.() ?? "");
  try {
    user = `${user}:${userInfo().username}`;
  } catch {
    // No passwd entry: the uid alone.
  }
  const digest = createHash("sha256").update(`${machineId()}\n${user}`).digest("hex");
  return `machine:${digest.slice(0, 32)}`;
}

export const isLegacyKey = (key: string) => key.startsWith("machine:");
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

export type InstallationKey = {
  /** What a store is bound by: `install:` and the digest of the id. The id itself stays in `file`. */
  key: string;
  file: string;
  /** This call made the id. */
  created: boolean;
};

const INSTALLATION_ID = /^[0-9a-f]{64}$/;
const codeOf = (error: unknown) => (error as { code?: unknown } | null)?.code;
const textOf = (error: unknown) => String((error as Error)?.message ?? error);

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
 * This coordinator's identity: its node id from `coordinator.json` (written on the first start,
 * from `node` or the host name), and this installation's key (`installationKey`; `key` replaces
 * it). `node` naming another id than the one already kept is refused: core would refuse the store
 * anyway, after binding nothing. A key that can't be had is an error, and nothing is written.
 */
export function coordinatorIdentity(
  stateDir: string,
  options: { node?: string; key?: () => string; host?: () => string } = {},
): { ok: true; value: CoordinatorIdentity & { created: boolean } } | { ok: false; error: string } {
  const file = join(stateDir, COORDINATOR_FILE);
  let kept: CoordinatorInfo | undefined;
  try {
    kept = readInfo(file);
  } catch (error) {
    return { ok: false, error: `can't read ${file}: ${(error as Error).message}` };
  }
  if (options.node !== undefined && !isNodeId(options.node))
    return { ok: false, error: `--node ${options.node} isn't a node id` };
  if (kept && options.node !== undefined && options.node !== kept.node)
    return {
      ok: false,
      error: `this state directory's coordinator is ${kept.node}, not ${options.node}: a team's coordinator keeps its node id for good (its store is bound to it)`,
    };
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
  const node = kept?.node ?? options.node ?? nodeIdFromHost((options.host ?? hostname)());
  if (!kept) writeInfo(file, { node });
  return { ok: true, value: { coordinator: node, key, created: !kept } };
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

/** Core's record (`Stored` in packages/core/src/authority.ts), as far as this module reads it. */
type AuthorityRecord = {
  role?: unknown;
  authority?: { coordinator?: unknown; writer?: unknown; key?: unknown };
  identity?: { coordinator?: unknown; key?: unknown };
  following?: { coordinator?: unknown };
};

const AUTHORITY_UNREADABLE = "the store's authority record isn't one this version can read";

function parseBinding(raw: string | undefined): {
  record?: AuthorityRecord;
  binding: StoreBinding;
} {
  if (raw === undefined) return { binding: { kind: "unbound" } };
  let record: AuthorityRecord;
  try {
    record = JSON.parse(raw) as AuthorityRecord;
  } catch {
    throw new Error(AUTHORITY_UNREADABLE);
  }
  if (typeof record !== "object" || record === null) throw new Error(AUTHORITY_UNREADABLE);
  if (record.role === "replica") {
    const following = record.following?.coordinator;
    return {
      record,
      binding: { kind: "replica", ...(typeof following === "string" ? { following } : {}) },
    };
  }
  const { coordinator, writer, key } = record.authority ?? {};
  if (record.role !== "coordinator" || typeof coordinator !== "string" || typeof key !== "string")
    throw new Error(AUTHORITY_UNREADABLE);
  if (record.identity !== undefined) {
    const held = record.identity;
    if (typeof held?.coordinator !== "string" || typeof held.key !== "string")
      throw new Error(AUTHORITY_UNREADABLE);
    return {
      record,
      binding: { kind: "coordinator", identity: { coordinator: held.coordinator, key: held.key } },
    };
  }
  // A solo `start` names the writer as coordinator, with no key.
  if (key === "" && coordinator === writer) return { record, binding: { kind: "unbound" } };
  return { record, binding: { kind: "coordinator", identity: { coordinator, key } } };
}

/** What `store` is bound to. Throws when its authority record can't be read. */
export function storeBinding(store: EventStore): Promise<StoreBinding> {
  return store.transaction(async (tx) => parseBinding(await tx.get("authority", "role")).binding);
}

const named = (identity: CoordinatorIdentity) =>
  `coordinator ${identity.coordinator}, installation ${identity.key}`;

/**
 * Whether this coordinator may start `store`, checked before any engine opens it. An unbound
 * store is admitted (core binds it in its first transaction), and so is a store bound to this
 * identity. Anything else is refused with both identities named, and the store is left exactly as
 * it was: a store is never rebound to whoever happens to start it.
 *
 * One exception, once per store: a store bound by the first version's machine-derived key, on
 * the machine that still derives that key and under the same node id, has its binding moved to
 * this installation's key, in the transaction that checked it. After that the derived key opens
 * nothing. Replicas hold the old key and stop (`fork`) until rebuilt: `migratedFrom` says so.
 */
export async function admitCoordinator(
  store: EventStore,
  identity: CoordinatorIdentity,
  options: { legacyKey?: () => string } = {},
): Promise<{ ok: true; migratedFrom?: string } | { ok: false; error: string }> {
  return store.transaction(async (tx) => {
    const { record, binding } = parseBinding(await tx.get("authority", "role"));
    if (binding.kind === "unbound") return { ok: true as const };
    if (binding.kind === "replica")
      return {
        ok: false as const,
        error: "this store is a replica's copy, and a replica never writes",
      };
    const held = binding.identity;
    if (held.coordinator === identity.coordinator && held.key === identity.key)
      return { ok: true as const };
    const refusal = (why: string) => ({
      ok: false as const,
      error: `this store is bound to another coordinator identity. The store's: ${named(held)}. This one: ${named(identity)}. ${why} Nothing was rebound or written.`,
    });
    if (isLegacyKey(held.key) && isInstallationKey(identity.key)) {
      if (held.coordinator !== identity.coordinator)
        return refusal(
          "A team's coordinator keeps its node id for good, and its store stays on its machine: start this coordinator on a new store (--state-dir <dir>).",
        );
      let derived: string;
      try {
        derived = (options.legacyKey ?? legacyMachineKey)();
      } catch (error) {
        return refusal(`This machine's earlier key couldn't be computed (${textOf(error)}).`);
      }
      if (derived !== held.key)
        return refusal(
          `The store was bound by an earlier version to its machine's derived key, and this machine derives ${derived}: it is another machine's store, or this machine's id or account changed. Only the machine that derives the store's key moves it to an installation id; otherwise start this coordinator on a new store (--state-dir <dir>).`,
        );
      await tx.put("authority", "role", JSON.stringify({ ...record, identity }));
      return { ok: true as const, migratedFrom: held.key };
    }
    return refusal(
      "A team has one coordinator, and its store stays on the installation that started it: this is a store copied from another machine, another --node, or an installation id that was replaced. If this is the store's own machine, restore its installation id file; otherwise start this coordinator on a new store (--state-dir <dir>).",
    );
  });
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
