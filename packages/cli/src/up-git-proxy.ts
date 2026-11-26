/**
 * factory-net's git proxy (`factory-net git-proxy`, go/factory-net) as a supervised subprocess
 * of `factory up --agents`, and the `GitProxy` client over its socket API (packages/net).
 *
 * - The control socket lives in a fresh private directory (mode 0700) under the system temp
 *   directory, because macOS caps Unix socket paths at 104 bytes and state directories are often
 *   deeper than that. Only this user can open it.
 * - If the proxy exits while the factory runs, it is restarted with a backoff (1 s doubling to
 *   30 s). A restart revokes every session (sessions live in the proxy's memory), so attempts in
 *   flight fail with a retryable git error and run again.
 * - Shutdown sends SIGTERM, waits up to 5 s, then SIGKILL, and removes the socket directory.
 * - The proxy's stderr is passed to `onLog` line by line. factory-net never logs credentials or
 *   session URLs; the lines are still redacted of anything shaped like a session path.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createGitProxyClient } from "@agentrail/net";
import type { GitProxy, Result } from "@agentrail/workflow";

import {
  checkoutRoot,
  type InstallPathOptions,
  installPrefix,
  isCompiled,
} from "./install-paths.ts";

export type GitProxySupervisorOptions = {
  /** The factory-net executable. */
  binary: string;
  /** Extra flags for `factory-net git-proxy`, such as `--git-docker-gateway <ip>`. */
  args?: readonly string[];
  onLog?: (line: string) => void;
  /** How long to wait for the control socket (default 30 s). */
  startTimeoutMs?: number;
  /** The first restart delay (default 1 s). */
  restartDelayMs?: number;
};

export type SupervisedGitProxy = {
  proxy: GitProxy;
  socketPath: string;
  /** How many times the proxy was restarted after exiting. */
  restarts(): number;
  /** The running child's pid (tests). */
  pid(): number | undefined;
  close(): Promise<void>;
};

const executable = (path: string) => {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** The factory-net binary from the override, install, checkout or PATH. */
export function findFactoryNet(
  env: Record<string, string | undefined>,
  options: InstallPathOptions = {},
): string | undefined {
  if (env.FACTORY_NET_BIN) return executable(env.FACTORY_NET_BIN) ? env.FACTORY_NET_BIN : undefined;
  const prefix = installPrefix(options.executablePath);
  const installed = prefix && join(prefix, "bin/factory-net");
  if (installed && executable(installed)) return installed;
  const checkout = join(
    checkoutRoot(prefix, options.checkoutRoot),
    "go/factory-net/bin/factory-net",
  );
  if (executable(checkout)) return checkout;
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, "factory-net");
    if (executable(candidate)) return candidate;
  }
  return undefined;
}

export const FACTORY_NET_MISSING = isCompiled
  ? "factory-net was not found. Extract the release archive with bin/factory-net next to factory, put it on PATH, or set FACTORY_NET_BIN."
  : "factory-net was not found. Build it (cd go/factory-net && go build -o bin/factory-net ./cmd/factory-net), put it on PATH, or set FACTORY_NET_BIN.";

const redactLine = (line: string) => line.replace(/\/[A-Za-z0-9_-]{24,}/g, "/[redacted]");

export async function superviseGitProxy(
  options: GitProxySupervisorOptions,
): Promise<Result<SupervisedGitProxy>> {
  const dir = await mkdtemp(join(tmpdir(), "sf-git-"));
  const socketPath = join(dir, "git.sock");
  const log = (line: string) => options.onLog?.(redactLine(line));
  let child: ChildProcess | undefined;
  let stopping = false;
  let restarts = 0;
  let delay = options.restartDelayMs ?? 1000;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function launch(): ChildProcess {
    const proc = spawn(
      options.binary,
      [
        "git-proxy",
        "--exit-on-stdin-close",
        "--socket",
        socketPath,
        "--git-port",
        "0",
        ...(options.args ?? []),
      ],
      { stdio: ["pipe", "ignore", "pipe"] },
    );
    let buffer = "";
    proc.stderr?.setEncoding("utf8");
    proc.stderr?.on("data", (chunk: string) => {
      buffer += chunk;
      for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line) log(`git proxy: ${line}`);
      }
    });
    proc.once("exit", (code, signal) => {
      if (child !== proc) return;
      child = undefined;
      if (stopping) return;
      log(
        `git proxy exited (${signal ?? `code ${code}`}); restarting in ${Math.round(delay / 1000)} s`,
      );
      timer = setTimeout(async () => {
        if (stopping) return;
        restarts++;
        await rm(socketPath, { force: true });
        child = launch();
        const up = await ready(child);
        if (up.ok) delay = options.restartDelayMs ?? 1000;
        else log(`git proxy did not restart: ${up.error.message}`);
      }, delay);
      timer.unref?.();
      delay = Math.min(delay * 2, 30_000);
    });
    proc.once("error", (error) => log(`git proxy: ${error.message}`));
    return proc;
  }

  async function ready(proc: ChildProcess): Promise<Result<void>> {
    const deadline = Date.now() + (options.startTimeoutMs ?? 30_000);
    while (Date.now() < deadline) {
      if (existsSync(socketPath)) return { ok: true, value: undefined };
      if (proc.exitCode !== null || proc.signalCode !== null)
        return {
          ok: false,
          error: {
            code: "git_proxy_exited",
            message: `factory-net exited (${proc.signalCode ?? `code ${proc.exitCode}`})`,
          },
        };
      await new Promise((r) => setTimeout(r, 25));
    }
    return {
      ok: false,
      error: { code: "git_proxy_timeout", message: "factory-net did not open its socket" },
    };
  }

  async function stop() {
    stopping = true;
    clearTimeout(timer);
    const proc = child;
    child = undefined;
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      const exited = new Promise<void>((done) => proc.once("exit", () => done()));
      proc.kill("SIGTERM");
      const killer = setTimeout(() => proc.kill("SIGKILL"), 5000);
      await exited;
      clearTimeout(killer);
    }
    await rm(dir, { recursive: true, force: true });
  }

  child = launch();
  const first = await ready(child);
  if (!first.ok) {
    await stop();
    return first;
  }
  return {
    ok: true,
    value: {
      proxy: createGitProxyClient({ socketPath }),
      socketPath,
      restarts: () => restarts,
      pid: () => child?.pid,
      close: stop,
    },
  };
}
