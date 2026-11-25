/** Command-line options of `factory ledger import`. */

export interface LedgerImportArgs {
  file: string;
  stateDir: string | undefined;
  json: boolean;
}

export type LedgerParsed =
  | { ok: true; args: LedgerImportArgs }
  | { ok: false; message: string }
  | "help";

export function parseLedgerArgs(argv: readonly string[]): LedgerParsed {
  const [sub, ...rest] = argv;
  if (sub === undefined || sub === "-h" || sub === "--help" || sub === "help") return "help";
  if (sub !== "import")
    return { ok: false, message: `unknown ledger command: ${sub} (try: ledger import)` };
  let file: string | undefined;
  let stateDir: string | undefined;
  let json = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i] as string;
    const [flag, inline] = a.startsWith("--") && a.includes("=") ? a.split(/=(.*)/s) : [a];
    if (flag === "-h" || flag === "--help") return "help";
    if (flag === "--json") {
      if (inline !== undefined) return { ok: false, message: "--json takes no value" };
      json = true;
    } else if (flag === "--state-dir") {
      const v = inline !== undefined ? inline : rest[++i];
      if (!v) return { ok: false, message: "--state-dir needs a directory" };
      stateDir = v;
    } else if (a.startsWith("-")) return { ok: false, message: `unknown option: ${a}` };
    else if (file !== undefined) return { ok: false, message: `unexpected argument: ${a}` };
    else file = a;
  }
  if (file === undefined) return { ok: false, message: "ledger import needs a .jsonl file" };
  return { ok: true, args: { file, stateDir, json } };
}

export const LEDGER_USAGE_LINE = "factory ledger import <file.jsonl> [--state-dir <dir>] [--json]";

export const LEDGER_USAGE = `ledger import  Import ledger entries (such as a GitHub Action's \`factory gate run --ledger-out\`)
          into the local event store, as ledger.entry_imported events. Importing the same
          file twice changes nothing. Bad lines are reported and skipped.

ledger import options:
  --state-dir <dir>  The event store (default: the \`factory up\` state directory, .factory-local/
                     next to the nearest .factory/).
  --json             Print the import report as JSON.

ledger import exit codes: 0 imported (bad lines are reported, not fatal), 1 nothing in the file
could be read, 2 usage.
`;
