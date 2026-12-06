import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { Change } from "./executor.ts";
import type { RunnerCapabilities } from "./model.ts";
import { diagnostic, type RunnerFailureCode, RunnerPrepareError } from "./runner-failures.ts";
import {
  type Exec,
  execute,
  type Job,
  prepareChange,
  previewChange,
  type RunnerOptions,
  repositoryOrigin,
} from "./runner-prepare.ts";

type Options = RunnerOptions & {
  timeoutMs?: number;
  url: string;
  token: string;
  repoDir?: string;
  once?: boolean;
  dryRun?: boolean;
  pollMs?: number;
};
function detect(): RunnerCapabilities {
  const has = (name: string) =>
    spawnSync(name, ["--version"], { stdio: "ignore", timeout: 3000 }).status === 0;
  return {
    docker: has("docker"),
    claude: has("claude"),
    codex: has("codex"),
    os: process.platform,
  };
}
export async function runRunner(
  options: Options,
  deps: {
    fetch?: (...args: Parameters<typeof fetch>) => Promise<Response>;
    exec?: Exec;
    capabilities?: RunnerCapabilities;
    signal?: AbortSignal;
    log?: (s: string) => void;
  } = {},
) {
  const url = new URL(options.url),
    pollMs = options.pollMs ?? 2000;
  if (
    url.href !== `${url.origin}/` ||
    !(
      url.protocol === "https:" ||
      (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    )
  )
    throw Error("Expected an HTTPS origin or loopback HTTP origin");
  if (!Number.isSafeInteger(pollMs) || pollMs < 1 || pollMs > 2147483647)
    throw Error("Invalid poll interval");
  const timeoutMs = options.timeoutMs ?? 600000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647)
    throw Error("Invalid preparation timeout");
  const signal = deps.signal ?? new AbortController().signal;
  const post = async <T = unknown>(path: string, body: unknown) => {
    const res = await (deps.fetch ?? fetch)(`${url.origin}/api/hosted/runner/${path}`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      headers: { authorization: `Bearer ${options.token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw Error(`Runner ${path} returned HTTP ${res.status}`);
    return res.json() as Promise<T>;
  };
  const capabilities = deps.capabilities ?? detect();
  const heartbeat = () =>
    post<{ workspaceName: string; repos?: string[] }>("heartbeat", { capabilities });
  const { workspaceName, repos = [] } = await heartbeat();
  const log = deps.log ?? console.info;
  const yn = (v: boolean) => (v ? "yes" : "no");
  const preflight = options.dryRun ? undefined : options.repoDir;
  const origin = preflight
    ? await repositoryOrigin(deps.exec ?? execute, preflight, signal).catch(() => "")
    : "";
  log(
    `Local runner connected to ${workspaceName} (claude: ${yn(capabilities.claude)}, codex: ${yn(capabilities.codex)}, docker: ${yn(capabilities.docker)})${preflight ? `, repository: ${diagnostic(origin) || "unknown"}` : ""}`,
  );
  if (preflight && !origin)
    log("Warning: could not identify the repository origin for --repo-dir.");
  else if (
    preflight &&
    repos.length &&
    !repos.some((repo) => repo.toLowerCase() === origin.toLowerCase())
  )
    log(
      `Warning: --repo-dir origin ${diagnostic(origin)} does not match any connected workspace repository (${repos.map(diagnostic).join(", ")}).`,
    );
  const timer = setInterval(() => {
    void heartbeat().catch(() => log("Runner heartbeat failed."));
  }, 15000);
  try {
    do {
      const { job } = await post<{ job: Job | null }>("claim", { agent: options.agent });
      if (job) {
        log(
          `Claimed ${job.runId} rev ${job.revision} (${diagnostic(job.repo)}): ${diagnostic(job.title)}`,
        );
        const claim = {
          runId: job.runId,
          revision: job.revision,
          ...(job.leaseId && { leaseId: job.leaseId }),
        };
        const renewal = setInterval(() => {
          void post("progress", claim).catch(() => log("Runner lease renewal failed."));
        }, 60_000);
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
                  deps.exec ?? execute,
                  AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
                  {
                    ...options,
                    onEvent(event) {
                      options.onEvent?.(event);
                      if (event.type === "tool.started") {
                        const path = (event.input as { file_path?: unknown } | null)?.file_path;
                        log(
                          `[rev ${job.revision}] tool: ${diagnostic(event.name)}${typeof path === "string" ? " " + diagnostic(path) : ""}`,
                        );
                      }
                      if (event.type === "file.changed")
                        log(`[rev ${job.revision}] file: ${diagnostic(event.path)}`);
                    },
                  },
                );
          report = { outcome: "prepared", ...change };
        } catch (error) {
          const reasonCode = error instanceof RunnerPrepareError ? error.code : "agent_failed";
          log(
            `Revision ${job.revision} failed (${reasonCode}): ${diagnostic(error instanceof Error ? error.message : "Unknown error")}`,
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
        await post("report", { ...claim, ...report });
        log(`Revision ${job.revision} ${report.outcome}.`);
      }
      if (options.once) break;
      await sleep(pollMs, undefined, { signal });
    } while (!signal.aborted);
  } finally {
    clearInterval(timer);
  }
}

async function main() {
  const { values: v } = parseArgs({
    options: {
      url: { type: "string" },
      token: { type: "string" },
      "repo-dir": { type: "string" },
      checks: { type: "string" },
      "skip-checks": { type: "boolean" },
      agent: { type: "string" },
      "timeout-ms": { type: "string" },
      once: { type: "boolean" },
      "poll-ms": { type: "string" },
      "dry-run": { type: "boolean" },
    },
  });
  if (!v.url || !v.token) throw Error("Expected --url and --token");
  const agent = v.agent ?? "auto";
  const checks = v["skip-checks"] ? "skip" : (v.checks ?? "auto");
  if (agent !== "auto" && agent !== "claude" && agent !== "codex") throw Error("Invalid --agent");
  if (checks !== "auto" && checks !== "docker" && checks !== "host" && checks !== "skip")
    throw Error("Invalid --checks");
  const control = new AbortController(),
    stop = () => control.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await runRunner(
      {
        url: v.url,
        token: v.token,
        ...(v["repo-dir"] && { repoDir: v["repo-dir"] }),
        once: !!v.once,
        dryRun: !!v["dry-run"],
        agent,
        checks,
        timeoutMs: Number(v["timeout-ms"] ?? 600000),
        pollMs: Number(v["poll-ms"] ?? 2000),
      },
      { signal: control.signal },
    );
  } catch (e) {
    if (!control.signal.aborted) throw e;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : "Runner failed");
    process.exitCode = 1;
  });
