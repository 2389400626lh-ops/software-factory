import { parseArgs, USAGE } from "./args.ts";
import { defaultSeams } from "./defaults.ts";
import { formatHuman, formatJson } from "./format.ts";
import type { Seams } from "./seams.ts";
import { validateFactory } from "./validate.ts";

export const VERSION = "0.0.0";

export interface Io {
  cwd: string;
  seams?: Seams;
}

export interface Outcome {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs the CLI with no process side effects, so tests and the binary share one path. */
export function run(argv: readonly string[], io: Io): Outcome {
  const parsed = parseArgs(argv);
  switch (parsed.command) {
    case "help":
      return { code: 0, stdout: USAGE, stderr: "" };
    case "version":
      return { code: 0, stdout: `${VERSION}\n`, stderr: "" };
    case "error":
      return { code: 2, stdout: "", stderr: `factory: ${parsed.message}\n\n${USAGE}` };
    case "github-app":
      return {
        code: 2,
        stdout: "",
        stderr: "factory: github-app runs only from the factory binary\n",
      };
    case "up":
      // Long-running and asynchronous: bin.ts starts it with up() from up.ts.
      return { code: 2, stdout: "", stderr: "factory: `up` runs only from the factory binary\n" };
    case "gate":
    case "ledger":
      // Asynchronous: bin.ts runs them with gateRun() and ledgerImport().
      return {
        code: 2,
        stdout: "",
        stderr: `factory: \`${parsed.command}\` runs only from the factory binary\n`,
      };
    case "validate": {
      const report = validateFactory({
        dir: parsed.dir,
        kind: parsed.kind,
        cwd: io.cwd,
        seams: io.seams ?? defaultSeams(),
      });
      return {
        code: report.ok ? 0 : 1,
        stdout: parsed.json ? formatJson(report) : formatHuman(report),
        stderr: "",
      };
    }
  }
}
