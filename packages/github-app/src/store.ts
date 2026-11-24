import {
  constants,
  type FileHandle,
  mkdir,
  open,
  readdir,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AppCredentials, AppSummary } from "./credentials.ts";
import { summarize } from "./credentials.ts";
import { randomHex } from "./random.ts";
import { appError, fail, type GitHubAppError, ok, type Result } from "./result.ts";
import { secret } from "./secret.ts";

/** Names one stored app. Slugs are unique per GitHub host, not across hosts. */
export interface AppRef {
  /** `github.com`, or a GHES hostname[:port]. */
  readonly host: string;
  readonly slug: string;
}

export interface ListedApps {
  readonly apps: AppSummary[];
  /** Files that were skipped, and why (wider permissions, not ours). */
  readonly problems: { readonly file: string; readonly error: GitHubAppError }[];
}

/**
 * Where the factory keeps its GitHub App credentials. The file backend below
 * is the only one today; an OS keychain backend would implement the same four
 * methods (see the README).
 */
export interface CredentialStore {
  /** Creates or replaces the app's entry. */
  put(credentials: AppCredentials): Promise<Result<void, GitHubAppError>>;
  get(ref: AppRef): Promise<Result<AppCredentials, GitHubAppError>>;
  list(): Promise<Result<ListedApps, GitHubAppError>>;
  /** `true` if something was deleted. */
  delete(ref: AppRef): Promise<Result<boolean, GitHubAppError>>;
}

export interface FileStoreOptions {
  /** Default: `defaultCredentialDir()`. */
  readonly dir?: string;
  /** Skip the POSIX mode checks. Default: on for Windows, where modes mean nothing. */
  readonly skipModeChecks?: boolean;
}

/**
 * `$XDG_CONFIG_HOME/agentrail/github-apps`, else `~/.config/agentrail/github-apps`;
 * on Windows `%APPDATA%\agentrail\github-apps`.
 */
export function defaultCredentialDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
  platform: string = process.platform,
): string {
  if (platform === "win32") {
    return join(env.APPDATA ?? join(home, "AppData", "Roaming"), "agentrail", "github-apps");
  }
  const xdg = env.XDG_CONFIG_HOME;
  const base = xdg?.startsWith("/") ? xdg : join(home, ".config");
  return join(base, "agentrail", "github-apps");
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,99}$/;
const HOST = /^[a-z0-9][a-z0-9.-]{0,252}(:[0-9]{1,5})?$/;
const FILE_VERSION = 1;

/** `<slug>@<host>.json`, with the port's `:` as `_` so the name is portable. */
export function credentialFileName(ref: AppRef): Result<string, GitHubAppError> {
  if (!SLUG.test(ref.slug)) return fail(appError("invalid_options", "not a GitHub App slug"));
  if (!HOST.test(ref.host) || ref.host.includes("..")) {
    return fail(appError("invalid_options", "not a GitHub host name"));
  }
  return ok(`${ref.slug}@${ref.host.replace(":", "_")}.json`);
}

/**
 * One JSON file per app in a directory only the owner can enter (0700), each
 * file readable only by the owner (0600), written atomically (temp file,
 * fsync, rename). Reads refuse a file or directory that group or others can
 * access, or that another user owns, rather than trusting it.
 */
export function fileCredentialStore(options: FileStoreOptions = {}): CredentialStore {
  const dir = options.dir ?? defaultCredentialDir();
  const checkModes = !(options.skipModeChecks ?? process.platform === "win32");

  async function checkDir(): Promise<Result<boolean, GitHubAppError>> {
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(dir);
    } catch (error) {
      if (errno(error) === "ENOENT") return ok(false);
      return fail(ioError("read the credential directory", error));
    }
    if (!info.isDirectory()) return fail(appError("io_error", `${dir} is not a directory`));
    if (checkModes) {
      if ((info.mode & 0o077) !== 0) {
        return fail(
          appError(
            "insecure_permissions",
            `${dir} is open to other users (mode ${octal(info.mode)}); run: chmod 700 ${dir}`,
          ),
        );
      }
      if (!ownedByMe(info.uid)) {
        return fail(appError("insecure_permissions", `${dir} belongs to another user`));
      }
    }
    return ok(true);
  }

  async function readEntry(file: string): Promise<Result<AppCredentials, GitHubAppError>> {
    const path = join(dir, file);
    let handle: FileHandle;
    try {
      // O_NOFOLLOW: a symlink planted in the directory is refused, not followed.
      handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    } catch (error) {
      if (errno(error) === "ENOENT") return fail(appError("not_found", `no stored app in ${file}`));
      if (errno(error) === "ELOOP")
        return fail(appError("insecure_permissions", `${path} is a symlink`));
      return fail(ioError(`read ${path}`, error));
    }
    try {
      // fstat on the open handle: the file checked is the file read.
      const info = await handle.stat();
      if (!info.isFile()) return fail(appError("invalid_file", `${path} is not a regular file`));
      if (checkModes && (info.mode & 0o077) !== 0) {
        return fail(
          appError(
            "insecure_permissions",
            `${path} is readable by other users (mode ${octal(info.mode)}); refusing to read it. Run: chmod 600 ${path}`,
          ),
        );
      }
      if (checkModes && !ownedByMe(info.uid)) {
        return fail(appError("insecure_permissions", `${path} belongs to another user`));
      }
      const text = await handle.readFile({ encoding: "utf8" });
      return parseEntry(text, path);
    } catch (error) {
      return fail(ioError(`read ${path}`, error));
    } finally {
      await handle.close();
    }
  }

  return {
    async put(credentials) {
      const name = credentialFileName(credentials);
      if (!name.ok) return name;
      try {
        const created = await mkdir(dir, { recursive: true, mode: 0o700 });
        // mkdir's mode is filtered by the umask; set it outright on a directory we made.
        if (created !== undefined) await chmodDir(dir);
      } catch (error) {
        return fail(ioError("create the credential directory", error));
      }
      const ready = await checkDir();
      if (!ready.ok) return ready;

      const finalPath = join(dir, name.value);
      const tempPath = join(dir, `.${name.value}.${randomHex(8)}.tmp`);
      let handle: FileHandle | undefined;
      try {
        handle = await open(tempPath, "wx", 0o600);
        await handle.chmod(0o600);
        await handle.writeFile(serializeEntry(credentials), { encoding: "utf8" });
        await handle.sync();
        await handle.close();
        handle = undefined;
        await rename(tempPath, finalPath);
      } catch (error) {
        await handle?.close().catch(() => undefined);
        await unlink(tempPath).catch(() => undefined);
        return fail(ioError(`write ${finalPath}`, error));
      }
      await syncDir(dir);
      return ok(undefined);
    },

    async get(ref) {
      const name = credentialFileName(ref);
      if (!name.ok) return name;
      const ready = await checkDir();
      if (!ready.ok) return ready;
      if (!ready.value)
        return fail(appError("not_found", `no stored app ${ref.slug} on ${ref.host}`));
      return readEntry(name.value);
    },

    async list() {
      const ready = await checkDir();
      if (!ready.ok) return ready;
      if (!ready.value) return ok({ apps: [], problems: [] });
      let files: string[];
      try {
        files = await readdir(dir);
      } catch (error) {
        return fail(ioError("list the credential directory", error));
      }
      const apps: AppSummary[] = [];
      const problems: { file: string; error: GitHubAppError }[] = [];
      for (const file of files.sort()) {
        if (file.startsWith(".") || !file.endsWith(".json")) continue;
        const entry = await readEntry(file);
        if (entry.ok) apps.push(summarize(entry.value));
        else problems.push({ file, error: entry.error });
      }
      return ok({ apps, problems });
    },

    async delete(ref) {
      const name = credentialFileName(ref);
      if (!name.ok) return name;
      try {
        await unlink(join(dir, name.value));
      } catch (error) {
        if (errno(error) === "ENOENT") return ok(false);
        return fail(ioError(`delete ${name.value}`, error));
      }
      await syncDir(dir);
      return ok(true);
    },
  };
}

function serializeEntry(c: AppCredentials): string {
  // The one place the secrets are written out, on purpose.
  const file = {
    version: FILE_VERSION,
    host: c.host,
    webBaseUrl: c.webBaseUrl,
    apiBaseUrl: c.apiBaseUrl,
    id: c.id,
    slug: c.slug,
    name: c.name,
    clientId: c.clientId,
    owner: c.owner,
    htmlUrl: c.htmlUrl,
    permissions: c.permissions,
    events: c.events,
    createdAt: c.createdAt,
    installationId: c.installationId,
    privateKey: c.privateKey.expose(),
    webhookSecret: c.webhookSecret === null ? null : c.webhookSecret.expose(),
    clientSecret: c.clientSecret.expose(),
  };
  return `${JSON.stringify(file, null, 2)}\n`;
}

function parseEntry(text: string, path: string): Result<AppCredentials, GitHubAppError> {
  // Never quote the file in an error: it holds the private key.
  const bad = (why: string) =>
    fail(appError("invalid_file", `${path} is not a credential file (${why})`));
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return bad("not JSON");
  }
  if (typeof raw !== "object" || raw === null) return bad("not an object");
  const f = raw as Record<string, unknown>;
  if (f.version !== FILE_VERSION) return bad("unknown version");
  const strings = [
    "host",
    "webBaseUrl",
    "apiBaseUrl",
    "slug",
    "name",
    "clientId",
    "htmlUrl",
    "createdAt",
    "privateKey",
    "clientSecret",
  ] as const;
  for (const key of strings) if (typeof f[key] !== "string") return bad(`"${key}" missing`);
  if (typeof f.id !== "number") return bad(`"id" missing`);
  if (f.installationId !== null && typeof f.installationId !== "number")
    return bad(`"installationId" invalid`);
  if (f.webhookSecret !== null && typeof f.webhookSecret !== "string")
    return bad(`"webhookSecret" invalid`);
  const owner = f.owner as Record<string, unknown> | null;
  if (
    typeof owner !== "object" ||
    owner === null ||
    typeof owner.login !== "string" ||
    typeof owner.type !== "string"
  ) {
    return bad(`"owner" invalid`);
  }
  const permissions: Record<string, string> = {};
  if (typeof f.permissions === "object" && f.permissions !== null) {
    for (const [k, v] of Object.entries(f.permissions))
      if (typeof v === "string") permissions[k] = v;
  }
  const events = Array.isArray(f.events)
    ? f.events.filter((e): e is string => typeof e === "string")
    : [];
  return ok({
    host: f.host as string,
    webBaseUrl: f.webBaseUrl as string,
    apiBaseUrl: f.apiBaseUrl as string,
    id: f.id,
    slug: f.slug as string,
    name: f.name as string,
    clientId: f.clientId as string,
    owner: { login: owner.login, type: owner.type },
    htmlUrl: f.htmlUrl as string,
    permissions,
    events,
    createdAt: f.createdAt as string,
    installationId: f.installationId as number | null,
    privateKey: secret(f.privateKey as string),
    webhookSecret: f.webhookSecret === null ? null : secret(f.webhookSecret as string),
    clientSecret: secret(f.clientSecret as string),
  });
}

async function chmodDir(dir: string): Promise<void> {
  const handle = await open(dir, constants.O_RDONLY);
  try {
    await handle.chmod(0o700);
  } finally {
    await handle.close();
  }
}

/** Makes a rename or unlink durable. Best effort: not every platform can fsync a directory. */
async function syncDir(dir: string): Promise<void> {
  try {
    const handle = await open(dir, constants.O_RDONLY);
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Ignored: the write itself already succeeded.
  }
}

function ownedByMe(uid: number): boolean {
  const me = process.getuid?.();
  return me === undefined || uid === me;
}

function octal(mode: number): string {
  return (mode & 0o777).toString(8).padStart(3, "0");
}

function errno(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

function ioError(action: string, error: unknown): GitHubAppError {
  const code = errno(error);
  return appError("io_error", `could not ${action}${code === undefined ? "" : ` (${code})`}`);
}
