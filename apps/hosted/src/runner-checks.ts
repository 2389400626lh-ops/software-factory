import { randomUUID } from "node:crypto";
import { lstat, readFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import type { RunnerCapabilities } from "./model.ts";
import { RunnerPrepareError } from "./runner-failures.ts";
import type { Exec, RunnerOptions } from "./runner-prepare.ts";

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
    `${cwd}:/repo:ro`,
    "-w",
    "/repo",
  ];
  if (mountModules) args.push("-v", `${join(repo, "node_modules")}:/repo/node_modules:ro`);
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

export async function verifyScripts(
  exec: Exec,
  repo: string,
  cwd: string,
  signal: AbortSignal,
  caps: RunnerCapabilities,
  changed: string[],
  checks: RunnerOptions["checks"],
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
  if (info) {
    if (!info.isFile()) throw Error("Invalid package manifest");
    const pkg = JSON.parse(await readFile(manifest, "utf8"));
    const scripts = pkg.scripts ?? {};
    const manager = await packageManager(cwd, pkg.packageManager);
    const modules = join(repo, "node_modules");
    const hasModules = (await lstatIfPresent(modules))?.isDirectory();
    const os = caps.os ?? process.platform;
    const manifestChanged = changed.some((path) => {
      const file = path.split("/").at(-1);
      return file === "package.json" || lockfiles.some(([lock]) => file === lock);
    });
    const host =
      checks === "host" ||
      ((checks ?? "auto") === "auto" && os === "darwin" && hasModules && !manifestChanged);
    const commands = scripts.check
      ? ["check"]
      : ["test", "typecheck", "lint"].filter((k) => scripts[k]);
    let image = "";
    if (commands.length && !host) {
      if (!caps.docker) throw new RunnerPrepareError("docker_required");
      image = await checkImage(exec, cwd, signal, manager, pkg.packageManager);
    }
    for (const script of commands) {
      if (host) {
        if (hasModules && !(await lstatIfPresent(join(cwd, "node_modules"))))
          await symlink(modules, join(cwd, "node_modules"), "dir");
        await exec(manager, ["run", script], cwd, signal);
      } else {
        await dockerCheck(
          exec,
          repo,
          cwd,
          script,
          signal,
          manager,
          image,
          os === "linux" && !!hasModules,
        );
      }
      const note = `${manager} run ${script} exited successfully${host ? " (host check)" : ""}.`;
      if (script === "check") Object.assign(evidence, { tests: note, typecheck: note, lint: note });
      else if (script === "test") evidence.tests = note;
      else if (script === "lint" || script === "typecheck") evidence[script] = note;
    }
  }
  return evidence;
}
