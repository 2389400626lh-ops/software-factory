import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { RunnerPrepareError } from "./failures.ts";
import { buildSpawnSpec, isWindows } from "./platform.ts";

export type SemverTuple = readonly [number, number, number];

export interface ResolveNodeEnvOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
  spawn?: typeof spawnSync;
  exists?: (path: string) => boolean;
  readdir?: (path: string) => string[];
  readText?: (path: string) => Promise<string | null>;
}

export interface ResolvedNodeEnv {
  env: NodeJS.ProcessEnv;
  binDir: string;
  version: SemverTuple;
  required: SemverTuple;
}

export function parseSemver(raw: string): SemverTuple | null {
  const match = /^\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(raw);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = match[2] ? Number(match[2]) : 0;
  const patch = match[3] ? Number(match[3]) : 0;
  if (![major, minor, patch].every((n) => Number.isSafeInteger(n) && n >= 0)) return null;
  return [major, minor, patch];
}

export function compareSemver(a: SemverTuple, b: SemverTuple): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  if (a[1] !== b[1]) return a[1] - b[1];
  return a[2] - b[2];
}

export function formatSemver(v: SemverTuple): string {
  return `${v[0]}.${v[1]}.${v[2]}`;
}

function minFromRangeBranch(branch: string): SemverTuple | null {
  let min: SemverTuple | null = null;
  // Match lower-bound comparators (>=, >, ^, ~) or bare version specs (22, 22.x, 22.12.0).
  const tokens = branch
    .replace(/([<>^~=]+)\s+/g, "$1")
    .split(/\s+/)
    .filter(Boolean);
  for (const token of tokens) {
    if (token.startsWith("<")) continue;
    const stripped = token.replace(/^(?:>=|>|\^|~|=)/, "").replace(/\.[xX*]/g, ".0");
    const parsed = parseSemver(stripped);
    if (!parsed) continue;
    const floor: SemverTuple =
      token.startsWith(">") && !token.startsWith(">=")
        ? [parsed[0], parsed[1], parsed[2] + 1]
        : parsed;
    if (!min || compareSemver(floor, min) > 0) min = floor;
  }
  return min;
}

function minFromNodeRange(range: string): SemverTuple | null {
  let lowestBranch: SemverTuple | null = null;
  for (const branch of range.split("||")) {
    const branchMin = minFromRangeBranch(branch);
    if (!branchMin) continue;
    if (!lowestBranch || compareSemver(branchMin, lowestBranch) < 0) {
      lowestBranch = branchMin;
    }
  }
  return lowestBranch;
}

function minFromPackageManager(field: unknown): SemverTuple | null {
  if (typeof field !== "string") return null;
  const pnpm = /^pnpm@(\d+)/.exec(field);
  if (pnpm) {
    const major = Number(pnpm[1]);
    if (major >= 11) return [22, 13, 0];
    if (major === 10) return [18, 12, 0];
  }
  const yarn = /^yarn@(\d+)/.exec(field);
  if (yarn && Number(yarn[1]) >= 4) return [18, 12, 0];
  return null;
}

export function minimumNodeVersion(
  pkg: { engines?: { node?: unknown }; packageManager?: unknown },
  rcVersion?: string | null,
): SemverTuple | null {
  const candidates: SemverTuple[] = [];
  if (typeof pkg.engines?.node === "string") {
    const fromEngines = minFromNodeRange(pkg.engines.node);
    if (fromEngines) candidates.push(fromEngines);
  }
  if (rcVersion) {
    const fromRc = parseSemver(rcVersion.trim());
    if (fromRc) candidates.push(fromRc);
  }
  const fromPm = minFromPackageManager(pkg.packageManager);
  if (fromPm) candidates.push(fromPm);
  if (candidates.length === 0) return null;
  return candidates.reduce((best, cur) => (compareSemver(cur, best) > 0 ? cur : best));
}

function probeNodeVersion(
  executable: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  spawn: typeof spawnSync,
  exists: (path: string) => boolean,
): SemverTuple | null {
  const spec = buildSpawnSpec(executable, ["-v"], { platform, env, exists });
  const result = spawn(spec.command, spec.args, {
    encoding: "utf8",
    timeout: 3000,
    windowsHide: true,
    env,
    ...(spec.viaShell ? { windowsVerbatimArguments: true } : {}),
  });
  if (result.status !== 0 || typeof result.stdout !== "string") return null;
  return parseSemver(result.stdout.trim());
}

function safeReaddir(dir: string, readdir: (path: string) => string[]): string[] {
  try {
    return readdir(dir);
  } catch {
    return [];
  }
}

function candidateBinDirs(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  home: string,
  readdir: (path: string) => string[],
  exists: (path: string) => boolean,
): Array<{ binDir: string; version: SemverTuple }> {
  const found: Array<{ binDir: string; version: SemverTuple }> = [];
  const win = isWindows(platform);
  const nodeExe = win ? "node.exe" : "node";

  const scanVersionRoot = (root: string, suffix: string[]) => {
    for (const entry of safeReaddir(root, readdir)) {
      const version = parseSemver(entry);
      if (!version) continue;
      const binDir = join(root, entry, ...suffix);
      if (exists(join(binDir, nodeExe))) found.push({ binDir, version });
    }
  };

  if (win) {
    if (env.NVM_HOME) scanVersionRoot(env.NVM_HOME, []);
    const fnmDir = env.FNM_DIR ?? (env.APPDATA ? join(env.APPDATA, "fnm") : "");
    if (fnmDir) scanVersionRoot(join(fnmDir, "node-versions"), ["installation"]);
    const voltaHome = env.VOLTA_HOME ?? (env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "Volta") : "");
    if (voltaHome) scanVersionRoot(join(voltaHome, "tools", "image", "node"), []);
    return found;
  }

  const nvmDirs = new Set([env.NVM_DIR, join(home, ".nvm")].filter((v): v is string => Boolean(v)));
  for (const nvmDir of nvmDirs) scanVersionRoot(join(nvmDir, "versions", "node"), ["bin"]);

  const fnmDirs = new Set(
    [
      env.FNM_DIR,
      join(home, ".local", "share", "fnm"),
      join(home, "Library", "Application Support", "fnm"),
    ].filter((v): v is string => Boolean(v)),
  );
  for (const fnmDir of fnmDirs) {
    scanVersionRoot(join(fnmDir, "node-versions"), ["installation", "bin"]);
  }

  const voltaDirs = new Set(
    [env.VOLTA_HOME, join(home, ".volta")].filter((v): v is string => Boolean(v)),
  );
  for (const voltaDir of voltaDirs) {
    scanVersionRoot(join(voltaDir, "tools", "image", "node"), ["bin"]);
  }

  const asdfDirs = new Set(
    [env.ASDF_DATA_DIR, join(home, ".asdf")].filter((v): v is string => Boolean(v)),
  );
  for (const asdfDir of asdfDirs) {
    scanVersionRoot(join(asdfDir, "installs", "nodejs"), ["bin"]);
  }

  scanVersionRoot(join(home, ".local", "share", "mise", "installs", "node"), ["bin"]);

  for (const brewRoot of ["/opt/homebrew/opt", "/usr/local/opt"]) {
    for (const entry of safeReaddir(brewRoot, readdir)) {
      const match = /^node@(\d+)$/.exec(entry);
      if (!match) continue;
      const binDir = join(brewRoot, entry, "bin");
      const major = Number(match[1]);
      if (Number.isSafeInteger(major) && exists(join(binDir, nodeExe))) {
        found.push({ binDir, version: [major, 0, 0] });
      }
    }
  }
  return found;
}

async function readRcVersion(
  cwd: string,
  readText: (path: string) => Promise<string | null>,
): Promise<string | null> {
  for (const file of [".nvmrc", ".node-version"]) {
    const content = await readText(join(cwd, file));
    if (content?.trim()) return content.trim();
  }
  return null;
}

/**
 * Checks whether the host's active `node` satisfies a repository's minimum Node.js requirement
 * (`engines.node`, `.nvmrc`, `.node-version`, or `packageManager`). If not, resolves a compatible
 * locally installed Node.js binary (nvm/fnm/volta/asdf/mise/homebrew) and returns an environment
 * with its `bin` directory prepended to `PATH`. Throws `runtime_mismatch` if none is available.
 */
export async function resolveHostNodeEnv(
  cwd: string,
  pkg: { engines?: { node?: unknown }; packageManager?: unknown },
  options: ResolveNodeEnvOptions = {},
): Promise<ResolvedNodeEnv | undefined> {
  const readText =
    options.readText ??
    (async (path: string) =>
      readFile(path, "utf8").catch((err: NodeJS.ErrnoException) =>
        err.code === "ENOENT" ? null : Promise.reject(err),
      ));
  const rcVersion = await readRcVersion(cwd, readText);
  const required = minimumNodeVersion(pkg, rcVersion);
  if (!required) return undefined;

  const platform = options.platform ?? process.platform;
  const rawEnv = options.env ?? process.env;
  const effectiveEnv: NodeJS.ProcessEnv =
    rawEnv.PATH || rawEnv.Path || rawEnv.path ? rawEnv : { ...process.env, ...rawEnv };
  const spawn = options.spawn ?? spawnSync;
  const exists = options.exists ?? existsSync;
  const readdir = options.readdir ?? ((dir: string) => readdirSync(dir));
  const home = options.home ?? effectiveEnv.HOME ?? homedir();

  const current = probeNodeVersion("node", platform, effectiveEnv, spawn, exists);
  if (current && compareSemver(current, required) >= 0) return undefined;

  const candidates = candidateBinDirs(platform, effectiveEnv, home, readdir, exists)
    .filter((c) => compareSemver(c.version, required) >= 0)
    .sort((a, b) => compareSemver(b.version, a.version));

  const best = candidates[0];
  if (!best) {
    throw new RunnerPrepareError(
      "runtime_mismatch",
      `Repository requires Node.js >=${formatSemver(required)}, active node is ${current ? `v${formatSemver(current)}` : "not found"}, and no compatible local installation was found.`,
    );
  }

  const pathKey = isWindows(platform)
    ? (Object.keys(effectiveEnv).find((k) => k.toLowerCase() === "path") ?? "PATH")
    : "PATH";
  const currentPath = effectiveEnv[pathKey] ?? "";
  const sep = isWindows(platform) ? ";" : delimiter;
  const nextPath = currentPath ? `${best.binDir}${sep}${currentPath}` : best.binDir;

  return {
    env: { ...effectiveEnv, [pathKey]: nextPath },
    binDir: best.binDir,
    version: best.version,
    required,
  };
}
