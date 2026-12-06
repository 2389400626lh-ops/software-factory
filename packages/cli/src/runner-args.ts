import { parseArgs } from "node:util";
import { type IsolationMode, isIsolationMode, isolationModes } from "@agentrail/hosted-runner";

export type RunnerArgs =
  | { op: "doctor"; url?: string; json?: boolean }
  | { op: "status"; workspaceDir?: string; json?: boolean }
  | {
      op: "run";
      url?: string;
      token?: string;
      repoDir?: string;
      workspaceDir?: string;
      isolation?: IsolationMode;
      dryRun?: boolean;
      once?: boolean;
      pollMs?: number;
    };

const stringOption = { type: "string" } as const;
const booleanOption = { type: "boolean" } as const;

type RunnerParsed = { ok: true; args: RunnerArgs } | { ok: false; message: string } | "help";

export function parseRunnerCommand([op, ...args]: readonly string[]): RunnerParsed {
  if (op === undefined || op === "help" || op === "--help" || op === "-h") return "help";
  if (op !== "run" && op !== "doctor" && op !== "status") {
    return { ok: false, message: "expected runner run, doctor, or status" };
  }
  try {
    const helpOption = { ...booleanOption, short: "h" };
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
        "dry-run": booleanOption,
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
      once,
      "dry-run": dryRun,
      "poll-ms": rawPoll,
    } = values;
    if ([url, token, repoDir, workspaceDir].some((value) => value !== undefined && !value.trim())) {
      return { ok: false, message: "runner options require nonempty values" };
    }
    if (isolation !== undefined && !isIsolationMode(isolation)) {
      return { ok: false, message: `--isolation expects ${isolationModes.join(", ")}` };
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
        ...(once && { once }),
        ...(dryRun && { dryRun }),
        ...(pollMs && { pollMs }),
      },
    };
  } catch {
    return { ok: false, message: `invalid runner ${op} options; see factory runner --help` };
  }
}

export const RUNNER_USAGE_LINE = "factory runner <run|doctor|status> [options]";
export const RUNNER_USAGE = `Run and inspect a local runner connected to a hosted workspace.

  factory runner run [--url <origin>] [--token <token>] [--repo-dir <dir>]
                     [--workspace-dir <dir>] [--isolation docker|native|preisolated]
                     [--dry-run] [--once] [--poll-ms <ms>]
  factory runner doctor [--url <origin>] [--json]
  factory runner status [--workspace-dir <dir>] [--json]

Run in the foreground. With no --repo-dir, use the workspace cache and preview
jobs whose repository is unavailable. The cache defaults to ~/.agentrail/workspaces
on POSIX and %LOCALAPPDATA%\\Agentrail\\workspaces on Windows.
--dry-run always previews. --once polls once.
Run options fall back to FACTORY_URL, FACTORY_RUNNER_TOKEN, FACTORY_REPO_DIR,
FACTORY_WORKSPACE_DIR, and FACTORY_ISOLATION. FACTORY_PREISOLATED=1 selects
preisolated when no isolation is set. The default is docker.
`;
