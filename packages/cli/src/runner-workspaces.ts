import { lstat, mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, posix, resolve, win32 } from "node:path";
import { type Exec, execute, extractRepoPath } from "@agentrail/hosted-runner";

export function resolveWorkspaceDir(
  override: string | undefined,
  env: NodeJS.ProcessEnv,
  cwd: string,
  platform = process.platform,
  home = homedir(),
): string {
  const path = platform === "win32" ? win32 : posix;
  const configured = override || env.FACTORY_WORKSPACE_DIR;
  if (configured) return path.resolve(cwd, configured);
  return platform === "win32"
    ? path.join(env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "Agentrail", "workspaces")
    : path.join(home, ".agentrail", "workspaces");
}

function validSegment(segment: string): boolean {
  return (
    /^[A-Za-z0-9._-]{1,100}$/.test(segment) &&
    !/[.\s]$/.test(segment) &&
    !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(segment)
  );
}

export function resolveWorkspaceRepoDir(workspaceDir: string, repoFullName: string): string {
  const parts = repoFullName.split("/");
  if (parts.length !== 2 || !parts.every(validSegment)) {
    throw new Error("Expected a cacheable owner/repo name");
  }
  return resolve(workspaceDir, ...parts);
}

async function statIfPresent(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

async function isCacheDirectory(path: string): Promise<boolean> {
  const entry = await statIfPresent(path);
  if (!entry) return false;
  if (!entry.isDirectory()) throw new Error("Workspace cache entry must be a directory");
  return true;
}

async function isCheckout(path: string): Promise<boolean> {
  return (await isCacheDirectory(path)) && isCacheDirectory(join(path, ".git"));
}

function validateRemote(remote: string, repoFullName: string): void {
  let url: URL;
  try {
    url = new URL(remote);
  } catch {
    throw new Error("Workspace remote must be an HTTPS or SSH URL");
  }
  if (
    !url.hostname ||
    url.password ||
    url.search ||
    url.hash ||
    !((url.protocol === "https:" && !url.username) || url.protocol === "ssh:") ||
    extractRepoPath(url.pathname).toLowerCase() !== repoFullName.toLowerCase()
  ) {
    throw new Error("Workspace remote must be an HTTPS or SSH URL for the claimed repository");
  }
}

/** Find a cached clone or stage a new clone before publishing it at the cache path. */
export async function ensureWorkspaceRepo(
  workspaceDir: string,
  repoFullName: string,
  { remoteUrl, exec = execute, signal }: { remoteUrl?: string; exec?: Exec; signal: AbortSignal },
): Promise<string | undefined> {
  signal.throwIfAborted();
  const dir = resolveWorkspaceRepoDir(workspaceDir, repoFullName);
  const ownerDir = dirname(dir);
  if (
    (await isCacheDirectory(workspaceDir)) &&
    (await isCacheDirectory(ownerDir)) &&
    (await isCheckout(dir))
  ) {
    if (remoteUrl) {
      validateRemote(remoteUrl, repoFullName);
      // Best-effort refresh so cached clones track newly pushed commits on origin. Never
      // prompt for credentials: a prompt would block the claim until the timeout.
      await exec("git", ["fetch", "--prune", "origin"], dir, signal, undefined, undefined, {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
      }).catch(() => {});
    }
    return dir;
  }
  if (!remoteUrl) return undefined;
  validateRemote(remoteUrl, repoFullName);
  await mkdir(ownerDir, { recursive: true });
  await isCacheDirectory(workspaceDir);
  await isCacheDirectory(ownerDir);
  const staging = await mkdtemp(join(ownerDir, ".clone-"));
  try {
    const checkout = join(staging, "repo");
    await exec("git", ["clone", "--", remoteUrl, checkout], staging, signal);
    signal.throwIfAborted();
    try {
      await rename(checkout, dir);
    } catch (error) {
      if (!(await isCheckout(dir))) throw error;
    }
    return dir;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function countWorkspaceRepos(workspaceDir: string): Promise<number> {
  if (!(await isCacheDirectory(workspaceDir))) return 0;
  let count = 0;
  for (const owner of await readdir(workspaceDir, { withFileTypes: true })) {
    if (!owner.isDirectory() || !validSegment(owner.name)) continue;
    const ownerDir = join(workspaceDir, owner.name);
    for (const repo of await readdir(ownerDir, { withFileTypes: true })) {
      if (!repo.isDirectory() || !validSegment(repo.name)) continue;
      if ((await statIfPresent(join(ownerDir, repo.name, ".git")))?.isDirectory()) count++;
    }
  }
  return count;
}
