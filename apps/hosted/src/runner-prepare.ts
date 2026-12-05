import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Change } from "./executor.ts";
import type { RunnerCapabilities } from "./model.ts";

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
      (error, stdout) => {
        if (error) reject(Error(`${program} failed`));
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

async function checkScript(
  exec: Exec,
  repo: string,
  cwd: string,
  script: string,
  signal: AbortSignal,
) {
  const container = `sf-p3-h05a-${randomUUID()}`;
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
  if ((await lstat(join(repo, "node_modules")).catch(() => null))?.isDirectory())
    args.push("-v", `${join(repo, "node_modules")}:/repo/node_modules:ro`);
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
    if (signal.aborted)
      await exec("docker", ["rm", "-f", container], cwd, AbortSignal.timeout(5000)).catch(() => {});
  }
}

export async function prepareChange(
  job: Job,
  repoDir: string,
  caps: RunnerCapabilities,
  exec: Exec,
  signal: AbortSignal,
): Promise<Change> {
  if (!caps.claude) throw Error("Claude CLI required");
  const repo = resolve(repoDir);
  const remote = (await exec("git", ["remote", "get-url", "origin"], repo, signal)).trim();
  const remotePath = remote
    .replace(/\.git\/?$/, "")
    .split(/[:/]/)
    .slice(-2)
    .join("/");
  if (remotePath.toLowerCase() !== job.repo.toLowerCase()) throw Error("Repository mismatch");
  const tmp = await mkdtemp(join(tmpdir(), "sf-local-runner-"));
  try {
    const cwd = join(tmp, "repo");
    await exec("git", ["clone", "--local", "--no-hardlinks", "--", repo, cwd], tmp, signal);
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
    await run(
      "git",
      ["apply", "--index", "--whitespace=error", "-"],
      patch.replace(/^```(?:diff|patch)?\r?\n|^```\s*$/gm, "").replace(/\n?$/, "\n"),
    );
    const diff = await run("git", [
      "diff",
      "--cached",
      "--binary",
      "--no-ext-diff",
      "--no-textconv",
    ]);
    if (!diff.trim()) throw Error("No changes");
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
      throw Error("Protected path");
    if (
      /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|sfr_[a-z\d_-]{43}|sk-ant-[a-z\d_-]{15,}|gh[pousr]_[a-z\d]{24,})/i.test(
        diff,
      )
    )
      throw Error("Potential secret in diff");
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
      if (!info.isFile()) throw Error("Invalid package manifest");
      const scripts = JSON.parse(await readFile(manifest, "utf8")).scripts ?? {};
      const commands = scripts.check
        ? ["check"]
        : ["test", "typecheck", "lint"].filter((k) => scripts[k]);
      for (const script of commands) {
        if (!caps.docker) throw Error("Docker required for isolated repository checks");
        await checkScript(exec, repo, cwd, script, signal);
        const note = `bun run ${script} exited successfully.`;
        if (script === "check")
          Object.assign(evidence, { tests: note, typecheck: note, lint: note });
        else if (script === "test") evidence.tests = note;
        else if (script === "lint" || script === "typecheck") evidence[script] = note;
      }
    }
    return { diff, summary: job.title, evidence };
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
