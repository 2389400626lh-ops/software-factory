import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildSpawnSpec, detectIsolation, toDockerHostPath } from "./platform.ts";
import type {
  Change,
  CheckScriptRunner,
  Exec,
  Job,
  PrepareOptions,
  RunnerCapabilities,
} from "./types.ts";

export type { Change, CheckScriptRunner, Exec, Job, PrepareOptions, RunnerCapabilities };

export function createExecutor(
  options: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv } = {},
): Exec {
  return (program, args, cwd, signal, input) =>
    new Promise((accept, reject) => {
      let spec: ReturnType<typeof buildSpawnSpec>;
      try {
        spec = buildSpawnSpec(program, args, options);
      } catch (error) {
        reject(error);
        return;
      }
      const child = execFile(
        spec.command,
        spec.args,
        {
          cwd,
          signal,
          encoding: "utf8",
          maxBuffer: 2 * 1024 * 1024,
          windowsHide: true,
          ...(spec.viaShell ? { windowsVerbatimArguments: true } : {}),
        },
        (error, stdout) => {
          if (error) reject(new Error(`${program} failed`));
          else accept(stdout);
        },
      );
      child.stdin?.on("error", () => {});
      child.stdin?.end(input);
    });
}

export const execute: Exec = createExecutor();

export function previewChange(job: Job): Change {
  const note = "Dry run. No repository check was executed.";
  return {
    diff: `diff --git a/runner-preview.md b/runner-preview.md\nnew file mode 100644\n--- /dev/null\n+++ b/runner-preview.md\n@@ -0,0 +1 @@\n+Local runner preview for ${job.runId} revision ${job.revision}\n`,
    summary: `Dry run for ${job.title}`,
    evidence: {
      protected_paths: note,
      secret_scan: note,
      tests: note,
      typecheck: note,
      lint: note,
    },
  };
}

/** Strips markdown code fences and normalizes CRLF to LF for cross-platform `git apply`. */
export function normalizePatch(raw: string): string {
  return raw
    .replace(/\r\n/g, "\n")
    .replace(/^```(?:diff|patch)?\n|^```\s*$/gm, "")
    .replace(/\n?$/, "\n");
}

/** Extracts `owner/repo` from HTTPS, SSH (`git@host:owner/repo.git`), or `ssh://` remotes. */
export function extractRepoPath(remoteUrl: string): string {
  return remoteUrl
    .trim()
    .replace(/\.git\/?$/, "")
    .split(/[:/]/)
    .filter(Boolean)
    .slice(-2)
    .join("/");
}

async function checkScriptDocker(
  exec: Exec,
  repo: string,
  cwd: string,
  script: string,
  signal: AbortSignal,
  platform: NodeJS.Platform,
): Promise<string> {
  const container = `sf-p3-h05a-${randomUUID()}`;
  const mountCwd = toDockerHostPath(cwd, platform);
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
    `${mountCwd}:/repo:ro`,
    "-w",
    "/repo",
  ];
  const nodeModules = join(repo, "node_modules");
  if ((await lstat(nodeModules).catch(() => null))?.isDirectory()) {
    args.push("-v", `${toDockerHostPath(nodeModules, platform)}:/repo/node_modules:ro`);
  }
  // Copy into the disposable container so tests can create build output.
  try {
    await exec(
      "docker",
      [
        ...args,
        "oven/bun:1.4.5",
        "sh",
        "-ec",
        'cp -R /repo /tmp/check && cd /tmp/check && exec bun run "$1"',
        "check",
        script,
      ],
      cwd,
      signal,
    );
  } finally {
    if (signal.aborted) {
      await exec("docker", ["rm", "-f", container], cwd, AbortSignal.timeout(5000)).catch(() => {});
    }
  }
  return `bun run ${script} exited successfully.`;
}

async function checkScriptPreisolated(
  exec: Exec,
  cwd: string,
  script: string,
  signal: AbortSignal,
): Promise<string> {
  await exec("bun", ["run", script], cwd, signal);
  return `bun run ${script} exited successfully (pre-isolated sandbox).`;
}

export async function prepareChange(
  job: Job,
  repoDir: string,
  caps: RunnerCapabilities,
  exec: Exec,
  signal: AbortSignal,
  options: PrepareOptions = {},
): Promise<Change> {
  if (!caps.claude) throw new Error("Claude CLI required");
  const platform = options.platform ?? process.platform;
  const isolation = detectIsolation(options.isolation, options.env);
  const repo = resolve(repoDir);
  const remote = (await exec("git", ["remote", "get-url", "origin"], repo, signal)).trim();
  const remotePath = extractRepoPath(remote);
  if (remotePath.toLowerCase() !== job.repo.toLowerCase()) throw new Error("Repository mismatch");
  const tmp = await mkdtemp(join(tmpdir(), "sf-local-runner-"));
  try {
    const cwd = join(tmp, "repo");
    await exec(
      "git",
      ["clone", "--local", "--no-hardlinks", "-c", "core.autocrlf=false", "--", repo, cwd],
      tmp,
      signal,
    );
    const run = (name: string, args: string[], input?: string) =>
      exec(name, args, cwd, signal, input);
    const patch = await run(
      "claude",
      [
        "-p",
        "--setting-sources",
        "user",
        "--strict-mcp-config",
        "--settings",
        '{"disableAllHooks":true}',
        "--disable-slash-commands",
        "--permission-mode",
        "dontAsk",
        "--tools",
        "Read,Glob,Grep",
        "--allowedTools",
        "Read,Glob,Grep",
      ],
      [
        "Inspect this repository and return only a unified git diff implementing the task. Include new files in the diff.",
        job.title,
        job.body,
        job.feedback,
      ]
        .filter(Boolean)
        .join("\n\n"),
    );
    await run("git", ["apply", "--index", "--whitespace=error", "-"], normalizePatch(patch));
    const diff = await run("git", [
      "diff",
      "--cached",
      "--binary",
      "--no-ext-diff",
      "--no-textconv",
    ]);
    if (!diff.trim()) throw new Error("No changes");
    const paths = await run("git", ["diff", "--cached", "--name-only", "--no-renames", "-z"]);
    if (
      paths
        .split("\0")
        .some((p) =>
          /(^|\/)(auth|billing|migrations|infra|\.factory|\.git(hub)?|\.env(?:\..*)?|\.claude)(\/|$)/i.test(
            p,
          ),
        )
    ) {
      throw new Error("Protected path");
    }
    if (
      /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|sfr_[a-z\d_-]{43}|sk-ant-[a-z\d_-]{15,}|gh[pousr]_[a-z\d]{24,})/i.test(
        diff,
      )
    ) {
      throw new Error("Potential secret in diff");
    }
    const evidence = {
      protected_paths: "Checked changed paths for protected configuration.",
      secret_scan: "Scanned the patch for credential patterns.",
      tests: "No test script declared.",
      typecheck: "No typecheck script declared.",
      lint: "No lint script declared.",
    };
    const manifest = join(cwd, "package.json");
    const info = await lstat(manifest).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (info) {
      if (!info.isFile()) throw new Error("Invalid package manifest");
      const scripts = JSON.parse(await readFile(manifest, "utf8")).scripts ?? {};
      const commands = scripts.check
        ? ["check"]
        : ["test", "typecheck", "lint"].filter((k) => scripts[k]);
      for (const script of commands) {
        let note: string;
        if (isolation === "docker") {
          if (!caps.docker) throw new Error("Docker required for isolated repository checks");
          note = await checkScriptDocker(exec, repo, cwd, script, signal, platform);
        } else if (isolation === "preisolated") {
          note = await checkScriptPreisolated(exec, cwd, script, signal);
        } else {
          if (!options.runNativeCheck) {
            throw new Error(
              "Native isolation requires a host driver; use --isolation docker or --isolation preisolated",
            );
          }
          const customNote = await options.runNativeCheck(script, {
            repo,
            cwd,
            exec,
            signal,
            platform,
          });
          note = customNote ?? `bun run ${script} exited successfully (native isolation).`;
        }
        if (script === "check") {
          Object.assign(evidence, { tests: note, typecheck: note, lint: note });
        } else if (script === "test") evidence.tests = note;
        else if (script === "lint" || script === "typecheck") evidence[script] = note;
      }
    }
    return { diff, summary: job.title, evidence };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
