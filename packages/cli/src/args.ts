import { GATE_USAGE, GATE_USAGE_LINE, type GateRunArgs, parseGateArgs } from "./gate-args.ts";
import { APP_USAGE } from "./github-app.ts";
import {
  LEDGER_USAGE,
  LEDGER_USAGE_LINE,
  type LedgerImportArgs,
  parseLedgerArgs,
} from "./ledger-args.ts";
import { isRecordKind, KINDS, type Kind, RECORD_KINDS } from "./seams.ts";
import { parseUpArgs, UP_USAGE, UP_USAGE_LINE, type UpArgs } from "./up-args.ts";

export type Parsed =
  | { command: "github-app"; argv: string[] }
  | { command: "validate"; dir: string | undefined; json: boolean; kind: Kind | undefined }
  | { command: "up"; args: UpArgs }
  | { command: "gate"; args: GateRunArgs }
  | { command: "ledger"; args: LedgerImportArgs }
  | { command: "help" }
  | { command: "version" }
  | { command: "error"; message: string };

const ALL_KINDS: readonly string[] = [...KINDS, ...RECORD_KINDS];

export function parseArgs(argv: readonly string[]): Parsed {
  const args = [...argv];
  if (args.length === 0 || args[0] === "-h" || args[0] === "--help" || args[0] === "help") {
    return { command: "help" };
  }
  if (args[0] === "-v" || args[0] === "--version" || args[0] === "version") {
    return { command: "version" };
  }
  const command = args.shift();
  if (command === "github-app")
    return args.includes("--help") ? { command: "help" } : { command, argv: args };
  if (command === "up") {
    const up = parseUpArgs(args);
    if (up === "help") return { command: "help" };
    return up.ok ? { command: "up", args: up.args } : { command: "error", message: up.message };
  }
  if (command === "gate") {
    const gate = parseGateArgs(args);
    if (gate === "help") return { command: "help" };
    return gate.ok
      ? { command: "gate", args: gate.args }
      : { command: "error", message: gate.message };
  }
  if (command === "ledger") {
    const ledger = parseLedgerArgs(args);
    if (ledger === "help") return { command: "help" };
    return ledger.ok
      ? { command: "ledger", args: ledger.args }
      : { command: "error", message: ledger.message };
  }
  if (command !== "validate") {
    return { command: "error", message: `unknown command: ${command}` };
  }
  let json = false;
  let dir: string | undefined;
  let kind: Kind | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--json") json = true;
    else if (a === "-h" || a === "--help") return { command: "help" };
    else if (a === "--kind" || a.startsWith("--kind=")) {
      const value = a === "--kind" ? args[++i] : a.slice("--kind=".length);
      if (value === undefined || !ALL_KINDS.includes(value)) {
        return {
          command: "error",
          message: `--kind needs one of: ${ALL_KINDS.join(", ")}`,
        };
      }
      kind = (KINDS.find((k) => k === value) ?? (isRecordKind(value) ? value : undefined)) as Kind;
    } else if (a.startsWith("-")) return { command: "error", message: `unknown option: ${a}` };
    else if (dir !== undefined) return { command: "error", message: `unexpected argument: ${a}` };
    else dir = a;
  }
  return { command: "validate", dir, json, kind };
}

export const USAGE = `factory: the software factory CLI

Usage:
  factory validate [dir] [--json]
  factory validate <file.yaml> [--kind <Kind>] [--json]
  ${UP_USAGE_LINE}
  ${APP_USAGE}
  ${GATE_USAGE_LINE}
  ${LEDGER_USAGE_LINE}

validate  Check .factory/ offline: schemas, references, extends chains and CEL expressions.
          dir is a project directory or a .factory directory; without it, the nearest
          .factory at or above the current directory is used.
          Given one YAML file, check just that file. Its kind comes from --kind or its
          \`kind:\` field; runtime records (Event, InboxItem, ...) have none, so they need --kind.

Options:
  --json         Print the report as JSON.
  --kind <Kind>  The schema for a single file: ${ALL_KINDS.join(", ")}.
  -h, --help     Show this help.
  -v, --version  Show the version.

validate exit code: 0 when there are no errors (warnings never fail the run), 1 when there are
errors, 2 when the command line is wrong.

${UP_USAGE}
${GATE_USAGE}
${LEDGER_USAGE}`;
