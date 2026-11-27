/**
 * The coordinator's secrets for its integrations (P2-39): the Slack tokens, the intake sources'
 * signing secrets, the relay's endpoint keys, Linear's token, the outbound webhooks' signing keys,
 * and the keys `factory up` makes on first use (the MCP client key and vault key, the VAPID key).
 * The same split as the GitHub App store (`platformCredentialStore`): the macOS Keychain on a Mac,
 * else one private file per secret.
 *
 * | Where | How a secret is kept | How the owner stores one |
 * |---|---|---|
 * | macOS | a generic password, service `agentrail-factory`, account `<name>` | `security add-generic-password -U -s agentrail-factory -a <name> -w` (it prompts) |
 * | elsewhere | `<config>/agentrail/secrets/<name>`, 0600 in a 0700 directory | `(umask 077; cat > ~/.config/agentrail/secrets/<name>)` |
 *
 * A secret is never passed on a command line (`security -i` reads what the factory writes on its
 * standard input), never logged, and never kept with the state directory or the repository. A
 * file that group or others can read, or another user owns, is refused rather than trusted.
 *
 * A key made on first use is stored with `create` (P2-R3a H10): only if the store has none yet,
 * atomically, and the caller uses what the store holds afterwards. Two starts sharing one store
 * (two state directories on one machine) therefore both use the key that was kept, never each
 * its own, so nothing is encrypted under a key the store then forgets.
 *
 * On disk (P2-R3a L2), a secret is written to a private temporary file, synced, and published
 * under its name (renamed, or for `create` hard-linked, which fails if the name exists), and the
 * directory is synced, before `set` or `create` returns: a key is durable before anything is
 * encrypted under it. The directory is checked through a descriptor opened without following a
 * symlink (a directory, the owner's, 0700 or tighter), and each file the same way. Its parents
 * are assumed to be the owner's, as they are under the owner's home (`~/.config`): someone who
 * can replace the directory inside a parent could swap it between the check and the file's open,
 * which no path-based check prevents, so the leaf is checked again on its own descriptor.
 */
import { randomUUID } from "node:crypto";
import * as nodeFs from "node:fs";
import { dirname, join } from "node:path";
import { type CommandRunner, defaultCredentialDir, nodeCommandRunner } from "@agentrail/github-app";

/** `slack.app_token`, `intake.sentry.signing_secret`, `mcp.client_key`. */
export const SECRET_NAME = /^[a-z][a-z0-9_]{0,62}(?:\.[a-z][a-z0-9_]{0,62}){1,3}$/;

export interface SecretStore {
  /** Where the secrets are, for messages ("the macOS Keychain", a directory). Not secret. */
  readonly where: string;
  /** How the owner stores `name` there, for a message naming a missing secret. */
  howToStore(name: string): string;
  /** The secret, or undefined when there is none. Throws when the store can't be read. */
  get(name: string): Promise<string | undefined>;
  /** Creates or replaces it. Only text in `[A-Za-z0-9_-]` (what `factory up` makes: base64url). */
  set(name: string, value: string): Promise<void>;
  /**
   * Stores `value` as `name` only if the store has no `name` yet, atomically, and answers with
   * what the store holds afterwards: `value` and `made` when this call stored it, else the value
   * that was there (another start's). What `factory up` makes on first use goes through here.
   */
  create(name: string, value: string): Promise<{ value: string; made: boolean }>;
}

const KEYCHAIN_SERVICE = "agentrail-factory";
const SECURITY = "/usr/bin/security";
/** `errSecItemNotFound`, as `security`'s exit code. */
const NOT_FOUND_EXIT = 44;
const GENERATED = /^[A-Za-z0-9_-]{1,3000}$/;

function checkName(name: string) {
  if (!SECRET_NAME.test(name)) throw new Error(`not a secret name: ${name}`);
}

function checkGenerated(name: string, value: string) {
  if (!GENERATED.test(value)) throw new Error(`${name}: only base64url text is written`);
}

/** The macOS Keychain through `security`. What `factory up` writes goes in on standard input. */
export function keychainSecretStore(run: CommandRunner = nodeCommandRunner): SecretStore {
  async function get(name: string) {
    checkName(name);
    const r = await run(SECURITY, [
      "find-generic-password",
      "-s",
      KEYCHAIN_SERVICE,
      "-a",
      name,
      "-w",
    ]);
    if (r.code === NOT_FOUND_EXIT) return undefined;
    if (r.code !== 0) throw new Error(`could not read ${name} from the macOS Keychain`);
    const value = r.stdout.replace(/\r?\n$/, "");
    return value === "" ? undefined : value;
  }
  /** `security -i` runs one command line; its exit code is the command's. */
  const add = (name: string, value: string, replace: boolean) =>
    run(
      SECURITY,
      ["-i"],
      `add-generic-password${replace ? " -U" : ""} -s ${KEYCHAIN_SERVICE} -a ${name} -w ${value}\n`,
    );
  return {
    where: `the macOS Keychain (service ${KEYCHAIN_SERVICE})`,
    howToStore: (name) => `security add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${name} -w`,
    get,
    async set(name, value) {
      checkName(name);
      checkGenerated(name, value);
      const r = await add(name, value, true);
      // In -i mode security may echo the line it ran: never quote its output.
      if (r.code !== 0) throw new Error(`could not store ${name} in the macOS Keychain`);
    },
    async create(name, value) {
      checkName(name);
      checkGenerated(name, value);
      // Without -U, security refuses to replace an item that exists (errSecDuplicateItem), so the
      // Keychain keeps whichever start added it first.
      const r = await add(name, value, false);
      if (r.code === 0) return { value, made: true };
      const stored = await get(name);
      if (stored === undefined) throw new Error(`could not store ${name} in the macOS Keychain`);
      return { value: stored, made: false };
    },
  };
}

/** `<config>/agentrail/secrets`, beside the GitHub App store's directory. */
export function defaultSecretDir(env: Readonly<Record<string, string | undefined>> = process.env) {
  return join(dirname(defaultCredentialDir(env)), "secrets");
}

/** The file operations the file store uses: `node:fs`, or a test's, to inject failures. */
export type SecretFiles = Pick<
  typeof nodeFs,
  | "closeSync"
  | "fstatSync"
  | "fsyncSync"
  | "linkSync"
  | "lstatSync"
  | "mkdirSync"
  | "openSync"
  | "readFileSync"
  | "renameSync"
  | "rmSync"
  | "writeFileSync"
>;

const errno = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;

/** One file per secret, 0600, in a directory only the owner can enter (0700). */
export function fileSecretStore(
  dir: string = defaultSecretDir(),
  files: Partial<SecretFiles> = {},
): SecretStore {
  const fs: SecretFiles = { ...nodeFs, ...files };
  const { constants } = nodeFs;
  const posix = process.platform !== "win32";
  const mine = (uid: number) => !process.getuid || uid === process.getuid();
  const symlink = () => {
    try {
      return fs.lstatSync(dir).isSymbolicLink();
    } catch {
      return false;
    }
  };

  /**
   * The directory, checked without following a symlink, or undefined when there is none. On
   * POSIX the descriptor checked is returned (for syncing the directory); the caller closes it.
   */
  function openDir(): { fd: number | undefined } | undefined {
    if (!posix) {
      let info: nodeFs.Stats;
      try {
        info = fs.lstatSync(dir);
      } catch (error) {
        if (errno(error) === "ENOENT") return undefined;
        throw error;
      }
      if (info.isSymbolicLink()) throw new Error(`${dir} is a symlink, not a directory of its own`);
      if (!info.isDirectory()) throw new Error(`${dir} is not a directory`);
      return { fd: undefined };
    }
    let fd: number;
    try {
      fd = fs.openSync(
        dir,
        constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0),
      );
    } catch (error) {
      const code = errno(error);
      if (code === "ENOENT") return undefined;
      if (code === "ELOOP" || code === "ENOTDIR" || code === "EMLINK")
        throw new Error(
          symlink()
            ? `${dir} is a symlink, not a directory of its own: factory up keeps secrets only in a real 0700 directory`
            : `${dir} is not a directory`,
        );
      throw error;
    }
    try {
      // fstat on the open directory: the directory checked is the directory used.
      const info = fs.fstatSync(fd);
      if (!info.isDirectory()) throw new Error(`${dir} is not a directory`);
      if (!mine(info.uid)) throw new Error(`${dir} belongs to another user`);
      if ((info.mode & 0o077) !== 0)
        throw new Error(`${dir} is open to other users; run: chmod 700 ${dir}`);
      return { fd };
    } catch (error) {
      fs.closeSync(fd);
      throw error;
    }
  }

  /** Syncs the parent of each directory from `first` (the outermost made) down to `dir`. */
  function syncCreated(first: string) {
    const made: string[] = [];
    for (let at = dir; ; at = dirname(at)) {
      made.push(at);
      if (at === first || dirname(at) === at) break;
    }
    for (const created of made.reverse()) {
      const fd = fs.openSync(dirname(created), constants.O_RDONLY);
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
  }

  async function get(name: string) {
    checkName(name);
    const opened = openDir();
    if (!opened) return undefined;
    try {
      const path = join(dir, name);
      let fd: number;
      try {
        fd = fs.openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      } catch (error) {
        const code = errno(error);
        if (code === "ENOENT") return undefined;
        if (code === "ELOOP") throw new Error(`${path} is a symlink`);
        throw error;
      }
      try {
        // fstat on the open file: the file checked is the file read.
        const info = fs.fstatSync(fd);
        if (!info.isFile()) throw new Error(`${path} is not a regular file`);
        if (posix && ((info.mode & 0o077) !== 0 || !mine(info.uid)))
          throw new Error(`${path} is readable by other users; run: chmod 600 ${path}`);
        const value = fs.readFileSync(fd, "utf8").replace(/\r?\n$/, "");
        if (value === "") return undefined;
        // A competing start may have published this a moment ago and not yet synced its name: sync
        // the directory before anything (a vault, say) is written under it (P2-R3d L2).
        if (opened.fd !== undefined) fs.fsyncSync(opened.fd);
        return value;
      } finally {
        fs.closeSync(fd);
      }
    } finally {
      if (opened.fd !== undefined) fs.closeSync(opened.fd);
    }
  }

  /**
   * Writes `value` to a synced private temporary file and publishes it as `name`: renamed over
   * any old one, or (`exclusive`) linked, which fails if the name exists. Then syncs the
   * directory. Returns whether this call published it. Leaves no temporary file behind.
   */
  function write(name: string, value: string, exclusive: boolean): boolean {
    checkName(name);
    checkGenerated(name, value);
    // A directory this creates is made durable in its parent, each level of it (P2-R3d L2): the
    // key below would otherwise outlive, on disk, the name of the directory holding it.
    const first = fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (posix && first !== undefined) syncCreated(first);
    const opened = openDir();
    if (!opened) throw new Error(`${dir} is gone`);
    const path = join(dir, name);
    const temporary = `${path}.${randomUUID()}.tmp`;
    let made = true;
    try {
      try {
        const fd = fs.openSync(temporary, "wx", 0o600);
        try {
          fs.writeFileSync(fd, value);
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        if (!exclusive) fs.renameSync(temporary, path);
        else
          try {
            fs.linkSync(temporary, path);
          } catch (error) {
            if (errno(error) !== "EEXIST") throw error;
            made = false;
          }
      } finally {
        fs.rmSync(temporary, { force: true });
      }
      // The name (ours, or the one another start published) is durable before it is used.
      if (opened.fd !== undefined) fs.fsyncSync(opened.fd);
    } finally {
      if (opened.fd !== undefined) fs.closeSync(opened.fd);
    }
    return made;
  }

  return {
    where: dir,
    howToStore: (name) => `(umask 077; mkdir -p ${dir}; cat > ${join(dir, name)})`,
    get,
    async set(name, value) {
      write(name, value, false);
    },
    async create(name, value) {
      if (write(name, value, true)) return { value, made: true };
      const stored = await get(name);
      if (stored === undefined)
        throw new Error(`${join(dir, name)} is empty: remove it, and factory up makes it again`);
      return { value: stored, made: false };
    },
  };
}

/** The store for this machine: the Keychain on macOS, else the files. */
export function platformSecretStore(platform: string = process.platform): SecretStore {
  return platform === "darwin" ? keychainSecretStore() : fileSecretStore();
}

/** A store in memory (tests). */
export function memorySecretStore(initial: Record<string, string> = {}): SecretStore & {
  values: Map<string, string>;
} {
  const values = new Map(Object.entries(initial));
  return {
    values,
    where: "memory",
    howToStore: (name) => `set ${name}`,
    async get(name) {
      checkName(name);
      return values.get(name);
    },
    async set(name, value) {
      checkName(name);
      values.set(name, value);
    },
    async create(name, value) {
      checkName(name);
      const stored = values.get(name);
      if (stored !== undefined) return { value: stored, made: false };
      values.set(name, value);
      return { value, made: true };
    },
  };
}
