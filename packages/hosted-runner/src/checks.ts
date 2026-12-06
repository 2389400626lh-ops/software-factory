import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunnerPrepareError } from "./failures.ts";
import { toDockerHostPath } from "./platform.ts";
import { resolveHostNodeEnv } from "./runtime-env.ts";
import type {
  CheckScriptRunner,
  Exec,
  IsolationMode,
  RunnerCapabilities,
  RunnerCheckMode,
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
  baselineTolerance?: boolean;
}

export function isScriptExitFailure(error: unknown): boolean {
  if (!error || error instanceof RunnerPrepareError || !(error instanceof Error)) return false;
  const code = (error as { exitCode?: unknown }).exitCode;
  if (typeof code === "number" && Number.isInteger(code) && code >= 1 && code <= 125) return true;
  return /failed \(([1-9]\d?|1[01]\d|12[0-5])\):/.test(error.message);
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
      await symlink(modules, join(baseDir, "node_modules"), "dir");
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
): Promise<{ baselineFailure: boolean }> {
  try {
    await exec(manager, ["run", script], cwd, signal, undefined, undefined, checkEnv);
    return { baselineFailure: false };
  } catch (error) {
    if (
      !signal.aborted &&
      allowBaseline &&
      isScriptExitFailure(error) &&
      (await baseAlsoFails(exec, cwd, modules, hasModules, manager, script, signal, checkEnv))
    ) {
      return { baselineFailure: true };
    }
    throw error;
  }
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
) {
  const evidence = {
    protected_paths: "Checked changed paths for protected configuration.",
    secret_scan: "Scanned the patch for credential patterns.",
    tests: "No test script declared.",
    typecheck: "No typecheck script declared.",
    lint: "No lint script declared.",
  };
  if (checks === "skip") {
    const note = "Skipped by operator (--skip-checks).";
    Object.assign(evidence, { tests: note, typecheck: note, lint: note });
    return evidence;
  }
  const manifest = join(cwd, "package.json");
  const info = await lstatIfPresent(manifest);
  if (!info) return evidence;
  if (!info.isFile()) throw new Error("Invalid package manifest");

  const pkg = JSON.parse(await readFile(manifest, "utf8"));
  const scripts = pkg.scripts ?? {};
  const manager = await packageManager(cwd, pkg.packageManager);
  const modules = join(repo, "node_modules");
  const hasModules = Boolean((await lstatIfPresent(modules))?.isDirectory());
  const platform = options.platform ?? process.platform;
  const os = caps.os ?? platform;
  const isolation = options.isolation ?? "docker";
  const manifestChanged = changed.some((path) => {
    const file = path.split("/").at(-1);
    return file === "package.json" || lockfiles.some(([lock]) => file === lock);
  });
  const commands = scripts.check
    ? ["check"]
    : ["test", "typecheck", "lint"].filter((k) => scripts[k]);
  if (commands.length === 0) return evidence;

  const allowBaseline = options.baselineTolerance !== false && !manifestChanged;

  if (isolation === "preisolated") {
    const nodeRuntime = await resolveHostNodeEnv(cwd, pkg, {
      platform,
      ...(options.env ? { env: options.env } : {}),
    });
    for (const script of commands) {
      if (hasModules && !(await lstatIfPresent(join(cwd, "node_modules")))) {
        await symlink(modules, join(cwd, "node_modules"), "dir");
      }
      const { baselineFailure } = await runHostScript(
        exec,
        cwd,
        modules,
        hasModules,
        manager,
        script,
        signal,
        nodeRuntime?.env,
        allowBaseline,
      );
      const note = baselineFailure
        ? `${manager} run ${script} failed on proposed changes and also fails on the unmodified base commit (pre-existing baseline failure; pre-isolated sandbox).`
        : `${manager} run ${script} exited successfully (pre-isolated sandbox).`;
      if (script === "check") Object.assign(evidence, { tests: note, typecheck: note, lint: note });
      else if (script === "test") evidence.tests = note;
      else if (script === "lint" || script === "typecheck") evidence[script] = note;
    }
    return evidence;
  }

  if (isolation === "native") {
    if (!options.runNativeCheck) {
      throw new RunnerPrepareError(
        "checks_failed",
        "Native isolation requires a host driver; use --isolation docker or --isolation preisolated",
      );
    }
    for (const script of commands) {
      const customNote = await options.runNativeCheck(script, {
        repo,
        cwd,
        exec,
        signal,
        platform,
        manager,
      });
      const note = customNote ?? `${manager} run ${script} exited successfully (native isolation).`;
      if (script === "check") Object.assign(evidence, { tests: note, typecheck: note, lint: note });
      else if (script === "test") evidence.tests = note;
      else if (script === "lint" || script === "typecheck") evidence[script] = note;
    }
    return evidence;
  }

  const host =
    checks === "host" ||
    ((checks ?? "auto") === "auto" && os === "darwin" && hasModules && !manifestChanged);
  let image = "";
  let checkEnv: NodeJS.ProcessEnv | undefined;
  if (host) {
    const nodeRuntime = await resolveHostNodeEnv(cwd, pkg, {
      platform,
      ...(options.env ? { env: options.env } : {}),
    });
    checkEnv = nodeRuntime?.env;
  } else {
    if (!caps.docker) throw new RunnerPrepareError("docker_required");
    image = await checkImage(exec, cwd, signal, manager, pkg.packageManager);
  }
  for (const script of commands) {
    let baselineFailure = false;
    if (host) {
      if (hasModules && !(await lstatIfPresent(join(cwd, "node_modules"))))
        await symlink(modules, join(cwd, "node_modules"), "dir");
      ({ baselineFailure } = await runHostScript(
        exec,
        cwd,
        modules,
        hasModules,
        manager,
        script,
        signal,
        checkEnv,
        allowBaseline,
      ));
    } else {
      await dockerCheck(
        exec,
        repo,
        cwd,
        script,
        signal,
        manager,
        image,
        os === "linux" && hasModules,
        platform,
      );
    }
    const note = baselineFailure
      ? `${manager} run ${script} failed on proposed changes and also fails on the unmodified base commit (pre-existing baseline failure; host check).`
      : `${manager} run ${script} exited successfully${host ? " (host check)" : ""}.`;
    if (script === "check") Object.assign(evidence, { tests: note, typecheck: note, lint: note });
    else if (script === "test") evidence.tests = note;
    else if (script === "lint" || script === "typecheck") evidence[script] = note;
  }
  return evidence;
}
