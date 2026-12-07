import { execFile, spawn } from "node:child_process";
import { mkdtemp, readlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { isScriptExitFailure, lstatIfPresent, verifyScripts } from "./checks.ts";
import { diagnostic, type RunnerFailureCode, RunnerPrepareError } from "./failures.ts";
import { buildSpawnSpec, detectIsolation } from "./platform.ts";
import { captureTurn } from "./transcript.ts";
import type {
  Change,
  CheckScriptRunner,
  Exec,
  Job,
  PrepareOptions,
  RunnerCapabilities,
} from "./types.ts";

export type { Change, CheckScriptRunner, Exec, Job, PrepareOptions, RunnerCapabilities };
export { RunnerPrepareError };

export function createExecutor(
  options: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv } = {},
): Exec {
  return (program, args, cwd, signal, input, onChunk, envOverride) => {
    const spawnOptions = envOverride ? { ...options, env: envOverride } : options;
    let spec: ReturnType<typeof buildSpawnSpec>;
    try {
      spec = buildSpawnSpec(program, args, spawnOptions);
    } catch (error) {
      return Promise.reject(error);
    }
    if (onChunk) {
      return new Promise((accept, reject) => {
        const child = spawn(spec.command, spec.args, {
          cwd,
          signal,
          killSignal: "SIGKILL",
          windowsHide: true,
          ...(envOverride ? { env: envOverride } : {}),
          ...(spec.viaShell ? { windowsVerbatimArguments: true } : {}),
        });
        let stderr = "";
        let streamError: unknown;
        child.stdout.on("data", (data: Buffer) => {
          try {
            onChunk(data);
          } catch (error) {
            streamError = error;
            child.kill("SIGKILL");
          }
        });
        child.stderr.setEncoding("utf8").on("data", (data: string) => {
          // Keep a prefix so a credential split across chunks still has its marker.
          stderr += data.slice(0, Math.max(0, 65536 - stderr.length));
        });
        child.on("error", (error) => {
          streamError ??= error;
        });
        // close follows process exit and draining stdout, also on abort or spawn failure.
        child.on("close", (code) => {
          if (streamError) reject(streamError);
          else if (code === 0) accept("");
          else {
            const err = new Error(
              `${program} failed (${code ?? "unknown"}): ${diagnostic(stderr)}`,
            ) as Error & {
              exitCode?: number;
            };
            if (typeof code === "number") err.exitCode = code;
            reject(err);
          }
        });
        child.stdin.on("error", () => {});
        child.stdin.end(input);
      });
    }
    return new Promise((accept, reject) => {
      const child = execFile(
        spec.command,
        spec.args,
        {
          cwd,
          signal,
          encoding: "utf8",
          maxBuffer: 2 * 1024 * 1024,
          windowsHide: true,
          ...(envOverride ? { env: envOverride } : {}),
          ...(spec.viaShell ? { windowsVerbatimArguments: true } : {}),
        },
        (error, stdout, stderr) => {
          if (error) {
            const err = new Error(
              `${program} failed (${error.code ?? error.signal ?? "unknown"}): ${diagnostic(stderr ?? "")}`,
            ) as Error & { exitCode?: number };
            if (typeof error.code === "number") err.exitCode = error.code;
            reject(err);
          } else {
            accept(stdout);
          }
        },
      );
      child.stdin?.on("error", () => {});
      child.stdin?.end(input);
    });
  };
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
    .replace(/\/$/, "")
    .split(/[:/]/)
    .filter(Boolean)
    .slice(-2)
    .join("/");
}

export async function repositoryOrigin(exec: Exec, repo: string, signal: AbortSignal) {
  const url = (await exec("git", ["remote", "get-url", "origin"], repo, signal)).trim();
  return extractRepoPath(url);
}

const COMMIT_SHA_RE = /^[0-9a-f]{40,64}$/i;

/**
 * Checks whether the local repository's `HEAD` is strictly behind a locally fetched
 * `origin` default branch ref (`origin/HEAD`, `origin/main`, or `origin/master`).
 * Performs only local git queries (no network) and never mutates the repository.
 */
export async function resolveFresherBaseCommit(
  exec: Exec,
  repo: string,
  signal: AbortSignal,
): Promise<{ ref: string; sha: string; behind: number } | null> {
  const headSha = (
    await exec("git", ["rev-parse", "--verify", "HEAD"], repo, signal).catch(() => "")
  ).trim();
  if (!COMMIT_SHA_RE.test(headSha)) return null;

  const symbolic = (
    await exec("git", ["symbolic-ref", "-q", "refs/remotes/origin/HEAD"], repo, signal).catch(
      () => "",
    )
  ).trim();
  const candidates = [
    ...(symbolic.startsWith("refs/remotes/origin/") ? [symbolic] : []),
    "refs/remotes/origin/main",
    "refs/remotes/origin/master",
  ];
  let remoteRef = "";
  let remoteSha = "";
  for (const candidate of candidates) {
    const sha = (
      await exec("git", ["rev-parse", "--verify", "-q", candidate], repo, signal).catch(() => "")
    ).trim();
    if (COMMIT_SHA_RE.test(sha)) {
      remoteRef = candidate;
      remoteSha = sha;
      break;
    }
  }
  if (!remoteRef || !remoteSha || remoteSha === headSha) return null;

  try {
    await exec("git", ["merge-base", "--is-ancestor", headSha, remoteSha], repo, signal);
  } catch {
    // HEAD has diverged or is ahead (e.g. feature branch / local commits); preserve it.
    return null;
  }
  const behindRaw = (
    await exec("git", ["rev-list", "--count", `${headSha}..${remoteSha}`], repo, signal).catch(
      () => "0",
    )
  ).trim();
  const behind = Number(behindRaw);
  if (!Number.isSafeInteger(behind) || behind <= 0) return null;
  return { ref: remoteRef.replace(/^refs\/remotes\//, ""), sha: remoteSha, behind };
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

const PROTECTED_PATH_RE =
  /(^|\/)(auth|billing|migrations|infra|\.factory|\.git(hub)?|\.env(?:\..*)?|\.claude)(\/|$)/i;
const SECRET_DIFF_RE =
  /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|sfr_[a-z\d_-]{43}|\bsk-(?:ant-)?[a-z\d_-]{15,}|gh[pousr]_[a-z\d]{24,}|github_pat_[a-z\d_]{20,}|Bearer\s+[\w./+=-]{10,}|https?:\/\/[^/\s:@]+:[^/\s@]+@)/i;

function agentArgs(agent: "claude" | "codex"): string[] {
  return agent === "claude"
    ? [
        "-p",
        "--output-format",
        "stream-json",
        "--verbose",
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
    : ["exec", "--json", "--sandbox", "workspace-write", "--skip-git-repo-check", "-"];
}

function mergeTelemetry(
  previous: Change["telemetry"],
  next: NonNullable<Change["telemetry"]>,
): NonNullable<Change["telemetry"]> {
  if (!previous) return next;
  return {
    harness: next.harness,
    ...(next.model || previous.model ? { model: next.model ?? previous.model } : {}),
    activeMs: previous.activeMs + next.activeMs,
    costUsd: previous.costUsd + next.costUsd,
    ...(previous.inputTokens !== undefined || next.inputTokens !== undefined
      ? { inputTokens: (previous.inputTokens ?? 0) + (next.inputTokens ?? 0) }
      : {}),
    ...(previous.outputTokens !== undefined || next.outputTokens !== undefined
      ? { outputTokens: (previous.outputTokens ?? 0) + (next.outputTokens ?? 0) }
      : {}),
  };
}

async function collectAndValidateDiff(
  run: (name: string, args: string[], input?: string) => Promise<string>,
  cwd: string,
  output: string,
): Promise<{ diff: string; changed: string[] }> {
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
    const normalized = normalizePatch(output);
    const start = normalized.search(/^diff --git /m);
    if (start < 0) throw new RunnerPrepareError("no_changes");
    const patch = normalized.slice(start).split(/^```[ \t]*$/m)[0] ?? "";
    await run("git", ["apply", "--index", "--whitespace=nowarn", "-"], patch.replace(/\n?$/, "\n"));
  }
  const diff = await run("git", ["diff", "--cached", "--binary", "--no-ext-diff", "--no-textconv"]);
  if (!diff.trim()) throw new RunnerPrepareError("no_changes");
  const paths = await run("git", ["diff", "--cached", "--name-only", "--no-renames", "-z"]);
  if (paths.split("\0").some((p) => PROTECTED_PATH_RE.test(p)))
    throw new RunnerPrepareError("protected_path");
  if (SECRET_DIFF_RE.test(diff)) throw new RunnerPrepareError("secret_detected");
  const changed = paths.split("\0").filter(Boolean);
  await checkLinks(cwd, changed);
  return { diff, changed };
}

export async function prepareChange(
  job: Job,
  repoDir: string,
  caps: RunnerCapabilities,
  exec: Exec,
  signal: AbortSignal,
  options: PrepareOptions = {},
): Promise<Change> {
  const agent =
    options.agent && options.agent !== "auto" ? options.agent : caps.claude ? "claude" : "codex";
  if (!caps[agent]) throw new RunnerPrepareError("agent_missing");
  const platform = options.platform ?? process.platform;
  const isolation = detectIsolation(options.isolation, options.env);
  const repo = resolve(repoDir);
  const maxRepairAttempts = Math.max(0, Math.min(3, options.checkRepairAttempts ?? 1));
  let stage: RunnerFailureCode = "repo_mismatch";
  let capture: ReturnType<typeof captureTurn> | undefined;
  let trace: Pick<Change, "transcript" | "telemetry"> = {};
  let tmp: string | undefined;
  try {
    if ((await repositoryOrigin(exec, repo, signal)).toLowerCase() !== job.repo.toLowerCase())
      throw new RunnerPrepareError("repo_mismatch");
    stage = "clone_failed";
    tmp = await mkdtemp(join(tmpdir(), "sf-local-runner-"));
    const cwd = join(tmp, "repo");
    await exec(
      "git",
      ["clone", "--local", "--no-hardlinks", "-c", "core.autocrlf=false", "--", repo, cwd],
      tmp,
      signal,
    );
    const fresher = await resolveFresherBaseCommit(exec, repo, signal).catch(() => null);
    if (fresher) {
      await exec("git", ["fetch", "--no-tags", "--", repo, fresher.sha], cwd, signal);
      await exec("git", ["checkout", "--detach", "FETCH_HEAD"], cwd, signal);
    }
    const run = (name: string, args: string[], input?: string) =>
      exec(name, args, cwd, signal, input);

    const runAgent = async (prompt: string, turnSuffix = "") => {
      stage = "agent_failed";
      capture = captureTurn(agent, `${job.runId}-${job.revision}${turnSuffix}`, options.onEvent);
      const raw = await exec(agent, agentArgs(agent), cwd, signal, prompt, capture.chunk);
      const finished = capture.finish(raw, false);
      capture = undefined;
      trace = {
        transcript: finished.transcript,
        telemetry: mergeTelemetry(trace.telemetry, finished.telemetry),
      };
      if (finished.failed) throw new RunnerPrepareError("agent_failed");
      return finished.output;
    };

    const initialPrompt = [
      "Edit or create files directly in this repository to implement the task. Do not commit. Avoid protected paths (.git, .github, .env, .claude, auth, billing, migrations, infra, .factory). Finish with a brief 1-2 sentence summary.",
      job.title,
      job.body,
      job.feedback,
    ]
      .filter(Boolean)
      .join("\n\n");

    let output = await runAgent(initialPrompt);
    let diff = "";
    let changed: string[] = [];
    let evidence: Change["evidence"] | undefined;

    for (let attempt = 0; ; attempt += 1) {
      stage = "patch_invalid";
      ({ diff, changed } = await collectAndValidateDiff(run, cwd, output));
      stage = "checks_failed";
      try {
        evidence = await verifyScripts(exec, repo, cwd, signal, caps, changed, options.checks, {
          isolation,
          platform,
          ...(options.env ? { env: options.env } : {}),
          ...(options.runNativeCheck ? { runNativeCheck: options.runNativeCheck } : {}),
        });
        break;
      } catch (checkError) {
        const canRepair =
          attempt < maxRepairAttempts &&
          !signal.aborted &&
          options.checks !== "docker" &&
          !(checkError instanceof RunnerPrepareError) &&
          isScriptExitFailure(checkError);
        if (!canRepair) throw checkError;
        await run("git", ["reset"]);
        const detail = diagnostic(checkError instanceof Error ? checkError.message : "");
        output = await runAgent(
          [
            "Verification checks failed after your edits. Fix the failing check errors below directly in the repository without committing or touching protected paths (.git, .github, .env, .claude, auth, billing, migrations, infra, .factory). Finish with a brief 1-2 sentence summary.",
            detail,
          ]
            .filter(Boolean)
            .join("\n\n"),
          `-repair-${attempt + 1}`,
        );
      }
    }
    signal.throwIfAborted();
    return {
      diff,
      summary: job.title,
      evidence,
      ...trace,
    };
  } catch (error) {
    const failure =
      error instanceof RunnerPrepareError && error.code === "secret_detected"
        ? error
        : signal.aborted
          ? new RunnerPrepareError("timeout")
          : error instanceof RunnerPrepareError
            ? error
            : new RunnerPrepareError(stage, error instanceof Error ? error.message : "");
    if (capture) {
      const finished = capture.finish("", true);
      trace = {
        transcript: finished.transcript,
        telemetry: mergeTelemetry(trace.telemetry, finished.telemetry),
      };
    }
    if (trace.telemetry) failure.telemetry = trace.telemetry;
    if (failure.code !== "secret_detected" && trace.transcript)
      failure.transcript = trace.transcript;
    throw failure;
  } finally {
    if (tmp) await rm(tmp, { recursive: true, force: true });
  }
}
