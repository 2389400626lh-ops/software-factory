import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  type ProcessExit,
  SandboxError,
  type SandboxProcess,
  type SandboxSignal,
} from "./index.ts";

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

// After the input frame, transport stdin carries signal requests until exit.
const signalByte = { SIGINT: "I", SIGTERM: "T", SIGKILL: "K" } as const;

export function supervised(
  invocation: Invocation,
  stdin: Uint8Array,
  timeoutMs?: number,
): SandboxProcess {
  const started = Date.now();
  const { child, exited } = launch(invocation);
  if (stdin.length) child.stdin.write(stdin);
  const sent = new Set<SandboxSignal>();
  let timedOut = false;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let finished = false;

  function send(byte: string, force: boolean) {
    // Keep cancellation live if a caller never started reading a full pipe.
    if (child.stdout.readableFlowing === null) child.stdout.resume();
    if (child.stderr.readableFlowing === null) child.stderr.resume();
    child.stdin.write(byte);
    if (force && watchdog === undefined) {
      watchdog = setTimeout(() => child.kill("SIGKILL"), 5_000);
      watchdog.unref();
    }
  }
  const timer =
    timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          if (finished) return;
          timedOut = true;
          send("X", true);
        }, timeoutMs);
  timer?.unref();
  const exit = exited.then((code): ProcessExit => {
    finished = true;
    clearTimeout(timer);
    clearTimeout(watchdog);
    if (code === null) return { code: null, reason: "error" };
    // 252 is the in-box supervisor's own deadline. Under load the host timer can fire after the
    // process has already exited, so a deadline that has passed counts even if our timer hasn't.
    const deadlinePassed = timeoutMs !== undefined && Date.now() - started >= timeoutMs;
    if (code === 252 && (timedOut || deadlinePassed)) return { code: null, reason: "timeout" };
    if (code === 253 && sent.size) return { code: null, reason: "killed" };
    return { code, reason: "exit" };
  });

  return {
    stdout: child.stdout,
    stderr: child.stderr,
    exit,
    async kill(signal = "SIGTERM") {
      if (!finished && !sent.has(signal)) {
        sent.add(signal);
        send(signalByte[signal], signal === "SIGKILL");
      }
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
  maxBytes = Infinity,
): Promise<Buffer> {
  let size = 0;
  const chunks: Uint8Array[] = [];
  for await (const chunk of exchange(invocation, input)) {
    const prefix = chunk.subarray(0, maxBytes - size);
    chunks.push(prefix);
    size += prefix.length;
    if (size >= maxBytes) break;
  }
  return Buffer.concat(chunks, size);
}

export function shellQuote(arg: string): string {
  return `'${arg.replaceAll("'", "'\\''")}'`;
}
