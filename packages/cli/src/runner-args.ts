import { parseArgs } from "node:util";
import {
  type IsolationMode,
  isIsolationMode,
  isolationModes,
  type RunnerAgent,
  type RunnerCheckMode,
} from "@agentrail/hosted-runner";

export type RunnerArgs =
  | { op: "doctor"; url?: string; json?: boolean }
  | { op: "login"; url: string; name?: string; noOpen?: boolean; json?: boolean }
  | { op: "enroll"; url: string; token?: string; name?: string; json?: boolean }
  | { op: "logout"; url?: string; json?: boolean }
  | { op: "status"; workspaceDir?: string; json?: boolean }
  | {
      op: "run";
      url?: string;
      token?: string;
      repoDir?: string;
      workspaceDir?: string;
      isolation?: IsolationMode;
      agent?: RunnerAgent;
      checks?: RunnerCheckMode;
      baselineTolerance?: boolean;
      dryRun?: boolean;
      once?: boolean;
      pollMs?: number;
    };

const stringOption = { type: "string" } as const;
const booleanOption = { type: "boolean" } as const;

const runnerOps = ["run", "doctor", "status", "login", "enroll", "logout"] as const;
const isRunnerOp = (op: string): op is RunnerArgs["op"] =>
  (runnerOps as readonly string[]).includes(op);

type RunnerParsed = { ok: true; args: RunnerArgs } | { ok: false; message: string } | "help";

export function parseRunnerCommand([op, ...args]: readonly string[]): RunnerParsed {
  if (op === undefined || op === "help" || op === "--help" || op === "-h") return "help";
  if (!isRunnerOp(op)) {
    return { ok: false, message: "expected runner run, login, enroll, logout, doctor, or status" };
  }
  try {
    const helpOption = { ...booleanOption, short: "h" };
    if (op === "login" || op === "enroll" || op === "logout") {
      const { values } = parseArgs({
        args,
        options: {
          help: helpOption,
          url: stringOption,
          json: booleanOption,
          ...(op !== "logout" && { name: stringOption }),
          ...(op === "login" && { "no-open": booleanOption }),
          ...(op === "enroll" && { token: stringOption }),
        },
      });
      if (values.help) return "help";
      const { url, json } = values;
      const name = values.name as string | undefined;
      const token = values.token as string | undefined;
      if ([url, name, token].some((value) => value !== undefined && !value.trim()))
        return { ok: false, message: "runner options require nonempty values" };
      if (op === "logout")
        return { ok: true, args: { op, ...(url && { url }), ...(json && { json }) } };
      if (!url) return { ok: false, message: `runner ${op} requires --url <origin>` };
      if (name !== undefined && name.trim().length > 64)
        return { ok: false, message: "--name must be at most 64 characters" };
      const common = { url, ...(name && { name: name.trim() }), ...(json && { json }) };
      return op === "login"
        ? { ok: true, args: { op, ...common, ...(values["no-open"] && { noOpen: true }) } }
        : { ok: true, args: { op, ...common, ...(token && { token }) } };
    }
    if (op === "doctor") {
      const {
        values: { help, url, json },
      } = parseArgs({
        args,
        options: { help: helpOption, url: stringOption, json: booleanOption },
      });
      if (help) return "help";
      if (url !== undefined && !url.trim()) return { ok: false, message: "--url needs an origin" };
      return { ok: true, args: { op, ...(url && { url }), ...(json && { json }) } };
    }
    if (op === "status") {
      const {
        values: { help, "workspace-dir": workspaceDir, json },
      } = parseArgs({
        args,
        options: { help: helpOption, "workspace-dir": stringOption, json: booleanOption },
      });
      if (help) return "help";
      if (workspaceDir !== undefined && !workspaceDir.trim())
        return { ok: false, message: "--workspace-dir needs a path" };
      return {
        ok: true,
        args: { op, ...(workspaceDir && { workspaceDir }), ...(json && { json }) },
      };
    }
    const { values } = parseArgs({
      args,
      options: {
        help: helpOption,
        url: stringOption,
        "workspace-dir": stringOption,
        token: stringOption,
        "repo-dir": stringOption,
        isolation: stringOption,
        agent: stringOption,
        checks: stringOption,
        "skip-checks": booleanOption,
        "dry-run": booleanOption,
        "allow-baseline-failures": booleanOption,
        once: booleanOption,
        "poll-ms": stringOption,
      },
    });
    if (values.help) return "help";
    const {
      url,
      token,
      "repo-dir": repoDir,
      "workspace-dir": workspaceDir,
      isolation,
      agent: rawAgent,
      checks: rawChecks,
      "skip-checks": skipChecks,
      once,
      "dry-run": dryRun,
      "allow-baseline-failures": allowBaselineFailures,
      "poll-ms": rawPoll,
    } = values;
    if ([url, token, repoDir, workspaceDir].some((value) => value !== undefined && !value.trim())) {
      return { ok: false, message: "runner options require nonempty values" };
    }
    if (isolation !== undefined && !isIsolationMode(isolation)) {
      return { ok: false, message: `--isolation expects ${isolationModes.join(", ")}` };
    }
    if (
      rawAgent !== undefined &&
      rawAgent !== "auto" &&
      rawAgent !== "claude" &&
      rawAgent !== "codex"
    ) {
      return { ok: false, message: "--agent expects auto, claude, or codex" };
    }
    const checks = skipChecks ? "skip" : rawChecks;
    if (
      checks !== undefined &&
      checks !== "auto" &&
      checks !== "docker" &&
      checks !== "host" &&
      checks !== "skip"
    ) {
      return { ok: false, message: "--checks expects auto, docker, host, or skip" };
    }
    const pollMs = rawPoll === undefined ? undefined : Number(rawPoll);
    if (rawPoll !== undefined && (!/^\d+$/.test(rawPoll) || !pollMs || pollMs > 2_147_483_647)) {
      return { ok: false, message: "--poll-ms requires a whole number from 1 to 2147483647" };
    }
    return {
      ok: true,
      args: {
        op,
        ...(url && { url }),
        ...(token && { token }),
        ...(repoDir && { repoDir }),
        ...(workspaceDir && { workspaceDir }),
        ...(isolation && { isolation }),
        ...(rawAgent && { agent: rawAgent }),
        ...(checks && { checks }),
        ...(once && { once }),
        ...(dryRun && { dryRun }),
        ...(allowBaselineFailures && { baselineTolerance: true }),
        ...(pollMs && { pollMs }),
      },
    };
  } catch {
    return { ok: false, message: `invalid runner ${op} options; see factory runner --help` };
  }
}

export const RUNNER_USAGE_LINE = "factory runner <run|login|enroll|logout|doctor|status> [options]";
export const RUNNER_USAGE = `Run and inspect a local runner connected to a hosted workspace.

  factory runner login --url <origin> [--name <name>] [--no-open] [--json]
  factory runner enroll --url <origin> --token <sfe_token> [--name <name>] [--json]
  factory runner logout [--url <origin>] [--json]
  factory runner run [--url <origin>] [--token <token>] [--repo-dir <dir>]
                     [--workspace-dir <dir>] [--isolation docker|native|preisolated]
                     [--agent auto|claude|codex] [--checks auto|docker|host|skip | --skip-checks]
                     [--allow-baseline-failures]
                     [--dry-run] [--once] [--poll-ms <ms>]
  factory runner doctor [--url <origin>] [--json]
  factory runner status [--workspace-dir <dir>] [--json]

login opens the workspace in your browser to approve this runner by a short
code. enroll spends a one-time sfe_ token from the workspace's runner page
(or FACTORY_ENROLL_TOKEN). Both save the runner credential in the OS keychain
(macOS) or a private file (~/.config/agentrail/runner-credentials.json, or
%LOCALAPPDATA%\\Agentrail\\runner-credentials.json on Windows; FACTORY_CONFIG_DIR
overrides the directory). run uses the saved credential when no token is given.
logout revokes the runner and forgets the credential.

Run in the foreground. With no --repo-dir, use the workspace cache. Jobs fail when
the repository is unavailable. The cache defaults to ~/.agentrail/workspaces
on POSIX and %LOCALAPPDATA%\\Agentrail\\workspaces on Windows.
--dry-run checks the connection without claiming work. --once polls once.
Host scripts require --isolation preisolated in a disposable environment.
Skipped checks cannot satisfy mandatory gates.
Run options fall back to FACTORY_URL, FACTORY_RUNNER_TOKEN, FACTORY_REPO_DIR,
FACTORY_WORKSPACE_DIR, and FACTORY_ISOLATION. FACTORY_PREISOLATED=1 selects
preisolated when no isolation is set. The default is docker.
`;
