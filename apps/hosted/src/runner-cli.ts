import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import type { Change } from "./executor.ts";
import type { RunnerCapabilities } from "./model.ts";
import { type Exec, execute, type Job, prepareChange, previewChange } from "./runner-prepare.ts";

type Options = {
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
    fetch?: typeof fetch;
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
  const heartbeat = () => post<{ workspaceName: string }>("heartbeat", { capabilities });
  const { workspaceName } = await heartbeat();
  const log = deps.log ?? console.info;
  const yn = (v: boolean) => (v ? "yes" : "no");
  log(
    `Local runner connected to ${workspaceName} (claude: ${yn(capabilities.claude)}, codex: ${yn(capabilities.codex)}, docker: ${yn(capabilities.docker)})`,
  );
  const timer = setInterval(() => {
    void heartbeat().catch(() => log("Runner heartbeat failed."));
  }, 15000);
  try {
    do {
      const { job } = await post<{ job: Job | null }>("claim", {});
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
                  AbortSignal.any([signal, AbortSignal.timeout(240000)]),
                );
          report = { outcome: "prepared", ...change };
        } catch {
          report = { outcome: "failed", error: "Local preparation failed." };
        }
        await post("report", { runId: job.runId, revision: job.revision, ...report });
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
      once: { type: "boolean" },
      "poll-ms": { type: "string" },
      "dry-run": { type: "boolean" },
    },
  });
  if (!v.url || !v.token) throw Error("Expected --url and --token");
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
