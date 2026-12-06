import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { detectCapabilities, detectIsolation } from "./platform.ts";
import { execute, prepareChange, previewChange } from "./prepare.ts";
import type { Change, Job, RunnerDeps, RunnerOptions } from "./types.ts";

const DEFAULT_POLL_MS = 2000;
const DEFAULT_SHUTDOWN_GRACE_MS = 5000;
const DEFAULT_AGENT_TIMEOUT_MS = 240_000;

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
  const shutdownGraceMs = options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
  if (!Number.isSafeInteger(shutdownGraceMs) || shutdownGraceMs < 1) {
    throw new Error("Invalid shutdown grace period");
  }
  const agentTimeoutMs = options.agentTimeoutMs ?? DEFAULT_AGENT_TIMEOUT_MS;
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const isolation = detectIsolation(options.isolation, env);
  const signal = deps.signal ?? new AbortController().signal;
  const fetchImpl = deps.fetch ?? fetch;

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
  const heartbeat = () => post<{ workspaceName: string }>("heartbeat", { capabilities });
  const { workspaceName } = await heartbeat();
  const log = deps.log ?? console.info;
  const yn = (v: boolean) => (v ? "yes" : "no");
  log(
    `Local runner connected to ${workspaceName} (claude: ${yn(capabilities.claude)}, codex: ${yn(capabilities.codex)}, docker: ${yn(capabilities.docker)}, isolation: ${isolation})`,
  );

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
        ({ job } = await post<{ job: Job | null }>("claim", {}));
      } catch (error) {
        if (signal.aborted) break;
        throw error;
      }
      if (job) {
        let report: ({ outcome: "prepared" } & Change) | { outcome: "failed"; error: string };
        try {
          const change =
            options.dryRun || !options.repoDir
              ? previewChange(job)
              : await prepareChange(
                  job,
                  options.repoDir,
                  capabilities,
                  deps.exec ?? execute,
                  AbortSignal.any([signal, AbortSignal.timeout(agentTimeoutMs)]),
                  {
                    isolation,
                    platform,
                    env,
                    ...(deps.runNativeCheck ? { runNativeCheck: deps.runNativeCheck } : {}),
                  },
                );
          report = { outcome: "prepared", ...change };
        } catch {
          report = {
            outcome: "failed",
            error: signal.aborted ? "Runner shutting down." : "Local preparation failed.",
          };
        }
        // On graceful shutdown, flush the in-flight job report using a bounded drain timeout
        // so the coordinator doesn't wait for lease expiration.
        const reportSignal = signal.aborted
          ? AbortSignal.timeout(shutdownGraceMs)
          : AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
        try {
          await post(
            "report",
            { runId: job.runId, revision: job.revision, ...report },
            reportSignal,
          );
          log(`Revision ${job.revision} ${report.outcome}.`);
        } catch (error) {
          if (!signal.aborted) throw error;
          log(`Revision ${job.revision} shutdown report skipped.`);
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
      isolation: { type: "string" },
      once: { type: "boolean" },
      "poll-ms": { type: "string" },
      "dry-run": { type: "boolean" },
    },
  });
  const url = v.url ?? env.FACTORY_URL;
  const token = v.token ?? env.FACTORY_RUNNER_TOKEN;
  if (!url || !token) throw new Error("Expected --url and --token");
  const repoDir = v["repo-dir"] ?? env.FACTORY_REPO_DIR;
  const isolation = detectIsolation(v.isolation, env);
  return {
    url,
    token,
    ...(repoDir ? { repoDir } : {}),
    isolation,
    once: Boolean(v.once),
    dryRun: Boolean(v["dry-run"]),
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
