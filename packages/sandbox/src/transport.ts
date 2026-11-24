import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { type ProcessExit, SandboxError, type SandboxProcess } from "./index.ts";

export type Invocation = {
  command: string;
  args: readonly string[];
  env?: NodeJS.ProcessEnv;
};

export type Transport = (argv: readonly string[]) => Invocation;

const hostEnv = { PATH: process.env.PATH, HOME: process.env.HOME };

function launch({ command, args, env = hostEnv }: Invocation) {
  const child = spawn(command, args, { env, stdio: "pipe" });
  child.stdin.on("error", () => {});
  // If a consumer leaves early, the reader used here can be destroyed.
  child.stdout.on("error", () => {});
  child.stderr.on("error", () => {});
  const exited = new Promise<number | null>((resolve) => {
    child.once("error", () => resolve(null));
    child.once("exit", resolve);
  });
  return { child, exited };
}

export function supervised(invocation: Invocation, timeoutMs?: number): SandboxProcess {
  const { child, exited } = launch(invocation);
  let requested: "timeout" | "killed" | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let finished = false;

  function cancel(reason: "timeout" | "killed") {
    if (finished || requested) return;
    requested = reason;
    // Discard buffered output only when the caller has no active reader.
    // This keeps cancellation live if a pipe has filled before kill().
    if (child.stdout.readableFlowing === null) child.stdout.resume();
    if (child.stderr.readableFlowing === null) child.stderr.resume();
    child.stdin.end();
    // If transport cannot deliver EOF, bound the local wait. The remote
    // supervisor also watches for session disconnect and enforces the deadline.
    watchdog = setTimeout(() => child.kill("SIGKILL"), 5_000);
    watchdog.unref();
  }
  const timer =
    timeoutMs === undefined ? undefined : setTimeout(() => cancel("timeout"), timeoutMs);
  timer?.unref();
  const exit = exited.then((code): ProcessExit => {
    finished = true;
    clearTimeout(timer);
    clearTimeout(watchdog);
    if (code === null) return { code: null, reason: "error" };
    if (code === 253 && requested) return { code: null, reason: requested };
    // 252 is the supervisor's own deadline. It takes precedence over transport latency.
    if (code === 252 && timeoutMs !== undefined && requested === "timeout") {
      return { code: null, reason: "timeout" };
    }
    return { code, reason: "exit" };
  });

  return {
    stdout: child.stdout,
    stderr: child.stderr,
    exit,
    async kill() {
      cancel("killed");
      if ((await exit).reason === "error") {
        throw new SandboxError("unavailable", "Could not confirm sandbox command termination");
      }
    },
  };
}

export async function* exchange(
  invocation: Invocation,
  input?: AsyncIterable<Uint8Array>,
): AsyncGenerator<Uint8Array> {
  const { child, exited } = launch(invocation);
  child.stderr.resume();
  const sending = input
    ? pipeline(Readable.from(input), child.stdin).then(
        () => true,
        () => false,
      )
    : Promise.resolve(child.stdin.end()).then(() => true);
  try {
    yield* child.stdout;
    if ((await exited) !== 0 || !(await sending)) {
      throw new SandboxError("unavailable", "Sandbox transport operation failed");
    }
  } finally {
    child.stdin.destroy();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exited;
  }
}

export async function capture(
  invocation: Invocation,
  input?: AsyncIterable<Uint8Array>,
): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of exchange(invocation, input)) chunks.push(chunk);
  return Buffer.concat(chunks);
}

export function shellQuote(arg: string): string {
  return `'${arg.replaceAll("'", "'\\''")}'`;
}
