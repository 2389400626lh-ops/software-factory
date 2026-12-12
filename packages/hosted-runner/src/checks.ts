import { randomUUID } from "node:crypto";
import { cp, lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunnerPrepareError } from "./failures.ts";
import { toDockerHostPath } from "./platform.ts";
import { resolveHostNodeEnv } from "./runtime-env.ts";
import type {
  Change,
  CheckScriptRunner,
  Exec,
  IsolationMode,
  RunnerCapabilities,
  RunnerCheckMode,
  RunnerGate,
} from "./types.ts";

const lockfiles = [
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["package-lock.json", "npm"],
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
] as const;

export async function lstatIfPresent(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  });
}

async function packageManager(cwd: string, field: unknown) {
  const manager = typeof field === "string" && /^(pnpm|yarn|npm|bun)(?:@|$)/.exec(field)?.[1];
  if (manager) return manager;
  for (const [file, name] of lockfiles) if (await lstatIfPresent(join(cwd, file))) return name;
  return "bun";
}

async function checkImage(
  exec: Exec,
  cwd: string,
  signal: AbortSignal,
  manager: string,
  field: unknown,
) {
  if (manager === "bun") return "oven/bun:1.4.5";
  if (manager === "npm") return "node:24-alpine";
  // Prepare Corepack without a repository build context. The subsequent check has no network.
  const release =
    typeof field === "string" &&
    /^(?:pnpm|yarn)@(\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?(?:\+sha(?:224|256|384|512)\.[0-9a-f]+)?)$/.exec(
      field,
    )?.[1];
  const version = release || (manager === "pnpm" ? "10" : "1.22.22");
  const dockerfile = [
    "FROM node:24-alpine",
    `RUN corepack enable && corepack install -g ${manager}@${version}`,
    "ENV COREPACK_ENABLE_NETWORK=0 COREPACK_ENABLE_PROJECT_SPEC=0",
  ].join("\n");
  return (await exec("docker", ["build", "--quiet", "-"], cwd, signal, dockerfile)).trim();
}

async function dockerCheck(
  exec: Exec,
  repo: string,
  cwd: string,
  script: string,
  signal: AbortSignal,
  manager: string,
  image: string,
  mountModules: boolean,
  platform: NodeJS.Platform,
) {
  const container = `sf-p3-h06-${randomUUID()}`;
  const args = [
    "run",
    "--rm",
    "--name",
    container,
    "--network",
    "none",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    "256",
    "--memory",
    "2g",
    "-v",
    `${toDockerHostPath(cwd, platform)}:/repo:ro`,
    "-w",
    "/repo",
  ];
  if (mountModules) {
    args.push(
      "-v",
      `${toDockerHostPath(join(repo, "node_modules"), platform)}:/repo/node_modules:ro`,
    );
  }
  // Copy into the disposable container so tests can create build output.
  try {
    await exec(
      "docker",
      [
        ...args,
        image,
        "sh",
        "-ec",
        `cp -a /repo /tmp/check && cd /tmp/check && exec ${manager} run "$1"`,
        "check",
        script,
      ],
      cwd,
      signal,
    );
  } finally {
    if (signal.aborted)
      await exec("docker", ["rm", "-f", container], cwd, AbortSignal.timeout(5000)).catch(() => {});
  }
}

export interface VerifyScriptsOptions {
  isolation?: IsolationMode;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  runNativeCheck?: CheckScriptRunner;
  /** Accept a failure the unmodified base commit shares. Off unless set to true. */
  baselineTolerance?: boolean;
  /** The base commit changed a manifest or lockfile relative to the operator's checkout. */
  baseManifestChanged?: boolean;
}

export type CheckMode = "host" | "preisolated" | "docker" | "native";

/** A repository check script ran to completion and exited non-zero. */
export class CheckScriptError extends Error {
  readonly script: string;
  readonly mode: CheckMode;
  readonly exitCode: number | undefined;
  /** Redacted tail of the script's stdout and stderr. */
  readonly output: string;
  constructor(script: string, mode: CheckMode, cause: Error) {
    super(cause.message);
    this.name = "CheckScriptError";
    this.script = script;
    this.mode = mode;
    this.exitCode = scriptExitCode(cause);
    const output = (cause as { output?: unknown }).output;
    this.output = typeof output === "string" ? output : "";
  }
}

export function isManifestPath(path: string): boolean {
  const file = path.split("/").at(-1);
  return file === "package.json" || lockfiles.some(([lock]) => file === lock);
}

function scriptExitCode(error: unknown): number | undefined {
  if (!(error instanceof Error) || error instanceof RunnerPrepareError) return undefined;
  const code = (error as { exitCode?: unknown }).exitCode;
  if (typeof code === "number" && Number.isInteger(code)) return code;
  const match = /^\S+ failed \((\d{1,3})\):/.exec(error.message);
  return match ? Number(match[1]) : undefined;
}

/**
 * True when a script exited with an ordinary failure code. 126/127 mean the command could not
 * run, 128+ means a signal killed it, and `docker run` reserves 125 for its own errors.
 */
export function isScriptExitFailure(error: unknown, mode?: CheckMode): boolean {
  const code = scriptExitCode(error);
  if (code === undefined || code < 1) return false;
  return code <= (mode === "docker" ? 124 : 125);
}

function asCheckFailure(error: unknown, script: string, mode: CheckMode): unknown {
  return error instanceof Error && isScriptExitFailure(error, mode)
    ? new CheckScriptError(script, mode, error)
    : error;
}

function gatesFor(script: string): RunnerGate[] {
  if (script === "check") return ["tests", "typecheck", "lint"];
  if (script === "test") return ["tests"];
  if (script === "lint" || script === "typecheck") return [script];
  return [];
}

// Direct checks are only permitted inside an explicitly pre-isolated environment.
// Give each checkout its own writable dependencies, including the baseline comparison.
async function copyDependencies(modules: string, cwd: string) {
  await cp(modules, join(cwd, "node_modules"), { recursive: true, verbatimSymlinks: true });
}

async function baseAlsoFails(
  exec: Exec,
  cwd: string,
  modules: string,
  hasModules: boolean,
  manager: string,
  script: string,
  signal: AbortSignal,
  checkEnv: NodeJS.ProcessEnv | undefined,
): Promise<boolean> {
  let baseTmp: string | undefined;
  try {
    const headSha = (await exec("git", ["rev-parse", "--verify", "HEAD"], cwd, signal)).trim();
    if (!/^[0-9a-f]{40,64}$/i.test(headSha)) return false;
    baseTmp = await mkdtemp(join(tmpdir(), "sf-local-runner-base-"));
    const baseDir = join(baseTmp, "repo");
    await exec(
      "git",
      [
        "clone",
        "--local",
        "--no-hardlinks",
        "--no-checkout",
        "-c",
        "core.autocrlf=false",
        "--",
        cwd,
        baseDir,
      ],
      baseTmp,
      signal,
    );
    await exec("git", ["fetch", "--no-tags", "--", cwd, headSha], baseDir, signal);
    await exec("git", ["checkout", "--detach", "FETCH_HEAD"], baseDir, signal);
    if (hasModules && !(await lstatIfPresent(join(baseDir, "node_modules")))) {
      await copyDependencies(modules, baseDir);
    }
    try {
      await exec(manager, ["run", script], baseDir, signal, undefined, undefined, checkEnv);
      return false;
    } catch (baseError) {
      return !signal.aborted && isScriptExitFailure(baseError);
    }
  } catch {
    return false;
  } finally {
    if (baseTmp) await rm(baseTmp, { recursive: true, force: true });
  }
}

async function runHostScript(
  exec: Exec,
  cwd: string,
  modules: string,
  hasModules: boolean,
  manager: string,
  script: string,
  signal: AbortSignal,
  checkEnv: NodeJS.ProcessEnv | undefined,
  allowBaseline: boolean,
  mode: CheckMode,
): Promise<{ baselineFailure: boolean }> {
  try {
    await exec(manager, ["run", script], cwd, signal, undefined, undefined, checkEnv);
    return { baselineFailure: false };
  } catch (error) {
    if (signal.aborted || !isScriptExitFailure(error, mode)) throw error;
    if (
      allowBaseline &&
      (await baseAlsoFails(exec, cwd, modules, hasModules, manager, script, signal, checkEnv))
    ) {
      return { baselineFailure: true };
    }
    throw asCheckFailure(error, script, mode);
  }
}

export interface CheckResults {
  results: NonNullable<Change["results"]>;
  evidence: Record<RunnerGate, string>;
  /** Gates whose script failed on both the change and the unmodified base commit. */
  baselineFailures: RunnerGate[];
}

export async function verifyScripts(
  exec: Exec,
  repo: string,
  cwd: string,
  signal: AbortSignal,
  caps: RunnerCapabilities,
  changed: string[],
  checks: RunnerCheckMode | undefined,
  options: VerifyScriptsOptions = {},
): Promise<Record<RunnerGate, string>> {
  return (await runChecks(exec, repo, cwd, signal, caps, changed, checks, options)).evidence;
}

export async function runChecks(
  exec: Exec,
  repo: string,
  cwd: string,
  signal: AbortSignal,
  caps: RunnerCapabilities,
  changed: string[],
  checks: RunnerCheckMode | undefined,
  options: VerifyScriptsOptions = {},
): Promise<CheckResults> {
  const evidence: Record<RunnerGate, string> = {
    protected_paths: "Checked changed paths for protected configuration.",
    secret_scan: "Scanned the patch for credential patterns.",
    tests: "No test script declared.",
    typecheck: "No typecheck script declared.",
    lint: "No lint script declared.",
  };
  const baselineFailures: RunnerGate[] = [];
  const results: CheckResults["results"] = {
    protected_paths: "pass",
    secret_scan: "pass",
    tests: "skipped",
    typecheck: "skipped",
    lint: "skipped",
  };
  const done = () => ({ evidence, results, baselineFailures });
  const record = (script: string, note: string, baselineFailure = false) => {
    for (const gate of gatesFor(script)) {
      evidence[gate] = note;
      results[gate] = baselineFailure ? "inconclusive" : "pass";
      if (baselineFailure && !baselineFailures.includes(gate)) baselineFailures.push(gate);
    }
  };
  if (checks === "skip") {
    const note = "Skipped by operator (--skip-checks).";
    Object.assign(evidence, { tests: note, typecheck: note, lint: note });
    return done();
  }
  const manifest = join(cwd, "package.json");
  const info = await lstatIfPresent(manifest);
  if (!info) return done();
  if (!info.isFile()) throw new Error("Invalid package manifest");

  const pkg = JSON.parse(await readFile(manifest, "utf8"));
  const scripts = pkg.scripts ?? {};
  const manager = await packageManager(cwd, pkg.packageManager);
  const modules = join(repo, "node_modules");
  const hasModules = Boolean((await lstatIfPresent(modules))?.isDirectory());
  const platform = options.platform ?? process.platform;
  const os = caps.os ?? platform;
  const isolation = options.isolation ?? "docker";
  if (checks === "host" && isolation !== "preisolated") {
    throw new RunnerPrepareError(
      "checks_failed",
      "Direct host checks require --isolation preisolated in a disposable environment.",
    );
  }
  if (checks === "docker" && isolation !== "docker") {
    throw new RunnerPrepareError("checks_failed", "Docker checks require --isolation docker.");
  }
  const manifestChanged = options.baseManifestChanged === true || changed.some(isManifestPath);
  const commands = scripts.check
    ? ["check"]
    : ["test", "typecheck", "lint"].filter((k) => scripts[k]);
  if (commands.length === 0) return done();

  // Stale or changed dependencies make base and change fail alike, so never tolerate then.
  const allowBaseline = options.baselineTolerance === true && !manifestChanged;
  const baselineNote = (script: string, where: string) =>
    `${manager} run ${script} failed on proposed changes and also fails on the unmodified base commit (pre-existing baseline failure; ${where}). Recorded as inconclusive.`;

  if (isolation === "preisolated") {
    const nodeRuntime = await resolveHostNodeEnv(cwd, pkg, {
      platform,
      ...(options.env ? { env: options.env } : {}),
    });
    // Repository scripts have no use for enrollment credentials, runner tokens or model keys.
    const source = nodeRuntime?.env ?? options.env ?? process.env;
    const checkEnv = Object.fromEntries(
      Object.entries(source).filter(([key]) =>
        /^(path|pathext|systemroot|windir|comspec|tmp|temp|tmpdir|lang|lc_all|tz|ci)$/i.test(key),
      ),
    );
    for (const script of commands) {
      if (hasModules && !(await lstatIfPresent(join(cwd, "node_modules")))) {
        await copyDependencies(modules, cwd);
      }
      const { baselineFailure } = await runHostScript(
        exec,
        cwd,
        modules,
        hasModules,
        manager,
        script,
        signal,
        checkEnv,
        allowBaseline,
        "preisolated",
      );
      record(
        script,
        baselineFailure
          ? baselineNote(script, "pre-isolated sandbox")
          : `${manager} run ${script} exited successfully (pre-isolated sandbox).`,
        baselineFailure,
      );
    }
    return done();
  }

  if (isolation === "native") {
    const runNativeCheck = options.runNativeCheck;
    if (!runNativeCheck) {
      throw new RunnerPrepareError(
        "checks_failed",
        "Native isolation requires a host driver; use --isolation docker or --isolation preisolated",
      );
    }
    for (const script of commands) {
      const customNote = await runNativeCheck(script, {
        repo,
        cwd,
        exec,
        signal,
        platform,
        manager,
      }).catch((error: unknown) => {
        throw asCheckFailure(error, script, "native");
      });
      record(
        script,
        customNote ?? `${manager} run ${script} exited successfully (native isolation).`,
      );
    }
    return done();
  }

  if (!caps.docker) throw new RunnerPrepareError("docker_required");
  const image = await checkImage(exec, cwd, signal, manager, pkg.packageManager);
  for (const script of commands) {
    await dockerCheck(
      exec,
      repo,
      cwd,
      script,
      signal,
      manager,
      image,
      os === "linux" && hasModules && !manifestChanged,
      platform,
    ).catch((error: unknown) => {
      throw asCheckFailure(error, script, "docker");
    });
    record(script, `${manager} run ${script} exited successfully.`);
  }
  return done();
}
