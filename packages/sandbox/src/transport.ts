import { spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import {
  type ProcessExit,
  SandboxError,
  type SandboxProcess,
  type SandboxSignal,
} from "./index.ts";

export type TransportProcess = {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  kill(): void;
  exited: Promise<number | null>;
};

export type Invocation =
  | (() => TransportProcess)
  | {
      command: string;
      args: readonly string[];
      env?: NodeJS.ProcessEnv;
    };

export type TransportOptions = {
  stdin?: boolean;
};

export type Transport = (argv: readonly string[], options?: TransportOptions) => Invocation;

export const TRANSPORT_TIMEOUT_MS = 90_000;

const hostEnv = { PATH: process.env.PATH, HOME: process.env.HOME };

type ExchangeProcess = Omit<TransportProcess, "stdin"> & { stdin: Writable | null };

function launch(invocation: Invocation): TransportProcess {
  if (typeof invocation === "function") return invocation();
  const { command, args, env = hostEnv } = invocation;
  const child = spawn(command, args, { env, stdio: "pipe" });
  child.stdin.on("error", () => {});
  // If a consumer leaves early, the reader used here can be destroyed.
  child.stdout.on("error", () => {});
  child.stderr.on("error", () => {});
  const exited = new Promise<number | null>((resolve) => {
    child.once("error", () => resolve(null));
    child.once("exit", resolve);
  });
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    stderr: child.stderr,
    exited,
    kill: () => child.kill("SIGKILL"),
  };
}

function launchExchange(invocation: Invocation, hasInput: boolean): ExchangeProcess {
  if (typeof invocation === "function") return invocation();
  if (hasInput) return launch(invocation);
  const { command, args, env = hostEnv } = invocation;
  const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
  // If a consumer leaves early, the reader used here can be destroyed.
  child.stdout.on("error", () => {});
  child.stderr.on("error", () => {});
  const exited = new Promise<number | null>((resolve) => {
    child.once("error", () => resolve(null));
    child.once("exit", resolve);
  });
  return {
    stdin: null,
    stdout: child.stdout,
    stderr: child.stderr,
    exited,
    kill: () => child.kill("SIGKILL"),
  };
}

async function writeInput(
  source: AsyncIterable<Uint8Array>,
  stdin: Writable,
  killChild: () => void,
): Promise<{ ok: boolean; allWritten: boolean }> {
  let allWritten = false;
  try {
    for await (const chunk of source) {
      if (chunk.length === 0) continue;
      if (stdin.destroyed || stdin.writableEnded) throw new Error("stdin closed");
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          stdin.off("error", onError);
          stdin.off("close", onClose);
        };
        const onError = (err: unknown) => {
          cleanup();
          reject(err);
        };
        const onClose = () => {
          cleanup();
          reject(new Error("stdin closed"));
        };
        stdin.once("error", onError);
        stdin.once("close", onClose);
        stdin.write(chunk, (err) => {
          cleanup();
          if (err) reject(err);
          else resolve();
        });
      });
    }
    allWritten = true;
    if (!stdin.destroyed && !stdin.writableEnded) {
      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          stdin.off("finish", onFinish);
          stdin.off("error", onError);
          stdin.off("close", onClose);
        };
        const onFinish = () => {
          cleanup();
          resolve();
        };
        const onError = (err: unknown) => {
          cleanup();
          reject(err);
        };
        const onClose = () => {
          cleanup();
          resolve();
        };
        stdin.once("finish", onFinish);
        stdin.once("error", onError);
        stdin.once("close", onClose);
        stdin.end();
      });
    }
    return { ok: true, allWritten: true };
  } catch {
    stdin.destroy();
    if (!allWritten) killChild();
    return { ok: false, allWritten };
  }
}

// After the input frame, transport stdin carries signal requests until exit.
const signalByte = { SIGINT: "I", SIGTERM: "T", SIGKILL: "K" } as const;

export function supervised(
  invocation: Invocation,
  stdin: Uint8Array,
  timeoutMs?: number,
  interactive = false,
): SandboxProcess {
  const started = Date.now();
  const child = launch(invocation);
  const { exited } = child;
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
      watchdog = setTimeout(() => child.kill(), 5_000);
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
    child.stdin.destroy();
    if (timedOut) return { code: null, reason: "timeout" };
    if (code === null) return { code: null, reason: "error" };
    // 252 is the in-box supervisor's own deadline. Under load the host timer can fire after the
    // process has already exited, so a deadline that has passed counts even if our timer hasn't.
    const deadlinePassed = timeoutMs !== undefined && Date.now() - started >= timeoutMs;
    if (code === 252 && deadlinePassed) return { code: null, reason: "timeout" };
    if (code === 253 && sent.size) return { code: null, reason: "killed" };
    return { code, reason: "exit" };
  });

  return {
    ...(interactive
      ? {
          writeStdin(data: Uint8Array) {
            const header = Buffer.alloc(5);
            header[0] = 68;
            header.writeUInt32BE(data.length, 1);
            return new Promise<void>((resolve, reject) =>
              child.stdin.write(Buffer.concat([header, data]), (err) =>
                err ? reject(err) : resolve(),
              ),
            );
          },
        }
      : {}),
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
  timeoutMs = TRANSPORT_TIMEOUT_MS,
): AsyncGenerator<Uint8Array> {
  const child = launchExchange(invocation, input !== undefined);
  const { exited } = child;
  const stderrChunks: Buffer[] = [];
  let stderrBytes = 0;
  child.stderr.on("data", (chunk: Buffer | string) => {
    if (stderrBytes >= 512) return;
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    const slice = buf.subarray(0, 512 - stderrBytes);
    stderrChunks.push(slice);
    stderrBytes += slice.length;
  });
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<false>((resolve) => {
    timer = setTimeout(() => {
      timedOut = true;
      child.kill();
      child.stdin?.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      resolve(false);
    }, timeoutMs);
  });
  const sending = input
    ? child.stdin
      ? writeInput(input, child.stdin, () => child.kill())
      : Promise.resolve({ ok: false, allWritten: false })
    : Promise.resolve(child.stdin?.end()).then(() => ({ ok: true, allWritten: true }));
  try {
    // A CLI can leave its stdio open or stall while reading input. The same deadline covers both.
    try {
      yield* child.stdout;
    } catch (error) {
      if (!timedOut) throw error;
    }
    const success = await Promise.race([
      deadline,
      Promise.all([exited, sending]).then(
        ([code, sent]) => code === 0 && (sent.ok || sent.allWritten),
      ),
    ]);
    if (timedOut) throw new SandboxError("timeout", "Sandbox transport operation timed out");
    if (!success) {
      const detail = Buffer.concat(stderrChunks)
        .toString("utf8")
        .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, "$1***@")
        .replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "[redacted]")
        .replace(
          /\b(?:gh[pousr]_[A-Za-z0-9_]+|sk-[A-Za-z0-9_-]+|AKIA[0-9A-Z]{16})\b/g,
          "[redacted]",
        )
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 200);
      throw new SandboxError(
        "unavailable",
        detail
          ? `Sandbox transport operation failed: ${detail}`
          : "Sandbox transport operation failed",
      );
    }
  } finally {
    child.stdin?.destroy();
    child.kill();
    await Promise.race([exited, deadline]);
    clearTimeout(timer);
  }
}

export async function capture(
  invocation: Invocation,
  input?: AsyncIterable<Uint8Array>,
  maxBytes = Infinity,
  timeoutMs?: number,
): Promise<Buffer> {
  let size = 0;
  const chunks: Uint8Array[] = [];
  for await (const chunk of exchange(invocation, input, timeoutMs)) {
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
