/**
 * The sandbox seam. An exec driver needs exactly this from a sandbox: start a
 * process with a given argv, env and cwd, read its output as it streams, learn
 * how it exited, and signal it.
 *
 * P0-06 (`packages/sandbox`) builds the `Sandbox` interface in parallel. A
 * sandbox satisfies this seam with a thin wrapper around its own exec call, so
 * this package never depends on `packages/sandbox` and the two can be joined
 * after merge without changing either contract.
 */

export type ProcessSignal = "SIGINT" | "SIGTERM" | "SIGKILL";

export interface SpawnSpec {
  /** Executable path or name, resolved inside the sandbox. */
  readonly command: string;
  readonly args: readonly string[];
  /** Working directory inside the sandbox. */
  readonly cwd: string;
  /**
   * The complete environment of the child. Nothing is inherited from the
   * host or from the sandbox agent's own env. This is what keeps developer
   * config and credentials out of the box (§5.4 harness isolation, §5.6).
   */
  readonly env: Readonly<Record<string, string>>;
  /** Written to the child's stdin, which is then closed. Absent: stdin is closed at once. */
  readonly stdin?: string;
}

export interface ProcessExit {
  /** Exit code, or null when the process ended by signal. */
  readonly code: number | null;
  /** Signal name (`SIGTERM`, …) when the process ended by signal. */
  readonly signal: string | null;
}

export interface RunningProcess {
  /** OS pid where the sandbox exposes one. Informational only. */
  readonly pid?: number;
  /**
   * Raw stdout bytes as they arrive. Chunk boundaries are arbitrary: a chunk
   * may hold half a line or half a UTF-8 character. Ends when stdout closes.
   */
  readonly stdout: AsyncIterable<Uint8Array>;
  /** Raw stderr bytes, same rules as stdout. */
  readonly stderr: AsyncIterable<Uint8Array>;
  /** Resolves once, when the process has exited. Never rejects. */
  readonly exit: Promise<ProcessExit>;
  /** Sends a signal. A no-op after exit. Never throws. */
  kill(signal: ProcessSignal): void;
}

export type SpawnResult =
  | { readonly ok: true; readonly process: RunningProcess }
  | { readonly ok: false; readonly error: { readonly message: string } };

export interface ProcessRunner {
  spawn(spec: SpawnSpec): Promise<SpawnResult>;
}
