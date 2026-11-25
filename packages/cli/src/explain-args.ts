/** Command-line options of `factory explain`. */

export interface ExplainArgs {
  /** A workflow (`name` or `name@version`) or a run id (`r_…`). */
  subject: string;
  /** A project directory or a `.factory` directory; undefined searches upward. */
  dir: string | undefined;
  /** The event store a run is read from; default the `factory up` state directory. */
  stateDir: string | undefined;
  json: boolean;
}

export type ExplainParsed =
  | { ok: true; args: ExplainArgs }
  | { ok: false; message: string }
  | "help";

/** Exit codes of `factory explain`. */
export const EXPLAIN_EXIT = {
  ok: 0,
  /** The workflow or run doesn't exist. */
  notFound: 1,
  usage: 2,
  /** The event store can't be opened. */
  error: 3,
} as const;

export const RUN_ID = /^r_[A-Za-z0-9]{1,40}$/;
const WORKFLOW_REF = /^[a-z0-9](?:[a-z0-9._-]{0,61}[a-z0-9])?(?:@[1-9][0-9]*)?$/;

export function parseExplainArgs(argv: readonly string[]): ExplainParsed {
  let subject: string | undefined;
  let dir: string | undefined;
  let stateDir: string | undefined;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    const [flag, inline] = a.startsWith("--") && a.includes("=") ? a.split(/=(.*)/s) : [a];
    if (flag === "-h" || flag === "--help") return "help";
    if (flag === "--json") {
      if (inline !== undefined) return { ok: false, message: "--json takes no value" };
      json = true;
    } else if (flag === "--state-dir") {
      const v = inline !== undefined ? inline : argv[++i];
      if (!v) return { ok: false, message: "--state-dir needs a directory" };
      stateDir = v;
    } else if (a.startsWith("-")) return { ok: false, message: `unknown option: ${a}` };
    else if (subject === undefined) subject = a;
    else if (dir === undefined) dir = a;
    else return { ok: false, message: `unexpected argument: ${a}` };
  }
  if (subject === undefined)
    return { ok: false, message: "explain needs a workflow (name or name@version) or a run id" };
  if (!RUN_ID.test(subject) && !WORKFLOW_REF.test(subject))
    return {
      ok: false,
      message: `${JSON.stringify(subject)} is neither a workflow (name or name@version) nor a run id (r_…)`,
    };
  if (stateDir !== undefined && !RUN_ID.test(subject))
    return { ok: false, message: "--state-dir only applies to a run id" };
  return { ok: true, args: { subject, dir, stateDir, json } };
}

export const EXPLAIN_USAGE_LINE =
  "factory explain <workflow | run id> [dir] [--state-dir <dir>] [--json]";

export const EXPLAIN_USAGE = `explain   Print every effective value of a workflow and the file and line that set it: the
          workflow itself, the templates it extends, factory.yaml's defaults and intake
          sources, the gate, approval, runner and profile files it names, and the engine's
          defaults. Given a run id, explain the workflow that run is pinned to, and say
          whether the digests match. Uses the recorded base commit when available locally.

explain options:
  --state-dir <dir>  For a run id: the event store to read (default: the \`factory up\` state
                     directory, .factory-local/ next to the nearest .factory/).
  --json             Print the explanation as JSON.

explain exit codes: 0 explained, 1 no such workflow or run, 2 usage, 3 the event store can't
be opened.
`;
