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

export interface Change {
  diff: string;
  summary: string;
  evidence: Record<RunnerGate, string>;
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
) => Promise<string>;

export type CheckScriptRunner = (
  script: string,
  context: {
    repo: string;
    cwd: string;
    exec: Exec;
    signal: AbortSignal;
    platform: NodeJS.Platform;
  },
) => Promise<string | void>;

export interface PrepareOptions {
  isolation?: IsolationMode;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  /** Host-supplied check executor for native isolation (e.g. @agentrail/runner-native). */
  runNativeCheck?: CheckScriptRunner;
}

export interface RunnerOptions {
  url: string;
  token: string;
  repoDir?: string;
  once?: boolean;
  dryRun?: boolean;
  pollMs?: number;
  isolation?: IsolationMode;
  shutdownGraceMs?: number;
  agentTimeoutMs?: number;
}

export interface RunnerDeps {
  fetch?: typeof fetch;
  exec?: Exec;
  capabilities?: RunnerCapabilities;
  signal?: AbortSignal;
  log?: (message: string) => void;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  runNativeCheck?: CheckScriptRunner;
}
