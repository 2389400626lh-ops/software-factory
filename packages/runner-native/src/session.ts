import {
  type ExecOptions,
  type Sandbox,
  SandboxError,
  type SandboxProcess,
} from "@agentrail/sandbox";
import { nativeFiles } from "./archive.ts";
import type { NativeProcess, NativeSession } from "./driver.ts";
import { guestEnvironment } from "./env.ts";
import { canonicalPath } from "./paths.ts";
export function duration(ms: number): void {
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > 2_147_483_647) {
    throw new SandboxError("invalid", "Invalid native sandbox duration");
  }
}

function sandboxProcess(process: NativeProcess, timeoutMs?: number): SandboxProcess {
  const kill = async (signal: "SIGINT" | "SIGTERM" | "SIGKILL" = "SIGTERM") => {
    await process.killTree(signal);
    await process.exit;
  };
  let exit = process.exit;
  if (timeoutMs !== undefined) {
    const { promise, resolve, reject } = Promise.withResolvers<Awaited<typeof exit>>();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void kill("SIGKILL").then(() => resolve({ reason: "timeout", code: null }), reject);
    }, timeoutMs);
    void process.exit
      .then((result) => {
        if (!timedOut) resolve(result);
      }, reject)
      .finally(() => clearTimeout(timer));
    exit = promise;
  }
  // Callers may consume output before awaiting exit.
  void exit.catch(() => {});
  return {
    exit,
    kill,
    stdout: process.stdout,
    stderr: process.stderr,
    ...(process.writeStdin && { writeStdin: process.writeStdin.bind(process) }),
  };
}

export function makeSandbox({
  id,
  session,
  allowEnv,
  env,
  ttlMs,
  onStop,
  onDestroy,
}: {
  id: string;
  session: NativeSession;
  allowEnv: readonly string[];
  env: Record<string, string>;
  ttlMs: number;
  onStop(): void;
  onDestroy(): Promise<void>;
}): Sandbox {
  let closed = false;
  let stopping: Promise<void> | undefined;
  let destroying: Promise<void> | undefined;
  let guestDestroyed = false;
  const timer = setTimeout(() => {
    void destroy().catch(() => {});
  }, ttlMs);
  timer.unref();

  function active() {
    if (closed) throw new SandboxError("closed", "Native sandbox is stopped");
  }

  function stop() {
    closed = true;
    onStop();
    stopping ??= session.stop().catch((error) => {
      stopping = undefined;
      throw error;
    });
    return stopping;
  }

  function destroy() {
    clearTimeout(timer);
    destroying ??= (async () => {
      await stop();
      if (!guestDestroyed) {
        await session.destroy();
        guestDestroyed = true;
      }
      await onDestroy();
    })().catch((error) => {
      destroying = undefined;
      throw error;
    });
    return destroying;
  }

  return {
    id,
    stop,
    destroy,
    files: nativeFiles(async (operation) => {
      active();
      return session.withWorkspace(operation);
    }),
    async expose() {
      throw new SandboxError("unsupported", "Native sandbox does not expose ports");
    },
    async exec(argv, options: ExecOptions = {}) {
      active();
      if (!argv[0] || argv.some((arg) => typeof arg !== "string" || arg.includes("\0"))) {
        throw new SandboxError("invalid", "Invalid native sandbox argv");
      }
      if (options.timeoutMs !== undefined) duration(options.timeoutMs);
      const cwd =
        options.cwd === "." || options.cwd === undefined ? "." : canonicalPath(options.cwd);
      const filtered = guestEnvironment(
        allowEnv,
        options.envMode === "replace" ? undefined : env,
        options.env,
      );
      const process = await session.spawn([...argv], { ...options, cwd, env: filtered });
      return sandboxProcess(process, options.timeoutMs);
    },
  };
}
