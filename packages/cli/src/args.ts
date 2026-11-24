export type Parsed =
  | { command: "validate"; dir: string | undefined; json: boolean }
  | { command: "help" }
  | { command: "version" }
  | { command: "error"; message: string };

export function parseArgs(argv: readonly string[]): Parsed {
  const args = [...argv];
  if (args.length === 0 || args[0] === "-h" || args[0] === "--help" || args[0] === "help") {
    return { command: "help" };
  }
  if (args[0] === "-v" || args[0] === "--version" || args[0] === "version") {
    return { command: "version" };
  }
  const command = args.shift();
  if (command !== "validate") {
    return { command: "error", message: `unknown command: ${command}` };
  }
  let json = false;
  let dir: string | undefined;
  for (const a of args) {
    if (a === "--json") json = true;
    else if (a === "-h" || a === "--help") return { command: "help" };
    else if (a.startsWith("-")) return { command: "error", message: `unknown option: ${a}` };
    else if (dir !== undefined) return { command: "error", message: `unexpected argument: ${a}` };
    else dir = a;
  }
  return { command: "validate", dir, json };
}

export const USAGE = `factory: the software factory CLI

Usage:
  factory validate [dir] [--json]

validate  Check .factory/ offline: schemas, references, extends chains and CEL expressions.
          dir is a project directory or a .factory directory; without it, the nearest
          .factory at or above the current directory is used.

Options:
  --json         Print the report as JSON.
  -h, --help     Show this help.
  -v, --version  Show the version.

Exit code: 0 when there are no errors (warnings never fail the run), 1 when there are errors,
2 when the command line is wrong.
`;
