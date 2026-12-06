import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmod,
  constants,
  type FileHandle,
  mkdir,
  open,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, posix, win32 } from "node:path";
import { type CommandRunner, macosKeychainVault, type SecretVault } from "@agentrail/github-app";

/** One saved runner login, per hosted origin. */
export interface RunnerCredential {
  url: string;
  runnerId: string;
  workspaceId: string;
  workspaceName: string;
  token: string;
}
export type RunnerCredentialSummary = Omit<RunnerCredential, "token">;

/** Where `factory runner login` and `enroll` keep the runner token. Errors never quote a token. */
export interface RunnerCredentialStore {
  /** Shown to the person, such as `/home/me/.config/agentrail/runner-credentials.json`. */
  readonly location: string;
  list(): Promise<RunnerCredentialSummary[]>;
  get(url: string): Promise<RunnerCredential | undefined>;
  /** Creates or replaces the origin's entry. Returns where the token went. */
  put(credential: RunnerCredential): Promise<{ secretStore: string }>;
  /** `true` if something was removed. */
  delete(url: string): Promise<boolean>;
}

export const RUNNER_TOKEN = /^sfr_[A-Za-z0-9_-]{43}$/;
export const ENROLL_TOKEN = /^sfe_[A-Za-z0-9_-]{43}$/;
const FILE_NAME = "runner-credentials.json";
const FILE_VERSION = 1;

/**
 * `$FACTORY_CONFIG_DIR/runner-credentials.json` when set; else
 * `%LOCALAPPDATA%\Agentrail\runner-credentials.json` on Windows and
 * `$XDG_CONFIG_HOME/agentrail/runner-credentials.json` (default `~/.config`) elsewhere.
 */
export function defaultRunnerCredentialPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
  home: string = homedir(),
): string {
  const path = platform === "win32" ? win32 : posix;
  if (env.FACTORY_CONFIG_DIR) return path.resolve(env.FACTORY_CONFIG_DIR, FILE_NAME);
  if (platform === "win32") {
    return path.join(
      env.LOCALAPPDATA || path.join(home, "AppData", "Local"),
      "Agentrail",
      FILE_NAME,
    );
  }
  const xdg = env.XDG_CONFIG_HOME;
  return path.join(xdg?.startsWith("/") ? xdg : path.join(home, ".config"), "agentrail", FILE_NAME);
}

type StoredEntry = RunnerCredentialSummary &
  ({ token: string } | { vault: { kind: string; parts: number } });

export interface FileRunnerStoreOptions {
  path: string;
  /** Keep tokens here instead of the file, which then holds only metadata. */
  vault?: SecretVault;
  /** Default: on for Windows, where POSIX modes mean nothing. */
  skipModeChecks?: boolean;
}

/** Keychain items reuse the GitHub App vault, under a host no GitHub App can have. */
function vaultRef(url: string) {
  return {
    host: "factory-runner",
    slug: createHash("sha256").update(url).digest("hex").slice(0, 40),
  };
}

function errno(error: unknown) {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function ownedByMe(uid: number) {
  return typeof process.getuid !== "function" || uid === process.getuid();
}

function validEntry(value: unknown): value is StoredEntry {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  const strings = ["url", "runnerId", "workspaceId", "workspaceName"].every(
    (k) => typeof v[k] === "string" && (v[k] as string).length > 0,
  );
  const vault = v.vault as Record<string, unknown> | undefined;
  return (
    strings &&
    ((typeof v.token === "string" && RUNNER_TOKEN.test(v.token)) ||
      (!!vault && typeof vault.kind === "string" && Number.isInteger(vault.parts)))
  );
}

function summary(e: StoredEntry): RunnerCredentialSummary {
  return {
    url: e.url,
    runnerId: e.runnerId,
    workspaceId: e.workspaceId,
    workspaceName: e.workspaceName,
  };
}

/**
 * One JSON file, readable only by its owner (0600) in a directory only the owner can enter
 * (0700, when this store creates it), written atomically. Reads refuse a file that other users
 * can read or that another user owns.
 */
export function fileRunnerCredentialStore(options: FileRunnerStoreOptions): RunnerCredentialStore {
  const { path, vault } = options;
  const dir = dirname(path);
  const checkModes = !(options.skipModeChecks ?? process.platform === "win32");

  async function read(): Promise<StoredEntry[]> {
    let handle: FileHandle;
    try {
      handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    } catch (error) {
      if (errno(error) === "ENOENT") return [];
      if (errno(error) === "ELOOP") throw new Error(`${path} is a symlink; refusing to read it`);
      throw new Error(`could not read ${path}`);
    }
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new Error(`${path} is not a regular file`);
      if (checkModes && (info.mode & 0o077) !== 0)
        throw new Error(`${path} is readable by other users; run: chmod 600 ${path}`);
      if (checkModes && !ownedByMe(info.uid)) throw new Error(`${path} belongs to another user`);
      let parsed: unknown;
      try {
        parsed = JSON.parse(await handle.readFile({ encoding: "utf8" }));
      } catch {
        throw new Error(`${path} is not a runner credential file`);
      }
      const file = parsed as { version?: unknown; credentials?: unknown };
      if (
        file?.version !== FILE_VERSION ||
        !Array.isArray(file.credentials) ||
        !file.credentials.every(validEntry)
      )
        throw new Error(`${path} is not a runner credential file`);
      return file.credentials;
    } finally {
      await handle.close();
    }
  }

  async function write(entries: StoredEntry[]) {
    const created = await mkdir(dir, { recursive: true, mode: 0o700 });
    // mkdir's mode is filtered by the umask; set it outright on a directory this store made.
    if (created !== undefined && checkModes) await chmod(dir, 0o700);
    if (checkModes) {
      const info = await stat(dir);
      if (!ownedByMe(info.uid)) throw new Error(`${dir} belongs to another user`);
    }
    const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
    let handle: FileHandle | undefined;
    try {
      handle = await open(temp, "wx", 0o600);
      await handle.chmod(0o600);
      await handle.writeFile(
        `${JSON.stringify({ version: FILE_VERSION, credentials: entries }, null, 2)}\n`,
        { encoding: "utf8" },
      );
      await handle.sync();
      await handle.close();
      handle = undefined;
      await rename(temp, path);
    } catch {
      await handle?.close().catch(() => undefined);
      await unlink(temp).catch(() => undefined);
      throw new Error(`could not write ${path}`);
    }
  }

  return {
    location: vault ? `${path} (token in the ${vault.kind})` : path,
    async list() {
      return (await read()).map(summary);
    },
    async get(url) {
      const entry = (await read()).find((e) => e.url === url);
      if (!entry) return undefined;
      if ("token" in entry) return { ...summary(entry), token: entry.token };
      if (!vault || vault.kind !== entry.vault.kind)
        throw new Error(`the runner token for ${url} is in the ${entry.vault.kind}`);
      const token = await vault.read(vaultRef(url), entry.vault.parts);
      if (!token.ok || !RUNNER_TOKEN.test(token.value))
        throw new Error(`could not read the runner token for ${url} from the ${vault.kind}`);
      return { ...summary(entry), token: token.value };
    },
    async put(credential) {
      if (!RUNNER_TOKEN.test(credential.token)) throw new Error("not a runner token");
      const entries = await read();
      const previous = entries.find((e) => e.url === credential.url);
      const previousParts = previous && "vault" in previous ? previous.vault.parts : 0;
      let entry: StoredEntry = credential;
      let secretStore = "file";
      if (vault) {
        const parts = await vault.write(vaultRef(credential.url), credential.token, previousParts);
        // Fall back to the private file when the keychain is locked or unavailable.
        if (parts.ok) {
          entry = { ...summary(credential), vault: { kind: vault.kind, parts: parts.value } };
          secretStore = vault.kind;
        }
      }
      await write([...entries.filter((e) => e.url !== credential.url), entry]);
      if (vault && secretStore === "file" && previousParts)
        await vault.remove(vaultRef(credential.url), previousParts);
      return { secretStore };
    },
    async delete(url) {
      const entries = await read();
      const entry = entries.find((e) => e.url === url);
      if (entry) await write(entries.filter((e) => e !== entry));
      if (vault) {
        const removed = await vault.remove(
          vaultRef(url),
          entry && "vault" in entry ? entry.vault.parts : 0,
        );
        return !!entry || (removed.ok && removed.value);
      }
      return !!entry;
    },
  };
}

/**
 * The store for this machine. On macOS the token goes to the login Keychain through the same
 * vault as `@agentrail/github-app`'s `platformCredentialStore`, with the 0600 file as fallback;
 * elsewhere it stays in the 0600 file.
 */
export function platformRunnerCredentialStore(
  options: { env?: NodeJS.ProcessEnv; platform?: string; home?: string; run?: CommandRunner } = {},
): RunnerCredentialStore {
  const platform = options.platform ?? process.platform;
  const path = defaultRunnerCredentialPath(options.env, platform, options.home);
  return fileRunnerCredentialStore({
    path,
    ...(platform === "darwin" && {
      vault: macosKeychainVault(options.run === undefined ? {} : { run: options.run }),
    }),
    skipModeChecks: platform === "win32",
  });
}

// ---- Hosted enrollment calls -------------------------------------------------------------

type FetchRequest = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface RunnerAuthIo {
  out: (text: string) => void;
  err: (text: string) => void;
  fetch?: FetchRequest;
  signal?: AbortSignal;
  credentials: RunnerCredentialStore;
  /** Waits between device polls. Default: a timer that stops on `signal`. */
  sleep?: (ms: number) => Promise<void>;
  /** Opens the approval page. Default: the platform's URL opener. */
  openBrowser?: (url: string) => Promise<void> | void;
  now?: () => number;
}

/** A refusal the person can act on; the message never quotes a token. */
export class RunnerAuthError extends Error {
  code: number;
  constructor(message: string, code = 1) {
    super(message);
    this.code = code;
  }
}

async function postJson(
  io: RunnerAuthIo,
  url: string,
  route: string,
  body: unknown,
  headers: Record<string, string> = {},
) {
  const timeout = AbortSignal.timeout(30_000);
  let res: Response;
  try {
    res = await (io.fetch ?? fetch)(`${url}/api/hosted/runner/${route}`, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: io.signal ? AbortSignal.any([io.signal, timeout]) : timeout,
    });
  } catch {
    if (io.signal?.aborted) throw new RunnerAuthError("canceled", 130);
    throw new RunnerAuthError(`could not reach ${url}`);
  }
  let data: Record<string, unknown> = {};
  try {
    const parsed: unknown = await res.json();
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
      data = parsed as Record<string, unknown>;
  } catch {}
  return { status: res.status, data };
}

function deliveredCredential(url: string, data: Record<string, unknown>) {
  const runner = data.runner as { id?: unknown; name?: unknown } | undefined;
  const { token, workspaceId, workspaceName } = data;
  if (
    typeof token !== "string" ||
    !RUNNER_TOKEN.test(token) ||
    typeof runner?.id !== "string" ||
    typeof workspaceId !== "string" ||
    typeof workspaceName !== "string"
  )
    throw new RunnerAuthError("the server returned an unexpected enrollment response");
  return {
    credential: { url, runnerId: runner.id, workspaceId, workspaceName, token },
    runnerName: typeof runner.name === "string" ? runner.name : runner.id,
  };
}

async function save(
  io: RunnerAuthIo,
  { credential, runnerName }: ReturnType<typeof deliveredCredential>,
  json: boolean | undefined,
) {
  const { secretStore } = await io.credentials.put(credential);
  const result = {
    ok: true,
    url: credential.url,
    runnerId: credential.runnerId,
    runnerName,
    workspaceId: credential.workspaceId,
    workspaceName: credential.workspaceName,
    credentialStore: io.credentials.location,
    secretStore,
  };
  io.out(
    json
      ? `${JSON.stringify(result, null, 2)}\n`
      : `Runner ${runnerName} connected to workspace ${credential.workspaceName} (${credential.url}).\n` +
          `Credential saved to ${io.credentials.location}.\nStart it with: factory runner run\n`,
  );
  return 0;
}

/** `factory runner enroll`: spends a single-use `sfe_` token for a saved `sfr_` credential. */
export async function enrollRunner(
  args: { url: string; token: string; name?: string; json?: boolean },
  io: RunnerAuthIo,
) {
  if (!ENROLL_TOKEN.test(args.token))
    throw new RunnerAuthError("--token expects a one-time sfe_ enrollment token", 2);
  const { status, data } = await postJson(io, args.url, "enroll", {
    token: args.token,
    ...(args.name && { name: args.name }),
  });
  if (status === 401)
    throw new RunnerAuthError(
      "the enrollment token is invalid, expired, or already used; create a new one in the workspace",
    );
  if (status === 429) throw new RunnerAuthError("too many enrollment attempts; try again later");
  if (status !== 200) throw new RunnerAuthError(`enrollment failed (HTTP ${status})`);
  return save(io, deliveredCredential(args.url, data), args.json);
}

function defaultSleep(signal?: AbortSignal) {
  return (ms: number) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) return reject(new RunnerAuthError("canceled", 130));
      const timer = setTimeout(done, ms);
      function done() {
        signal?.removeEventListener("abort", stop);
        resolve();
      }
      function stop() {
        clearTimeout(timer);
        reject(new RunnerAuthError("canceled", 130));
      }
      signal?.addEventListener("abort", stop, { once: true });
    });
}

/** Opens a URL with the platform's handler, detached; failures are ignored. */
export function openUrl(url: string, platform = process.platform) {
  const [command, args] =
    platform === "darwin"
      ? ["open", [url]]
      : platform === "win32"
        ? ["rundll32", ["url.dll,FileProtocolHandler", url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(command, args, { stdio: "ignore", detached: true });
    child.on("error", () => undefined);
    child.unref();
  } catch {}
}

/** `factory runner login`: browser device-code approval, then a saved `sfr_` credential. */
export async function loginRunner(
  args: { url: string; name?: string; noOpen?: boolean; json?: boolean },
  io: RunnerAuthIo,
) {
  const started = await postJson(io, args.url, "device/start", {
    ...(args.name && { name: args.name }),
    os: process.platform,
    arch: process.arch,
  });
  if (started.status === 429) throw new RunnerAuthError("too many login attempts; try again later");
  const { deviceCode, userCode, verificationUrl, expiresIn, interval } = started.data;
  if (
    started.status !== 200 ||
    typeof deviceCode !== "string" ||
    typeof userCode !== "string" ||
    !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(userCode) ||
    typeof verificationUrl !== "string"
  )
    throw new RunnerAuthError(`could not start a runner login (HTTP ${started.status})`);
  let approveUrl: URL;
  try {
    approveUrl = new URL(verificationUrl);
  } catch {
    throw new RunnerAuthError("the server returned an invalid approval URL");
  }
  // Only ever open a page on the origin the person chose.
  if (approveUrl.origin !== args.url)
    throw new RunnerAuthError("the server returned an approval URL on another origin");
  // Keep stdout for the JSON result; instructions go to stderr then.
  const say = args.json ? io.err : io.out;
  say(
    `To connect this runner, open ${approveUrl.href}\nand confirm the code ${userCode} in a workspace you maintain.\n`,
  );
  if (!args.noOpen) {
    try {
      await (io.openBrowser ?? ((url: string) => openUrl(url)))(approveUrl.href);
    } catch {}
  }
  const now = io.now ?? Date.now;
  const ttl = typeof expiresIn === "number" && expiresIn > 0 ? Math.min(expiresIn, 900) : 600;
  const deadline = now() + ttl * 1000;
  let wait =
    typeof interval === "number" && interval > 0
      ? Math.min(Math.max(interval, 1), 30) * 1000
      : 2000;
  const sleep = io.sleep ?? defaultSleep(io.signal);
  say("Waiting for approval…\n");
  while (now() < deadline) {
    await sleep(wait);
    const { status, data } = await postJson(io, args.url, "device/poll", { deviceCode });
    if (status === 202) continue;
    if (status === 200) return save(io, deliveredCredential(args.url, data), args.json);
    if (status === 429) {
      wait = Math.min(wait + 5000, 30_000);
      continue;
    }
    if (status === 404 || status === 410)
      throw new RunnerAuthError(
        "the login expired or was canceled; run factory runner login again",
      );
    throw new RunnerAuthError(`runner login failed (HTTP ${status})`);
  }
  throw new RunnerAuthError(
    "the login expired before it was approved; run factory runner login again",
  );
}

/** Picks the saved credential for `url`, or the only one saved. */
export async function savedCredential(
  store: RunnerCredentialStore,
  url: string | undefined,
): Promise<RunnerCredential | undefined> {
  if (url) return store.get(url);
  const saved = await store.list();
  if (saved.length > 1)
    throw new RunnerAuthError(
      `several runner credentials are saved; pass --url (${saved.map((c) => c.url).join(", ")})`,
      2,
    );
  return saved[0] && store.get(saved[0].url);
}

/** `factory runner logout`: revokes the runner on the server, best effort, and forgets it here. */
export async function logoutRunner(args: { url?: string; json?: boolean }, io: RunnerAuthIo) {
  const credential = await savedCredential(io.credentials, args.url);
  if (!credential) {
    throw new RunnerAuthError(
      args.url ? `no saved runner credential for ${args.url}` : "no saved runner credential",
    );
  }
  let revoked = false;
  try {
    const { status } = await postJson(
      io,
      credential.url,
      "logout",
      {},
      { authorization: `Bearer ${credential.token}` },
    );
    // 401: the server already forgot this runner.
    revoked = status === 200 || status === 401;
  } catch {}
  await io.credentials.delete(credential.url);
  const result = {
    ok: true,
    url: credential.url,
    runnerId: credential.runnerId,
    workspaceName: credential.workspaceName,
    revoked,
  };
  io.out(
    args.json
      ? `${JSON.stringify(result, null, 2)}\n`
      : `Logged out runner ${credential.runnerId} from ${credential.workspaceName} (${credential.url}).\n` +
          (revoked
            ? ""
            : "The server could not be reached; remove the runner in the workspace settings.\n"),
  );
  return 0;
}
