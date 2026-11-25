/** Command-line options of `factory gate run`. */

export interface GateRunArgs {
  pr: number;
  /** "owner/name"; undefined means "from the git remote". */
  repo: string | undefined;
  /** Verify only if the head is still this commit. */
  headSha: string | undefined;
  ledgerOut: string | undefined;
  stateDir: string | undefined;
  isolation: "docker" | "local";
  /** Verify a head that was already verified, ignoring cached gate results. */
  rerun: boolean;
  /** The stored GitHub App to use when GITHUB_TOKEN is unset. */
  app: string | undefined;
  json: boolean;
}

export type GateParsed = { ok: true; args: GateRunArgs } | { ok: false; message: string } | "help";

/** Exit codes of `factory gate run`. */
export const GATE_EXIT = {
  /** Every mandatory gate passed (or the PR was skipped: not matched, a draft, closed, moved). */
  satisfied: 0,
  /** A mandatory gate failed: the change is wrong. */
  failed: 1,
  /** The command line or the credentials are wrong. */
  usage: 2,
  /** A gate kept erroring, needs a person (inconclusive), or verification itself broke. */
  error: 3,
} as const;

export function parseGateArgs(argv: readonly string[]): GateParsed {
  const [sub, ...rest] = argv;
  if (sub === undefined || sub === "-h" || sub === "--help" || sub === "help") return "help";
  if (sub !== "run") return { ok: false, message: `unknown gate command: ${sub} (try: gate run)` };
  const args: GateRunArgs = {
    pr: 0,
    repo: undefined,
    headSha: undefined,
    ledgerOut: undefined,
    stateDir: undefined,
    isolation: "docker",
    rerun: false,
    app: undefined,
    json: false,
  };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i] as string;
    const [flag, inline] = a.startsWith("--") && a.includes("=") ? a.split(/=(.*)/s) : [a];
    const value = () => (inline !== undefined ? inline : rest[++i]);
    const noValue = (name: string) =>
      inline !== undefined ? { ok: false as const, message: `${name} takes no value` } : undefined;
    switch (flag) {
      case "-h":
      case "--help":
        return "help";
      case "--pr": {
        const v = value();
        if (v === undefined || !/^[1-9]\d{0,9}$/.test(v))
          return { ok: false, message: "--pr needs a pull request number" };
        args.pr = Number(v);
        break;
      }
      case "--repo": {
        const v = value();
        if (!v || !/^[\w.-]+\/[\w.-]+$/.test(v))
          return { ok: false, message: "--repo needs owner/name" };
        args.repo = v;
        break;
      }
      case "--head": {
        const v = value();
        if (!v || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v))
          return { ok: false, message: "--head needs a full commit id" };
        args.headSha = v;
        break;
      }
      case "--ledger-out": {
        const v = value();
        if (!v) return { ok: false, message: "--ledger-out needs a file" };
        args.ledgerOut = v;
        break;
      }
      case "--state-dir": {
        const v = value();
        if (!v) return { ok: false, message: "--state-dir needs a directory" };
        args.stateDir = v;
        break;
      }
      case "--isolation": {
        const v = value();
        if (v !== "docker" && v !== "local")
          return { ok: false, message: "--isolation needs docker or local" };
        args.isolation = v;
        break;
      }
      case "--app": {
        const v = value();
        if (!v) return { ok: false, message: "--app needs the stored GitHub App's slug" };
        args.app = v;
        break;
      }
      case "--rerun": {
        const bad = noValue("--rerun");
        if (bad) return bad;
        args.rerun = true;
        break;
      }
      case "--json": {
        const bad = noValue("--json");
        if (bad) return bad;
        args.json = true;
        break;
      }
      default:
        return {
          ok: false,
          message: a.startsWith("-") ? `unknown option: ${a}` : `unexpected argument: ${a}`,
        };
    }
  }
  if (args.pr === 0) return { ok: false, message: "gate run needs --pr <number>" };
  return { ok: true, args };
}

export const GATE_USAGE_LINE =
  "factory gate run --pr <n> [--repo owner/name] [--ledger-out <file.jsonl>] [--state-dir <dir>]\n                   [--isolation docker|local] [--head <sha>] [--rerun] [--app <slug>] [--json]";

export const GATE_USAGE = `gate run  Verify one pull request: read .factory/ at its base revision, match it against the
          github.pull_request intake sources, run the matched workflow's gates in a verifier
          sandbox, and publish the evidence card as the "Factory gates" check run.
          Auth: GITHUB_TOKEN (GITHUB_API_URL for GitHub Enterprise), else a GitHub App stored
          by \`factory github-app create\`.

gate run options:
  --pr <n>              The pull request number.
  --repo owner/name     Default: the origin remote of the repository you are in.
  --ledger-out <file>   Write the run's ledger entry as JSONL (for \`factory ledger import\`).
  --state-dir <dir>     Record the run in this event store (the \`factory up\` state directory).
                        Default: an in-memory store, gone when the command ends.
  --isolation <kind>    docker (default) or local. local runs gate commands on this machine
                        with no isolation: only for trusted code or a throwaway CI machine.
  --head <sha>          Verify only if the PR's head is still this commit.
  --rerun               Verify a head that was already verified, ignoring cached results.
  --app <slug>          Which stored GitHub App to use when several are stored.
  --json                Print the result as JSON.

gate run exit codes: 0 satisfied, or skipped (not matched, draft, closed, head moved);
1 a mandatory gate failed; 2 usage or credentials; 3 a gate error, an inconclusive gate,
or verification itself failed. An already verified head exits with its earlier outcome's code.
`;
