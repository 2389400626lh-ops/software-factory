import { execFile } from "node:child_process";
import { mkdtemp, readlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { Change } from "./executor.ts";
import type { RunnerCapabilities } from "./model.ts";
import { lstatIfPresent, verifyScripts } from "./runner-checks.ts";
import { diagnostic, type RunnerFailureCode, RunnerPrepareError } from "./runner-failures.ts";

export { RunnerPrepareError };

export type RunnerOptions = {
  agent?: "auto" | "claude" | "codex";
  checks?: "auto" | "docker" | "host" | "skip";
};

export type Job = {
  runId: string;
  revision: number;
  title: string;
  body?: string;
  repo: string;
  feedback?: string;
};
export type Exec = (
  program: string,
  args: string[],
  cwd: string,
  signal: AbortSignal,
  input?: string,
) => Promise<string>;
export const execute: Exec = (program, args, cwd, signal, input) =>
  new Promise((accept, reject) => {
    const child = execFile(
      program,
      args,
      { cwd, signal, encoding: "utf8", maxBuffer: 2 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error)
          reject(
            Error(
              `${program} failed (${error.code ?? error.signal ?? "unknown"}): ${diagnostic(stderr ?? "")}`,
            ),
          );
        else accept(stdout);
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });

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

export async function repositoryOrigin(exec: Exec, repo: string, signal: AbortSignal) {
  const url = (await exec("git", ["remote", "get-url", "origin"], repo, signal)).trim();
  return url
    .replace(/\/$/, "")
    .replace(/\.git$/, "")
    .split(/[:/]/)
    .slice(-2)
    .join("/");
}

async function checkLinks(cwd: string, paths: string[]) {
  for (const path of paths) {
    if (!(await lstatIfPresent(join(cwd, path)))?.isSymbolicLink()) continue;
    // Walk components in filesystem order. Normalizing ".." before following a
    // link can hide an escape. Relative dangling links inside the clone are safe.
    const parent = dirname(path);
    const parts = parent === "." ? [] : parent.split(sep);
    const pending = [basename(path)];
    let links = 0;
    while (pending.length) {
      const part = pending.pop();
      if (!part || part === ".") continue;
      if (part === "..") {
        if (!parts.pop()) throw new RunnerPrepareError("symlink_escape");
        continue;
      }
      if (part.toLowerCase() === ".git") throw new RunnerPrepareError("symlink_escape");
      const file = join(cwd, ...parts, part);
      if ((await lstatIfPresent(file))?.isSymbolicLink()) {
        const target = await readlink(file);
        if (isAbsolute(target) || ++links > 40) throw new RunnerPrepareError("symlink_escape");
        pending.push(...target.split(sep).reverse());
      } else {
        parts.push(part);
      }
    }
  }
}

export async function prepareChange(
  job: Job,
  repoDir: string,
  caps: RunnerCapabilities,
  exec: Exec,
  signal: AbortSignal,
  options: RunnerOptions = {},
): Promise<Change> {
  const agent =
    options.agent && options.agent !== "auto" ? options.agent : caps.claude ? "claude" : "codex";
  if (!caps[agent]) throw new RunnerPrepareError("agent_missing");
  const repo = resolve(repoDir);
  let stage: RunnerFailureCode = "repo_mismatch";
  let tmp: string | undefined;
  try {
    if ((await repositoryOrigin(exec, repo, signal)).toLowerCase() !== job.repo.toLowerCase())
      throw new RunnerPrepareError("repo_mismatch");
    stage = "clone_failed";
    tmp = await mkdtemp(join(tmpdir(), "sf-local-runner-"));
    const cwd = join(tmp, "repo");
    await exec("git", ["clone", "--local", "--no-hardlinks", "--", repo, cwd], tmp, signal);
    const run = (name: string, args: string[], input?: string) =>
      exec(name, args, cwd, signal, input);
    stage = "agent_failed";
    const output = await run(
      agent,
      agent === "claude"
        ? [
            "-p",
            "--setting-sources",
            "user",
            "--strict-mcp-config",
            "--settings",
            '{"disableAllHooks":true}',
            "--disable-slash-commands",
            "--no-session-persistence",
            "--permission-mode",
            "acceptEdits",
            "--tools",
            "Read,Glob,Grep,Edit,Write",
            "--allowedTools",
            "Read,Glob,Grep,Edit,Write",
          ]
        : ["exec", "--sandbox", "workspace-write", "--skip-git-repo-check", "-"],
      [
        "Edit or create files directly in this repository to implement the task. Do not commit. Avoid protected paths (.git, .github, .env, .claude, auth, billing, migrations, infra, .factory). Finish with a brief 1-2 sentence summary.",
        job.title,
        job.body,
        job.feedback,
      ]
        .filter(Boolean)
        .join("\n\n"),
    );

    stage = "patch_invalid";
    if (await run("git", ["status", "--porcelain", "-z"])) {
      const paths = await run("git", [
        "ls-files",
        "--modified",
        "--others",
        "--exclude-standard",
        "-z",
      ]);
      await checkLinks(cwd, paths.split("\0").filter(Boolean));
      await run("git", ["add", "-A"]);
    } else {
      const start = output.search(/^diff --git /m);
      if (start < 0) throw new RunnerPrepareError("no_changes");
      const patch = output.slice(start).split(/^```[ \t]*\r?$/m)[0]!;
      await run(
        "git",
        ["apply", "--index", "--whitespace=nowarn", "-"],
        patch.replace(/\n?$/, "\n"),
      );
    }
    const diff = await run("git", [
      "diff",
      "--cached",
      "--binary",
      "--no-ext-diff",
      "--no-textconv",
    ]);
    if (!diff.trim()) throw new RunnerPrepareError("no_changes");
    const paths = await run("git", ["diff", "--cached", "--name-only", "--no-renames", "-z"]);
    if (
      paths
        .split("\0")
        .some((p) =>
          /(^|\/)(auth|billing|migrations|infra|\.factory|\.git(hub)?|\.env(?:\..*)?|\.claude)(\/|$)/i.test(
            p,
          ),
        )
    )
      throw new RunnerPrepareError("protected_path");
    if (
      /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|sfr_[a-z\d_-]{43}|sk-ant-[a-z\d_-]{15,}|gh[pousr]_[a-z\d]{24,})/i.test(
        diff,
      )
    )
      throw new RunnerPrepareError("secret_detected");
    const changed = paths.split("\0").filter(Boolean);
    await checkLinks(cwd, changed);
    stage = "checks_failed";
    const evidence = await verifyScripts(exec, repo, cwd, signal, caps, changed, options.checks);
    signal.throwIfAborted();
    return { diff, summary: job.title, evidence };
  } catch (error) {
    if (signal.aborted) throw new RunnerPrepareError("timeout");
    if (error instanceof RunnerPrepareError) throw error;
    throw new RunnerPrepareError(stage, error instanceof Error ? error.message : "");
  } finally {
    if (tmp) await rm(tmp, { recursive: true, force: true });
  }
}
