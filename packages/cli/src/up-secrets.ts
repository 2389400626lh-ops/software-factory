/**
 * The coordinator's secrets for its integrations (P2-39): the Slack tokens, the intake sources'
 * signing secrets, the relay's endpoint keys, Linear's token, and the keys `factory up` makes on
 * first use (the MCP client key and vault key, the VAPID key). The same split as the GitHub App
 * store (`platformCredentialStore`): the macOS Keychain on a Mac, else one private file per secret.
 *
 * | Where | How a secret is kept | How the owner stores one |
 * |---|---|---|
 * | macOS | a generic password, service `agentrail-factory`, account `<name>` | `security add-generic-password -U -s agentrail-factory -a <name> -w` (it prompts) |
 * | elsewhere | `<config>/agentrail/secrets/<name>`, 0600 in a 0700 directory | `(umask 077; cat > ~/.config/agentrail/secrets/<name>)` |
 *
 * A secret is never passed on a command line (`security -i` reads what the factory writes on its
 * standard input), never logged, and never kept with the state directory or the repository. A
 * file that group or others can read, or another user owns, is refused rather than trusted.
 */
import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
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
}

const KEYCHAIN_SERVICE = "agentrail-factory";
const SECURITY = "/usr/bin/security";
/** `errSecItemNotFound`, as `security`'s exit code. */
const NOT_FOUND_EXIT = 44;
const GENERATED = /^[A-Za-z0-9_-]{1,3000}$/;

function checkName(name: string) {
  if (!SECRET_NAME.test(name)) throw new Error(`not a secret name: ${name}`);
}

/** The macOS Keychain through `security`. What `factory up` writes goes in on standard input. */
export function keychainSecretStore(run: CommandRunner = nodeCommandRunner): SecretStore {
  return {
    where: `the macOS Keychain (service ${KEYCHAIN_SERVICE})`,
    howToStore: (name) => `security add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${name} -w`,
    async get(name) {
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
    },
    async set(name, value) {
      checkName(name);
      if (!GENERATED.test(value)) throw new Error(`${name}: only base64url text is written`);
      const line = `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${name} -w ${value}\n`;
      const r = await run(SECURITY, ["-i"], line);
      // In -i mode security may echo the line it ran: never quote its output.
      if (r.code !== 0) throw new Error(`could not store ${name} in the macOS Keychain`);
    },
  };
}

/** `<config>/agentrail/secrets`, beside the GitHub App store's directory. */
export function defaultSecretDir(env: Readonly<Record<string, string | undefined>> = process.env) {
  return join(dirname(defaultCredentialDir(env)), "secrets");
}

/** One file per secret, 0600, in a directory only the owner can enter (0700). */
export function fileSecretStore(dir: string = defaultSecretDir()): SecretStore {
  const checkModes = process.platform !== "win32";
  const mine = (uid: number) => !process.getuid || uid === process.getuid();
  function checkDir(): boolean {
    let info: ReturnType<typeof statSync>;
    try {
      info = statSync(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    if (!info.isDirectory()) throw new Error(`${dir} is not a directory`);
    if (checkModes && ((info.mode & 0o077) !== 0 || !mine(info.uid)))
      throw new Error(`${dir} is open to other users; run: chmod 700 ${dir}`);
    return true;
  }
  return {
    where: dir,
    howToStore: (name) => `(umask 077; mkdir -p ${dir}; cat > ${join(dir, name)})`,
    async get(name) {
      checkName(name);
      if (!checkDir()) return undefined;
      const path = join(dir, name);
      let fd: number;
      try {
        fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") return undefined;
        if (code === "ELOOP") throw new Error(`${path} is a symlink`);
        throw error;
      }
      try {
        // fstat on the open file: the file checked is the file read.
        const info = fstatSync(fd);
        if (!info.isFile()) throw new Error(`${path} is not a regular file`);
        if (checkModes && ((info.mode & 0o077) !== 0 || !mine(info.uid)))
          throw new Error(`${path} is readable by other users; run: chmod 600 ${path}`);
        const value = readFileSync(fd, "utf8").replace(/\r?\n$/, "");
        return value === "" ? undefined : value;
      } finally {
        closeSync(fd);
      }
    },
    async set(name, value) {
      checkName(name);
      if (!GENERATED.test(value)) throw new Error(`${name}: only base64url text is written`);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      checkDir();
      const path = join(dir, name);
      const temporary = `${path}.${randomUUID()}.tmp`;
      try {
        writeFileSync(temporary, value, { mode: 0o600, flag: "wx" });
        renameSync(temporary, path);
      } finally {
        rmSync(temporary, { force: true });
      }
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
  };
}
