import { resolve } from "node:path";
import {
  createExecutor,
  detectIsolation,
  type Exec,
  type IsolationMode,
  isolationModes,
  isTruthyFlag,
  type Job,
  probeTool,
  type RunnerCapabilities,
  repositoryOrigin,
  runRunner,
} from "@agentrail/hosted-runner";
import type { RunnerArgs } from "./runner-args.ts";
import {
  enrollRunner,
  loginRunner,
  logoutRunner,
  platformRunnerCredentialStore,
  RunnerAuthError,
  type RunnerCredentialStore,
  type RunnerCredentialSummary,
  savedCredential,
} from "./runner-auth.ts";
import {
  countWorkspaceRepos,
  ensureWorkspaceRepo,
  resolveWorkspaceDir,
} from "./runner-workspaces.ts";

type FetchRequest = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

interface RunnerIo {
  cwd: string;
  version: string;
  env: NodeJS.ProcessEnv;
  out: (text: string) => void;
  err: (text: string) => void;
  signal?: AbortSignal;
  fetch?: FetchRequest;
  exec?: Exec;
  probe?: (tool: string) => boolean;
  /** Saved runner credentials. Default: the OS keychain or private file for this machine. */
  credentials?: RunnerCredentialStore;
  sleep?: (ms: number) => Promise<void>;
  openBrowser?: (url: string) => Promise<void> | void;
  now?: () => number;
}

function parseOrigin(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("--url requires an HTTPS origin or loopback HTTP origin");
  }
  if (
    url.href !== `${url.origin}/` ||
    !(
      url.protocol === "https:" ||
      (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    )
  ) {
    throw new Error("--url requires an HTTPS origin or loopback HTTP origin");
  }
  return url.origin;
}

function capabilities(io: RunnerIo): RunnerCapabilities {
  const probe = io.probe ?? ((tool: string) => probeTool(tool, { env: io.env }));
  return {
    docker: probe("docker"),
    claude: probe("claude"),
    codex: probe("codex"),
    os: process.platform,
  };
}

async function checkHealth(url: string, io: RunnerIo) {
  try {
    const timeout = AbortSignal.timeout(5000);
    const res = await (io.fetch ?? fetch)(`${url}/healthz`, {
      redirect: "error",
      signal: io.signal ? AbortSignal.any([io.signal, timeout]) : timeout,
    });
    await res.body?.cancel();
    return { ok: res.ok, status: res.status };
  } catch {
    return { ok: false };
  }
}

async function doctor(
  args: Extract<RunnerArgs, { op: "doctor" }>,
  io: RunnerIo,
  isolation: IsolationMode,
  workspaceDir: string,
  origin: string | undefined,
) {
  const { docker, claude, codex } = capabilities(io);
  const git = io.probe ? io.probe("git") : probeTool("git", { env: io.env });
  const health = origin ? await checkHealth(origin, io) : undefined;
  const ok =
    git && (claude || codex) && (isolation !== isolationModes[0] || docker) && (health?.ok ?? true);
  const tools = { git, claude, codex, docker };
  if (args.json) {
    io.out(
      `${JSON.stringify({ ok, isolation, workspaceDir, tools, ...(health && { health }) }, null, 2)}\n`,
    );
  } else {
    const lines = [
      `Isolation: ${isolation}`,
      `Workspace cache: ${workspaceDir}`,
      ...Object.entries(tools).map(
        ([name, available]) => `${name}: ${available ? "available" : "missing"}`,
      ),
    ];
    if (!git) lines.push("Install Git and add it to PATH.");
    if (!claude && !codex) lines.push("Install Claude Code or Codex CLI and add it to PATH.");
    if (isolation === isolationModes[0] && !docker)
      lines.push("Install Docker and add it to PATH for docker isolation.");
    if (health) {
      lines.push(
        `${origin}/healthz: ${health.ok ? "reachable" : "unhealthy"}${health.status === undefined ? "" : ` (HTTP ${health.status})`}`,
      );
      if (!health.ok) lines.push("Check the hosted URL, network access, and server health.");
    }
    io.out(`${lines.join("\n")}\n`);
  }
  return ok ? 0 : 1;
}

async function runHosted(
  args: Extract<RunnerArgs, { op: "run" }>,
  io: RunnerIo,
  url: string,
  token: string,
  isolation: IsolationMode,
  workspaceDir: string,
): Promise<void> {
  const configuredRepo = args.repoDir ?? io.env.FACTORY_REPO_DIR;
  const exec = io.exec ?? createExecutor({ env: io.env });
  const fetchImpl = io.fetch ?? fetch;
  const signal = io.signal ?? new AbortController().signal;
  let repoDir = configuredRepo ? resolve(io.cwd, configuredRepo) : undefined;
  let cacheError: Error | undefined;
  // PR-1 reads repoDir during preparation. Resolve each claim through its existing request seam.
  const fetchWithWorkspace: FetchRequest = async (input, init) => {
    const response = await fetchImpl(input, init);
    if (String(input) !== `${url}/api/hosted/runner/claim` || !response.ok) return response;
    const { job } = (await response.clone().json()) as { job: (Job & { repoUrl?: string }) | null };
    repoDir = undefined;
    cacheError = undefined;
    if (job) {
      try {
        repoDir = await ensureWorkspaceRepo(workspaceDir, job.repo, {
          ...(job.repoUrl === undefined ? {} : { remoteUrl: job.repoUrl }),
          exec,
          signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        });
        if (!repoDir)
          io.err(
            "Workspace checkout missing. Cannot prepare the job. Set --repo-dir or populate the workspace cache.\n",
          );
      } catch {
        cacheError = new Error("Could not prepare workspace checkout");
        if (!signal.aborted)
          io.err("Could not prepare workspace checkout. Check the cache and repository access.\n");
      }
    }
    return response;
  };
  const rawAgent = args.agent ?? io.env.FACTORY_AGENT;
  if (
    rawAgent !== undefined &&
    rawAgent !== "auto" &&
    rawAgent !== "claude" &&
    rawAgent !== "codex"
  ) {
    throw new Error("Invalid FACTORY_AGENT; expected auto, claude, or codex");
  }
  const rawChecks = args.checks ?? io.env.FACTORY_CHECKS;
  if (
    rawChecks !== undefined &&
    rawChecks !== "auto" &&
    rawChecks !== "docker" &&
    rawChecks !== "host" &&
    rawChecks !== "skip"
  ) {
    throw new Error("Invalid FACTORY_CHECKS; expected auto, docker, host, or skip");
  }
  const baselineTolerance =
    args.baselineTolerance === true || isTruthyFlag(io.env.FACTORY_ALLOW_BASELINE_FAILURES);
  const metadata = { ...capabilities(io), version: io.version, arch: process.arch, isolation };
  await runRunner(
    {
      ...args,
      ...(rawAgent && { agent: rawAgent }),
      ...(rawChecks && { checks: rawChecks }),
      ...(baselineTolerance && { baselineTolerance }),
      url,
      token,
      isolation,
      get repoDir(): string {
        if (cacheError) throw cacheError;
        // An empty path reports a missing checkout to the coordinator.
        return repoDir ?? "";
      },
    },
    {
      capabilities: metadata,
      ...(!configuredRepo &&
        !args.dryRun && {
          async cachedRepos(connected: readonly string[], signal: AbortSignal) {
            const available: string[] = [];
            for (const name of connected) {
              signal.throwIfAborted();
              // Without a remote URL this checks the cache only. Never clone while polling.
              const dir = await ensureWorkspaceRepo(workspaceDir, name, { signal }).catch(
                () => undefined,
              );
              if (!dir) continue;
              const origin = await repositoryOrigin(exec, dir, signal).catch(() => "");
              if (origin.toLowerCase() === name.toLowerCase()) available.push(name);
            }
            return available;
          },
        }),
      env: io.env,
      exec,
      signal,
      // The shared runner uses the fetch call signature. Bun also types fetch.preconnect.
      fetch: (configuredRepo || args.dryRun ? fetchImpl : fetchWithWorkspace) as typeof fetch,
      log: (message) => io.out(`${message}\n`),
    },
  );
}

export async function runner(args: RunnerArgs, io: RunnerIo): Promise<number> {
  const credentials = () => io.credentials ?? platformRunnerCredentialStore({ env: io.env });
  if (args.op === "login" || args.op === "enroll" || args.op === "logout")
    return account(args, io, credentials());
  let isolation: IsolationMode;
  let url: string | undefined;
  let token: string | undefined;
  try {
    isolation = detectIsolation(args.op === "run" ? args.isolation : undefined, io.env);
    if (args.op === "run") {
      const raw = args.url ?? io.env.FACTORY_URL;
      token = args.token ?? io.env.FACTORY_RUNNER_TOKEN;
      if (raw) url = parseOrigin(raw);
      if (!token?.trim()) {
        // No token given: use the credential `factory runner login` or `enroll` saved.
        const store = credentials();
        let saved = await savedCredential(store, url);
        // The runner image receives a single-use token on first start. Bind it to
        // the configured origin, never a command-line override. Restarts reuse the saved token.
        if (
          !saved &&
          url &&
          !args.url &&
          io.env.FACTORY_ENROLL_TOKEN &&
          isTruthyFlag(io.env.FACTORY_PREISOLATED)
        ) {
          const result = await account({ op: "enroll", url }, { ...io, out: () => {} }, store);
          if (result !== 0) return result;
          saved = await savedCredential(store, url);
        }
        if (saved) {
          url = saved.url;
          token = saved.token;
        }
      }
      if (!url || !token?.trim())
        throw new Error(
          "runner run requires --url and --token, FACTORY_URL and FACTORY_RUNNER_TOKEN, or a credential saved by factory runner login",
        );
    } else if (args.op === "doctor" && args.url) {
      url = parseOrigin(args.url);
    }
  } catch (error) {
    io.err(`factory runner: ${error instanceof Error ? error.message : "Invalid configuration"}\n`);
    return 2;
  }
  try {
    const workspaceDir = resolveWorkspaceDir(
      args.op === "doctor" ? undefined : args.workspaceDir,
      io.env,
      io.cwd,
    );
    if (args.op === "doctor") return await doctor(args, io, isolation, workspaceDir, url);
    if (args.op === "status") {
      const cachedRepoCount = await countWorkspaceRepos(workspaceDir);
      const { platform: os, arch } = process;
      let saved: RunnerCredentialSummary[] | undefined;
      let credentialError: string | undefined;
      try {
        saved = await credentials().list();
      } catch (error) {
        credentialError = error instanceof Error ? error.message : "unreadable";
      }
      // Never the token: only where the runner is enrolled.
      const savedRunners = saved?.map(({ url, workspaceName, runnerId }) => ({
        url,
        workspaceName,
        runnerId,
      }));
      const status = {
        version: io.version,
        os,
        arch,
        isolation,
        workspaceDir,
        cachedRepoCount,
        credentials: savedRunners ?? [],
        ...(credentialError && { credentialError }),
      };
      const lines = savedRunners?.length
        ? savedRunners.map((c) => `Saved runner: ${c.runnerId} in ${c.workspaceName} (${c.url})`)
        : [
            credentialError
              ? `Saved runner: unavailable (${credentialError})`
              : "Saved runner: none (run factory runner login)",
          ];
      io.out(
        args.json
          ? `${JSON.stringify(status, null, 2)}\n`
          : `Factory ${io.version} (${os}/${arch})\nIsolation: ${isolation}\nWorkspace cache: ${workspaceDir}\nCached repositories: ${cachedRepoCount}\n${lines.join("\n")}\n`,
      );
      return 0;
    }
    if (url && token) {
      const env = { ...io.env };
      delete env.FACTORY_ENROLL_TOKEN;
      await runHosted(args, { ...io, env }, url, token, isolation, workspaceDir);
    }
    return 0;
  } catch (error) {
    if (io.signal?.aborted) return 0;
    const message = error instanceof Error ? error.message : "Command failed";
    io.err(`factory runner: ${token ? message.replaceAll(token, "[redacted]") : message}\n`);
    return 1;
  }
}

async function account(
  args: Extract<RunnerArgs, { op: "login" | "enroll" | "logout" }>,
  io: RunnerIo,
  credentials: RunnerCredentialStore,
): Promise<number> {
  const secret = args.op === "enroll" ? (args.token ?? io.env.FACTORY_ENROLL_TOKEN) : undefined;
  let url: string | undefined;
  try {
    url = args.url === undefined ? undefined : parseOrigin(args.url);
  } catch (error) {
    io.err(`factory runner: ${error instanceof Error ? error.message : "Invalid --url"}\n`);
    return 2;
  }
  try {
    const authIo = {
      out: io.out,
      err: io.err,
      credentials,
      ...(io.fetch && { fetch: io.fetch }),
      ...(io.signal && { signal: io.signal }),
      ...(io.sleep && { sleep: io.sleep }),
      ...(io.openBrowser && { openBrowser: io.openBrowser }),
      ...(io.now && { now: io.now }),
    };
    if (args.op === "logout") return await logoutRunner({ ...args, ...(url && { url }) }, authIo);
    if (!url) throw new RunnerAuthError(`runner ${args.op} requires --url <origin>`, 2);
    if (args.op === "login") return await loginRunner({ ...args, url }, authIo);
    if (!secret?.trim())
      throw new RunnerAuthError("runner enroll requires --token or FACTORY_ENROLL_TOKEN", 2);
    return await enrollRunner({ ...args, url, token: secret.trim() }, authIo);
  } catch (error) {
    if (error instanceof RunnerAuthError && error.code === 130) return 130;
    let message = error instanceof Error ? error.message : "Command failed";
    if (secret) message = message.replaceAll(secret, "[redacted]");
    io.err(`factory runner: ${message}\n`);
    return error instanceof RunnerAuthError ? error.code : 1;
  }
}
