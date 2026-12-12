import type { HarnessEvent } from "@agentrail/harness";

export const runnerGates = [
  "protected_paths",
  "secret_scan",
  "tests",
  "typecheck",
  "lint",
] as const;
export type RunnerGate = (typeof runnerGates)[number];

export const isolationModes = ["docker", "native", "preisolated"] as const;
export type IsolationMode = (typeof isolationModes)[number];

export type RunnerAgent = "auto" | "claude" | "codex";
export type RunnerCheckMode = "auto" | "docker" | "host" | "skip";

export type Telemetry = {
  harness: "claude-code" | "codex" | "simulated";
  model?: string;
  activeMs: number;
  costUsd: number;
  inputTokens?: number;
  outputTokens?: number;
};

export interface Change {
  transcript?: string;
  telemetry?: Telemetry;
  diff: string;
  summary: string;
  evidence: Record<RunnerGate, string>;
  /** Gates whose check failed on the change and on the unmodified base (opt-in tolerance). */
  baselineFailures?: RunnerGate[];
  /** Commit the change was prepared against (may be newer than the operator's HEAD). */
  baseSha?: string;
  treeSha?: string;
  results?: Record<RunnerGate, "pass" | "inconclusive" | "skipped">;
}

export interface RunnerCapabilities {
  docker: boolean;
  claude: boolean;
  codex: boolean;
  os?: string;
}

export interface Job {
  runId: string;
  revision: number;
  leaseId?: string;
  title: string;
  body?: string;
  repo: string;
  feedback?: string;
}

export type Exec = (
  program: string,
  args: string[],
  cwd: string,
  signal: AbortSignal,
  input?: string,
  onChunk?: (data: Uint8Array) => void,
  env?: NodeJS.ProcessEnv,
) => Promise<string>;

export type CheckScriptRunner = (
  script: string,
  context: {
    repo: string;
    cwd: string;
    exec: Exec;
    signal: AbortSignal;
    platform: NodeJS.Platform;
    manager: string;
  },
) => Promise<string | void>;

export interface PrepareOptions {
  agent?: RunnerAgent;
  onEvent?: (event: HarnessEvent) => void;
  checks?: RunnerCheckMode;
  isolation?: IsolationMode;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** Host-supplied check executor for native isolation (e.g. @agentrail/runner-native). */
  runNativeCheck?: CheckScriptRunner;
  /** Maximum follow-up agent turns to fix genuine check regressions (default 1, 0 disables). */
  checkRepairAttempts?: number;
  /**
   * Accept a failing check when the unmodified base commit fails the same script. Off by default.
   * Tolerated gates are reported as `baselineFailures` and recorded as inconclusive, never as passes.
   */
  baselineTolerance?: boolean;
  /** Operator-facing progress messages (for example, a fresher base commit was selected). */
  log?: (message: string) => void;
}

export interface RunnerOptions extends PrepareOptions {
  url: string;
  token: string;
  repoDir?: string;
  once?: boolean;
  dryRun?: boolean;
  pollMs?: number;
  timeoutMs?: number;
  shutdownGraceMs?: number;
  agentTimeoutMs?: number;
}

export interface RunnerDeps {
  /** Schedule a one-shot lease timer and return its cancellation function. */
  scheduleLeaseTimer?: (callback: () => void, ms: number) => () => void;
  fetch?: (...args: Parameters<typeof fetch>) => Promise<Response>;
  exec?: Exec;
  /** Return matching local checkouts from the workspace's connected repositories. */
  cachedRepos?: (connected: readonly string[], signal: AbortSignal) => Promise<string[]>;
  capabilities?: RunnerCapabilities;
  signal?: AbortSignal;
  log?: (message: string) => void;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  runNativeCheck?: CheckScriptRunner;
}
