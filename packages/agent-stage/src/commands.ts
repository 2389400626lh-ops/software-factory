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
};

export type CommandOptions = {
  /** Workspace-relative. */
  cwd?: string;
  /** The whole environment of the command. */
  env: Readonly<Record<string, string>>;
  stdin?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
};

const OUTPUT_LIMIT = 1024 * 1024;

async function drain(stream: AsyncIterable<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  for await (const chunk of stream) {
    if (text.length < OUTPUT_LIMIT) text += decoder.decode(chunk, { stream: true });
  }
  text += decoder.decode();
  return text.length > OUTPUT_LIMIT ? text.slice(0, OUTPUT_LIMIT) : text;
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
  try {
    const [stdout, stderr, exit] = await Promise.all([
      drain(proc.stdout),
      drain(proc.stderr),
      proc.exit.catch(() => ({ reason: "error" as const, code: null })),
    ]);
    return { code: exit.reason === "exit" ? exit.code : null, stdout, stderr };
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
