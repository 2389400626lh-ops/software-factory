/** Command-line options of `factory plan`. */

export interface PlanArgs {
  /** A project directory or a `.factory` directory; undefined searches upward. */
  dir: string | undefined;
  /** The revision to compare with; undefined picks one (see `defaultBase`). */
  base: string | undefined;
  /** The revision to plan; undefined means the working tree. */
  head: string | undefined;
  format: "text" | "json" | "markdown";
  /** The "Factory config" check: also write the report to the job summary. */
  check: boolean;
  /** Post the report as the "Factory config" check run. */
  publish: boolean;
  /** "owner/name" for --publish; default GITHUB_REPOSITORY, then the origin remote. */
  repo: string | undefined;
  /** The commit the check run is attached to; default the --head commit. */
  sha: string | undefined;
}

export type PlanParsed = { ok: true; args: PlanArgs } | { ok: false; message: string } | "help";

/** Exit codes of `factory plan`. */
export const PLAN_EXIT = {
  /** The planned configuration validates (whether or not anything changes). */
  ok: 0,
  /** The planned configuration does not validate. */
  invalid: 1,
  usage: 2,
  /** Git or GitHub trouble: no repository, an unknown revision, a check run that wasn't posted. */
  error: 3,
} as const;

export function parsePlanArgs(argv: readonly string[]): PlanParsed {
  const args: PlanArgs = {
    dir: undefined,
    base: undefined,
    head: undefined,
    format: "text",
    check: false,
    publish: false,
    repo: undefined,
    sha: undefined,
  };
  let formats = 0;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    const [flag, inline] = a.startsWith("--") && a.includes("=") ? a.split(/=(.*)/s) : [a];
    const value = () => (inline !== undefined ? inline : argv[++i]);
    const noValue = () =>
      inline !== undefined ? { ok: false as const, message: `${flag} takes no value` } : undefined;
    switch (flag) {
      case "-h":
      case "--help":
        return "help";
      case "--base":
      case "--head": {
        const v = value();
        if (!v || v.startsWith("-"))
          return { ok: false, message: `${flag} needs a git revision` };
        if (flag === "--base") args.base = v;
        else args.head = v;
        break;
      }
      case "--repo": {
        const v = value();
        if (!v || !/^[\w.-]+\/[\w.-]+$/.test(v))
          return { ok: false, message: "--repo needs owner/name" };
        args.repo = v;
        break;
      }
      case "--sha": {
        const v = value();
        if (!v || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v))
          return { ok: false, message: "--sha needs a full commit id" };
        args.sha = v;
        break;
      }
      case "--json":
      case "--markdown": {
        const bad = noValue();
        if (bad) return bad;
        args.format = flag === "--json" ? "json" : "markdown";
        formats++;
        break;
      }
      case "--check":
      case "--publish": {
        const bad = noValue();
        if (bad) return bad;
        args.check = true;
        if (flag === "--publish") args.publish = true;
        break;
      }
      default:
        if (a.startsWith("-")) return { ok: false, message: `unknown option: ${a}` };
        if (args.dir !== undefined) return { ok: false, message: `unexpected argument: ${a}` };
        args.dir = a;
    }
  }
  if (formats > 1) return { ok: false, message: "use --json or --markdown, not both" };
  if (args.sha !== undefined && !args.publish)
    return { ok: false, message: "--sha only applies with --publish" };
  if (args.repo !== undefined && !args.publish)
    return { ok: false, message: "--repo only applies with --publish" };
  return { ok: true, args };
}

export const PLAN_USAGE_LINE =
  "factory plan [dir] [--base <rev>] [--head <rev>] [--json | --markdown]\n               [--check] [--publish [--repo owner/name] [--sha <commit>]]";

export const PLAN_USAGE = `plan      Show what a change to .factory/ changes in the effective configuration (after
          \`extends:\` and overlays), compared with a base revision: by document, and inside a
          document by the layer the change comes from. Offline; reads git objects only.

plan options:
  --base <rev>   The revision to compare with. Default: where HEAD left the default branch
                 (origin/HEAD, origin/main, origin/master, main, master), else HEAD.
  --head <rev>   Plan this revision's .factory/ instead of the working tree's. Nothing from
                 the revision is checked out or run.
  --json         Print the plan as JSON.
  --markdown     Print the plan as Markdown (what the check run shows).
  --check        The "Factory config" check: also write the report to the GitHub Actions job
                 summary (GITHUB_STEP_SUMMARY) when there is one.
  --publish      Post the report as the "Factory config" check run on GitHub. Implies --check.
                 Auth: GITHUB_TOKEN with checks: write (GITHUB_API_URL for GitHub Enterprise).
  --repo o/n     With --publish: the repository. Default GITHUB_REPOSITORY, else the origin remote.
  --sha <commit> With --publish: the commit the check run goes on. Default: the --head commit.

plan exit codes: 0 the planned configuration validates (with or without changes), 1 it does
not validate, 2 usage, 3 git or GitHub trouble (not a repository, an unknown revision, a check
run that could not be posted).
`;
