import { parseArgs } from "node:util";
import { type IsolationMode, isIsolationMode, isolationModes } from "@agentrail/hosted-runner";

export const runnerServiceOps = [
  "install",
  "uninstall",
  "start",
  "stop",
  "status",
  "logs",
] as const;
export type RunnerServiceOp = (typeof runnerServiceOps)[number];

export interface RunnerServiceArgs {
  op: RunnerServiceOp;
  url?: string;
  repoDir?: string;
  workspaceDir?: string;
  isolation?: IsolationMode;
  system?: boolean;
  dryRun?: boolean;
  json?: boolean;
  lines?: number;
}

const stringOption = { type: "string" } as const;
const booleanOption = { type: "boolean" } as const;

/** Options each operation accepts besides --help. */
const allowed: Record<RunnerServiceOp, readonly string[]> = {
  install: ["url", "repo-dir", "workspace-dir", "isolation", "system", "dry-run", "json"],
  uninstall: ["system", "dry-run", "json"],
  start: ["system", "dry-run", "json"],
  stop: ["system", "dry-run", "json"],
  status: ["system", "json"],
  logs: ["system", "lines", "json"],
};

const optionTypes = {
  url: stringOption,
  "repo-dir": stringOption,
  "workspace-dir": stringOption,
  isolation: stringOption,
  lines: stringOption,
  system: booleanOption,
  "dry-run": booleanOption,
  json: booleanOption,
} as const;

type ServiceParsed =
  | { ok: true; args: RunnerServiceArgs }
  | { ok: false; message: string }
  | "help";

export function parseRunnerServiceCommand([op, ...args]: readonly string[]): ServiceParsed {
  if (op === undefined || op === "help" || op === "--help" || op === "-h") return "help";
  const operation = runnerServiceOps.find((candidate) => candidate === op);
  if (!operation) {
    return { ok: false, message: `expected runner service ${runnerServiceOps.join(", ")}` };
  }
  try {
    const options: Record<string, typeof stringOption | typeof booleanOption> = {
      help: { ...booleanOption, short: "h" } as typeof booleanOption,
    };
    for (const name of allowed[operation]) {
      options[name] = optionTypes[name as keyof typeof optionTypes];
    }
    const { values } = parseArgs({ args, options });
    if (values.help) return "help";
    const text = (name: string) => {
      const value = values[name];
      return typeof value === "string" ? value : undefined;
    };
    for (const name of ["url", "repo-dir", "workspace-dir", "isolation"]) {
      const value = text(name);
      if (value === undefined) continue;
      if (!value.trim()) return { ok: false, message: `--${name} needs a value` };
      // biome-ignore lint/suspicious/noControlCharactersInRegex: rejecting control characters is the point.
      if (/[\u0000-\u001f\u007f]/.test(value)) {
        return { ok: false, message: `--${name} must not contain control characters` };
      }
    }
    const url = text("url");
    if (url !== undefined) {
      try {
        if (!/^https?:$/.test(new URL(url).protocol)) throw new Error("scheme");
      } catch {
        return { ok: false, message: "--url expects an http(s) origin" };
      }
    }
    const repoDir = text("repo-dir");
    const workspaceDir = text("workspace-dir");
    const isolation = text("isolation");
    if (isolation !== undefined && !isIsolationMode(isolation)) {
      return { ok: false, message: `--isolation expects ${isolationModes.join(", ")}` };
    }
    const rawLines = text("lines");
    const lines = rawLines === undefined ? undefined : Number(rawLines);
    if (rawLines !== undefined && (!/^\d+$/.test(rawLines) || !lines || lines > 100_000)) {
      return { ok: false, message: "--lines requires a whole number from 1 to 100000" };
    }
    return {
      ok: true,
      args: {
        op: operation,
        ...(url && { url }),
        ...(repoDir && { repoDir }),
        ...(workspaceDir && { workspaceDir }),
        ...(isolation && isIsolationMode(isolation) && { isolation }),
        ...(values.system && { system: true }),
        ...(values["dry-run"] && { dryRun: true }),
        ...(values.json && { json: true }),
        ...(lines && { lines }),
      },
    };
  } catch (error) {
    const unknown = /Unknown option '([^']+)'/.exec(String(error))?.[1];
    return {
      ok: false,
      message: unknown
        ? `${unknown} is not valid for runner service ${operation}`
        : `invalid runner service ${operation} options; see factory runner service --help`,
    };
  }
}

export const RUNNER_SERVICE_USAGE_LINE =
  "factory runner service <install|uninstall|start|stop|status|logs> [options]";
export const RUNNER_SERVICE_USAGE = `Run the runner as a background service that starts at login or boot.

  factory runner service install [--url <origin>] [--repo-dir <dir>] [--workspace-dir <dir>]
                                 [--isolation docker|native|preisolated] [--system]
                                 [--dry-run] [--json]
  factory runner service uninstall [--system] [--dry-run] [--json]
  factory runner service start [--system] [--dry-run] [--json]
  factory runner service stop [--system] [--dry-run] [--json]
  factory runner service status [--system] [--json]
  factory runner service logs [--lines <n>] [--system] [--json]

macOS installs a launchd LaunchAgent, Linux a systemd user unit (--system: a system unit
that runs as you), and Windows a logon Task Scheduler task. The service definition
never contains a token: it relies on stored runner credentials. On Linux an optional
environment file (~/.config/agentrail/runner.env, or /etc/agentrail/runner.env with
--system) can supply FACTORY_RUNNER_TOKEN. --dry-run prints what would be written and
run without changing anything. status exits 1 unless the service is running. logs prints
the last --lines lines (default 50).
`;
