/** Running one command in the sandbox and keeping its output. */
import type { Sandbox } from "@agentrail/sandbox";
import { messageOf } from "./errors.ts";

export type CommandResult = {
  /** Exit code; null when the command was killed, timed out or never started. */
  code: number | null;
  stdout: string;
  stderr: string;
  /** Set when the sandbox could not run the command at all. */
  error?: string;
  /** Why there is no exit code: the sandbox's time limit, a kill, or a lost process. */
  reason?: "killed" | "timeout" | "error";
};

export type CommandOptions = {
  /** Workspace-relative. */
  cwd?: string;
  /** The whole environment of the command. */
  env: Readonly<Record<string, string>>;
  stdin?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** How much of each stream to keep, in characters. Default `OUTPUT_LIMIT`. */
  outputLimit?: number;
  /** Which end of a stream over the limit to keep. Default `head`. */
  keep?: "head" | "tail";
};

/** A stream this long may have been cut: `runCommand` keeps no more of it. */
export const OUTPUT_LIMIT = 1024 * 1024;

async function drain(stream: AsyncIterable<Uint8Array>, limit: number): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of stream) {
    if (text.length < limit) text += decoder.decode(chunk, { stream: true });
  }
  text += decoder.decode();
  return text.length > limit ? text.slice(0, limit) : text;
}

/** What `keep: "tail"` returns for a cut stream whose kept end holds no whole line. */
export const LINE_TOO_LONG = "[output dropped: a line longer than the kept end of the stream]";

/**
 * The end of a stream, for a command whose last lines say why it failed.
 *
 * A cut stream starts in the middle of a line, and that first piece is dropped, never returned:
 * it may be half a secret, which no redaction can recognise. So what comes back is whole lines
 * only, and a caller that redacts it sees every secret in it complete.
 */
async function drainTail(stream: AsyncIterable<Uint8Array>, limit: number): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  let cut = false;
  const trim = () => {
    text = text.slice(-limit);
    cut = true;
  };
  for await (const chunk of stream) {
    text += decoder.decode(chunk, { stream: true });
    if (text.length > 2 * limit) trim();
  }
  text += decoder.decode();
  if (text.length > limit) trim();
  if (!cut) return text;
  const lineEnd = text.search(/[\r\n]/);
  // No line end: all that is left is the end of one long line, with nothing whole to keep.
  return lineEnd === -1 ? LINE_TOO_LONG : text.slice(lineEnd + 1);
}

export async function runCommand(
  sandbox: Sandbox,
  argv: readonly string[],
  options: CommandOptions,
): Promise<CommandResult> {
  if (options.signal?.aborted) return { code: null, stdout: "", stderr: "", error: "stopped" };
  let proc: Awaited<ReturnType<Sandbox["exec"]>>;
  try {
    proc = await sandbox.exec(argv, {
      cwd: options.cwd ?? ".",
      env: options.env,
      envMode: "replace",
      ...(options.stdin !== undefined ? { stdin: options.stdin } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    });
  } catch (error) {
    return { code: null, stdout: "", stderr: "", error: messageOf(error) };
  }
  const onAbort = () => {
    void proc.kill("SIGKILL").catch(() => {});
  };
  if (options.signal?.aborted) onAbort();
  else options.signal?.addEventListener("abort", onAbort, { once: true });
  const limit = options.outputLimit ?? OUTPUT_LIMIT;
  const read = options.keep === "tail" ? drainTail : drain;
  try {
    const [stdout, stderr, exit] = await Promise.all([
      read(proc.stdout, limit),
      read(proc.stderr, limit),
      proc.exit.catch(() => ({ reason: "error" as const, code: null })),
    ]);
    return exit.reason === "exit"
      ? { code: exit.code, stdout, stderr }
      : { code: null, stdout, stderr, reason: exit.reason };
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
  }
}

/** The last non-empty lines of a command's stderr, for an error message. */
export function tail(text: string, lines = 5): string {
  return text
    .split("\n")
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .slice(-lines)
    .join(" | ");
}
