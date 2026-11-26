/** Command-line options of `factory simulate` and `factory replay`. */

export interface SimulateArgs {
  /** A project directory or a `.factory` directory; undefined searches upward. */
  dir: string | undefined;
  title: string;
  body: string | undefined;
  labels: string[];
  /** "owner/name". */
  repo: string | undefined;
  /** `name` or `name@version`; default the workflow the issue intake source starts. */
  workflow: string | undefined;
  /** A YAML scenario file. */
  scenario: string | undefined;
  json: boolean;
}

export type SimulateParsed =
  | { ok: true; args: SimulateArgs }
  | { ok: false; message: string }
  | "help";

const WORKFLOW_REF = /^[a-z0-9](?:[a-z0-9._-]{0,61}[a-z0-9])?(?:@[1-9][0-9]*)?$/;
const REPO = /^[\w.-]+\/[\w.-]+$/;

/** Splits `--flag=value` and `--flag value`; `undefined` value means it was missing. */
function* options(argv: readonly string[]) {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    const eq = a.startsWith("--") ? a.indexOf("=") : -1;
    const flag = eq === -1 ? a : a.slice(0, eq);
    const inline = eq === -1 ? undefined : a.slice(eq + 1);
    yield {
      arg: a,
      flag,
      inline,
      value: () => (inline !== undefined ? inline : argv[++i]),
    };
  }
}

export function parseSimulateArgs(argv: readonly string[]): SimulateParsed {
  const args: SimulateArgs = {
    dir: undefined,
    title: "",
    body: undefined,
    labels: [],
    repo: undefined,
    workflow: undefined,
    scenario: undefined,
    json: false,
  };
  let title: string | undefined;
  for (const o of options(argv)) {
    const need = (what: string) => {
      const v = o.value();
      return v === undefined || v === "" ? { error: `${o.flag} needs ${what}` } : { v };
    };
    if (o.flag === "-h" || o.flag === "--help") return "help";
    if (o.flag === "--json") {
      if (o.inline !== undefined) return { ok: false, message: "--json takes no value" };
      args.json = true;
    } else if (o.flag === "--title") {
      const r = need("a title");
      if ("error" in r) return { ok: false, message: r.error as string };
      title = r.v;
    } else if (o.flag === "--body") {
      const v = o.value();
      if (v === undefined) return { ok: false, message: "--body needs a text" };
      args.body = v;
    } else if (o.flag === "--labels" || o.flag === "--label") {
      const r = need("a comma-separated list of labels");
      if ("error" in r) return { ok: false, message: r.error as string };
      args.labels.push(
        ...(r.v as string)
          .split(",")
          .map((l) => l.trim())
          .filter((l) => l !== ""),
      );
    } else if (o.flag === "--repo") {
      const r = need("owner/name");
      if ("error" in r) return { ok: false, message: r.error as string };
      if (!REPO.test(r.v as string))
        return { ok: false, message: `--repo ${JSON.stringify(r.v)} is not owner/name` };
      args.repo = r.v;
    } else if (o.flag === "--workflow") {
      const r = need("a workflow (name or name@version)");
      if ("error" in r) return { ok: false, message: r.error as string };
      if (!WORKFLOW_REF.test(r.v as string))
        return {
          ok: false,
          message: `--workflow ${JSON.stringify(r.v)} is not a workflow (name or name@version)`,
        };
      args.workflow = r.v;
    } else if (o.flag === "--scenario") {
      const r = need("a YAML file");
      if ("error" in r) return { ok: false, message: r.error as string };
      args.scenario = r.v;
    } else if (o.arg.startsWith("-")) return { ok: false, message: `unknown option: ${o.arg}` };
    else if (args.dir !== undefined) return { ok: false, message: `unexpected argument: ${o.arg}` };
    else args.dir = o.arg;
  }
  if (title === undefined)
    return { ok: false, message: 'simulate needs --title "<the work item\'s title>"' };
  args.title = title;
  return { ok: true, args };
}

export const SIMULATE_USAGE_LINE =
  'factory simulate [dir] --title "<text>" [--body <text>] [--labels a,b] [--repo owner/name] [--workflow <name[@version]>] [--scenario <file.yaml>] [--json]';

export const SIMULATE_USAGE = `simulate  Walk a workflow for a work item without running anything: compile .factory/, then run
          the workflow engine over an in-memory log with a fake clock, where a scenario stands in
          for the agents, the gates, the people who approve and the effects. Prints the stages
          in the order they would run and the events a real run would record. No agent, sandbox
          or network is started, and nothing is written.

simulate options:
  --title <text>         The work item's title (required).
  --body <text>          Its description.
  --labels <a,b>         Its labels; repeatable. Risk rules read them (factory:high-risk).
  --repo <owner/name>    Its repository (default: the first of the issue source's filter.repos,
                         else acme/app).
  --workflow <name>      The workflow, as name or name@version. Default: the one factory.yaml's
                         issue intake source starts, else dev.issue-to-pr.
  --scenario <file>      A YAML file of what happens, each part optional:
                           triage:    { risk: medium, class: feature, summary: "…", question: "…" }
                           gates:     one entry per gate pass, in order: satisfied, failed, error,
                                      inconclusive, broken, or { outcome, gate, fingerprint }
                           approvals: per approval stage id, one decision per time it opens:
                                      approve, request_changes, reject, or { decision, comment }
                           agents:    per agent stage id, one entry per attempt: submit,
                                      { question: "…" }, { no_op: "…" }, { fail: "…" }, budget_exceeded
                           answers:   answers to the agents' questions, in order
                           effects:   per effector, one entry per try: ok, fail, retryable
                           change:    { paths: [...], lines_changed: 120, files_changed: 4 }
                         Without one: triage says low risk, every gate passes, every approval
                         approves and every effect succeeds.
  --json                 Print the result as JSON: { ok, workflow, workItem, status, reason, path,
                         actions, events, replayMatches }.

simulate exit codes: 0 simulated (whatever the run's outcome), 1 .factory/ doesn't validate or
compile, or there is no such workflow, 2 usage or an invalid scenario file.
`;

export interface ReplayArgs {
  /** A project directory, to find the default state directory from. */
  dir: string | undefined;
  /** The `factory up` state directory holding factory.sqlite. */
  stateDir: string | undefined;
  json: boolean;
}

export type ReplayParsed = { ok: true; args: ReplayArgs } | { ok: false; message: string } | "help";

export function parseReplayArgs(argv: readonly string[]): ReplayParsed {
  const args: ReplayArgs = { dir: undefined, stateDir: undefined, json: false };
  for (const o of options(argv)) {
    if (o.flag === "-h" || o.flag === "--help") return "help";
    if (o.flag === "--json") {
      if (o.inline !== undefined) return { ok: false, message: "--json takes no value" };
      args.json = true;
    } else if (o.flag === "--state-dir") {
      const v = o.value();
      if (!v) return { ok: false, message: "--state-dir needs a directory" };
      args.stateDir = v;
    } else if (o.arg.startsWith("-")) return { ok: false, message: `unknown option: ${o.arg}` };
    else if (args.dir !== undefined) return { ok: false, message: `unexpected argument: ${o.arg}` };
    else args.dir = o.arg;
  }
  return { ok: true, args };
}

/** Exit codes of `factory replay`. */
export const REPLAY_EXIT = { ok: 0, mismatch: 1, usage: 2, unreadable: 3 } as const;

export const REPLAY_USAGE_LINE = "factory replay [dir] [--state-dir <dir>] [--json]";

export const REPLAY_USAGE = `replay    Fold the event log of a factory state directory from scratch and compare every run's
          projection with the one stored, as the workflow engine's replay does. Reports each run
          that differs and the first value that does. The store is opened read-only and never
          written. A store a running \`factory up\` holds is refused (exit 3): stop it first.

replay options:
  --state-dir <dir>  The state directory (default: the \`factory up\` one, .factory-local/ next
                     to the nearest .factory/ at or above dir).
  --json             Print the result as JSON: { ok, store, events, runs, matching, differing[],
                     unprojected[], active }.

replay exit codes: 0 every projection matches, 1 one or more differ, 2 usage, 3 the store is
missing, held or can't be read.
`;
