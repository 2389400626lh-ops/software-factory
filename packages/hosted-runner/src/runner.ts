import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { diagnostic, type RunnerFailureCode, RunnerPrepareError } from "./failures.ts";
import { detectCapabilities, detectIsolation } from "./platform.ts";
import { execute, prepareChange, previewChange, repositoryOrigin } from "./prepare.ts";
import type {
  Change,
  Job,
  RunnerAgent,
  RunnerCheckMode,
  RunnerDeps,
  RunnerOptions,
} from "./types.ts";

const DEFAULT_POLL_MS = 2000;
const DEFAULT_TIMEOUT_MS = 600_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 5000;

function validateOrigin(rawUrl: string): URL {
  const url = new URL(rawUrl);
  if (
    url.href !== `${url.origin}/` ||
    !(
      url.protocol === "https:" ||
      (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    )
  ) {
    throw new Error("Expected an HTTPS origin or loopback HTTP origin");
  }
  return url;
}

export async function runRunner(options: RunnerOptions, deps: RunnerDeps = {}): Promise<void> {
  const url = validateOrigin(options.url);
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  if (!Number.isSafeInteger(pollMs) || pollMs < 1 || pollMs > 2_147_483_647) {
    throw new Error("Invalid poll interval");
  }
  const timeoutMs = options.timeoutMs ?? options.agentTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new Error("Invalid preparation timeout");
  }
  const shutdownGraceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
  if (!Number.isSafeInteger(shutdownGraceMs) || shutdownGraceMs < 1) {
    throw new Error("Invalid shutdown grace period");
  }
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const isolation = detectIsolation(options.isolation, env);
  const signal = deps.signal ?? new AbortController().signal;
  const fetchImpl = deps.fetch ?? fetch;
  const execImpl = deps.exec ?? execute;

  const post = async <T = unknown>(
    path: string,
    body: unknown,
    requestSignal: AbortSignal = AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  ): Promise<T> => {
    const res = await fetchImpl(`${url.origin}/api/hosted/runner/${path}`, {
      method: "POST",
      redirect: "error",
      signal: requestSignal,
      headers: { authorization: `Bearer ${options.token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`Runner ${path} returned HTTP ${res.status}`);
    return res.json() as Promise<T>;
  };

  const capabilities = deps.capabilities ?? detectCapabilities({ platform, env });
  const sendHeartbeat = () =>
    post<{ workspaceName: string; repos?: string[]; claimByRepo?: boolean }>("heartbeat", {
      capabilities,
    });
  const initial = await sendHeartbeat();
  const { workspaceName, repos = [] } = initial;
  const log = deps.log ?? console.info;
  const yn = (v: boolean) => (v ? "yes" : "no");
  const preflight = options.dryRun ? undefined : options.repoDir;
  const probeOrigin = () =>
    preflight
      ? repositoryOrigin(
          execImpl,
          preflight,
          AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
        ).catch(() => "")
      : "";
  const origin = await probeOrigin();
  // Send only names already known to the workspace, never the local path or remote URL.
  // Refresh checkout availability on heartbeats so a newly populated cache can take work.
  async function checkouts(info: typeof initial) {
    if (!info.repos) return undefined;
    if (info.repos.length > 1 && !info.claimByRepo) {
      if (info === initial)
        log("Multiple repositories require a coordinator with repository-aware claims.");
      return [];
    }
    if (preflight) {
      const name = (info === initial ? origin : await probeOrigin()).toLowerCase();
      return info.repos.some((repo) => repo.toLowerCase() === name) ? [name] : [];
    }
    if (deps.cachedRepos) {
      return deps.cachedRepos(info.repos, AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
    }
    return undefined;
  }
  let available = await checkouts(initial);
  if (deps.cachedRepos && available?.length === 0 && initial.claimByRepo)
    log("Waiting for a cached checkout matching a connected repository.");
  let refreshing = false;
  async function heartbeat() {
    if (refreshing) return;
    refreshing = true;
    try {
      available = await checkouts(await sendHeartbeat());
    } catch (error) {
      available = [];
      throw error;
    } finally {
      refreshing = false;
    }
  }
  log(
    `Local runner connected to ${workspaceName} (claude: ${yn(capabilities.claude)}, codex: ${yn(capabilities.codex)}, docker: ${yn(capabilities.docker)}, isolation: ${isolation})${preflight ? `, repository: ${diagnostic(origin) || "unknown"}` : ""}`,
  );
  if (preflight && !origin) {
    log("Warning: could not identify the repository origin for --repo-dir.");
  } else if (
    preflight &&
    repos.length &&
    !repos.some((repo) => repo.toLowerCase() === origin.toLowerCase())
  ) {
    log(
      `Warning: --repo-dir origin ${diagnostic(origin)} does not match any connected workspace repository (${repos.map(diagnostic).join(", ")}).`,
    );
  }

  const timer = setInterval(() => {
    if (signal.aborted) return;
    void heartbeat().catch(() => log("Runner heartbeat failed."));
  }, 15_000);
  timer.unref?.();

  try {
    do {
      if (signal.aborted) break;
      let job: Job | null;
      try {
        if (available?.length === 0) job = null;
        else
          ({ job } = await post<{ job: Job | null }>("claim", {
            agent: options.agent,
            repos: available,
          }));
      } catch (error) {
        if (signal.aborted) break;
        throw error;
      }
      if (job) {
        log(
          `Claimed ${job.runId} rev ${job.revision} (${diagnostic(job.repo)}): ${diagnostic(job.title)}`,
        );
        const claim = {
          runId: job.runId,
          revision: job.revision,
          ...(job.leaseId ? { leaseId: job.leaseId } : {}),
        };
        const renewal = setInterval(() => {
          if (signal.aborted) return;
          void post("progress", claim).catch(() => log("Runner lease renewal failed."));
        }, 60_000);
        renewal.unref?.();

        let report:
          | ({ outcome: "prepared" } & Change)
          | ({ outcome: "failed"; reasonCode: RunnerFailureCode } & Pick<
              Change,
              "transcript" | "telemetry"
            >);
        try {
          const change =
            options.dryRun || !options.repoDir
              ? previewChange(job)
              : await prepareChange(
                  job,
                  options.repoDir,
                  capabilities,
                  execImpl,
                  AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
                  {
                    ...options,
                    isolation,
                    platform,
                    env,
                    log,
                    ...(deps.runNativeCheck ? { runNativeCheck: deps.runNativeCheck } : {}),
                    onEvent(event) {
                      options.onEvent?.(event);
                      if (event.type === "tool.started") {
                        const path = (event.input as { file_path?: unknown } | null)?.file_path;
                        log(
                          `[rev ${job.revision}] tool: ${diagnostic(event.name)}${typeof path === "string" ? ` ${diagnostic(path)}` : ""}`,
                        );
                      }
                      if (event.type === "file.changed") {
                        log(`[rev ${job.revision}] file: ${diagnostic(event.path)}`);
                      }
                    },
                  },
                );
          report = { outcome: "prepared", ...change };
        } catch (error) {
          const reasonCode =
            error instanceof RunnerPrepareError
              ? error.code
              : signal.aborted
                ? "timeout"
                : "agent_failed";
          log(
            `${job.runId} rev ${job.revision} failed (${reasonCode}): ${diagnostic(error instanceof Error ? error.message : "Unknown error")}`,
          );
          report = {
            outcome: "failed",
            reasonCode,
            ...(error instanceof RunnerPrepareError &&
              error.telemetry && { telemetry: error.telemetry }),
            ...(error instanceof RunnerPrepareError &&
              error.transcript &&
              reasonCode !== "secret_detected" && { transcript: error.transcript }),
          };
        } finally {
          clearInterval(renewal);
        }
        // On graceful shutdown, flush the in-flight job report using a bounded drain timeout
        // so the coordinator doesn't wait for lease expiration.
        const reportSignal = signal.aborted
          ? AbortSignal.timeout(shutdownGraceMs)
          : AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
        try {
          await post("report", { ...claim, ...report }, reportSignal);
          log(`${job.runId} rev ${job.revision} ${report.outcome}.`);
        } catch (error) {
          if (!signal.aborted) throw error;
          log(`${job.runId} rev ${job.revision} shutdown report skipped.`);
        }
      }
      if (options.once || signal.aborted) break;
      try {
        await sleep(pollMs, undefined, { signal });
      } catch (error) {
        if (signal.aborted) break;
        throw error;
      }
    } while (!signal.aborted);
  } finally {
    clearInterval(timer);
  }
}

/** Reads boolean environment switches such as `FACTORY_ALLOW_BASELINE_FAILURES=1`. */
export function isTruthyFlag(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

export function parseRunnerArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): RunnerOptions {
  const { values: v } = parseArgs({
    args: [...argv],
    options: {
      url: { type: "string" },
      token: { type: "string" },
      "repo-dir": { type: "string" },
      checks: { type: "string" },
      "skip-checks": { type: "boolean" },
      agent: { type: "string" },
      isolation: { type: "string" },
      "timeout-ms": { type: "string" },
      once: { type: "boolean" },
      "poll-ms": { type: "string" },
      "dry-run": { type: "boolean" },
      "allow-baseline-failures": { type: "boolean" },
    },
  });
  const url = v.url ?? env.FACTORY_URL;
  const token = v.token ?? env.FACTORY_RUNNER_TOKEN;
  if (!url || !token) throw new Error("Expected --url and --token");
  const agent = (v.agent ?? env.FACTORY_AGENT ?? "auto") as RunnerAgent;
  const checks = (
    v["skip-checks"] ? "skip" : (v.checks ?? env.FACTORY_CHECKS ?? "auto")
  ) as RunnerCheckMode;
  if (agent !== "auto" && agent !== "claude" && agent !== "codex") {
    throw new Error("Invalid --agent");
  }
  if (checks !== "auto" && checks !== "docker" && checks !== "host" && checks !== "skip") {
    throw new Error("Invalid --checks");
  }
  const repoDir = v["repo-dir"] ?? env.FACTORY_REPO_DIR;
  const isolation = detectIsolation(v.isolation, env);
  const baselineTolerance =
    Boolean(v["allow-baseline-failures"]) || isTruthyFlag(env.FACTORY_ALLOW_BASELINE_FAILURES);
  return {
    url,
    token,
    ...(repoDir ? { repoDir } : {}),
    agent,
    checks,
    isolation,
    ...(baselineTolerance && { baselineTolerance }),
    once: Boolean(v.once),
    dryRun: Boolean(v["dry-run"]),
    timeoutMs: Number(v["timeout-ms"] ?? DEFAULT_TIMEOUT_MS),
    pollMs: Number(v["poll-ms"] ?? DEFAULT_POLL_MS),
  };
}

export async function runRunnerCli(
  argv: readonly string[],
  deps: Omit<RunnerDeps, "signal"> = {},
): Promise<void> {
  const options = parseRunnerArgs(argv, deps.env);
  const control = new AbortController();
  const stop = () => control.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await runRunner(options, { ...deps, signal: control.signal });
  } catch (error) {
    if (!control.signal.aborted) throw error;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}
