/** Command-line options of `factory up`. */

export const DEFAULT_PORT = 7347;

export interface UpArgs {
  verify?: boolean;
  repos?: string[];
  app?: string;
  githubToken?: boolean;
  port: number;
  stateDir: string | undefined;
  webDir: string | undefined;
  demo: boolean;
  /** Print one JSON line on stdout once the server listens (`--ready-json`). */
  readyJson?: boolean;
  /** Stop when this process exits (`--parent-pid`). */
  parentPid?: number;
}

export type UpParsed = { ok: true; args: UpArgs } | { ok: false; message: string } | "help";

export function parseUpArgs(argv: readonly string[]): UpParsed {
  const args: UpArgs = { port: DEFAULT_PORT, stateDir: undefined, webDir: undefined, demo: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    const [flag, inline] = a.startsWith("--") && a.includes("=") ? a.split(/=(.*)/s) : [a];
    const value = () => (inline !== undefined ? inline : argv[++i]);
    switch (flag) {
      case "-h":
      case "--help":
        return "help";
      case "--verify":
        if (inline !== undefined) return { ok: false, message: "--verify takes no value" };
        args.verify = true;
        break;
      case "--repo": {
        const v = value();
        if (!v || !/^[\w.-]+\/[\w.-]+$/.test(v))
          return { ok: false, message: "--repo needs owner/name" };
        args.repos ??= [];
        args.repos.push(v);
        break;
      }
      case "--github-token":
        if (inline !== undefined) return { ok: false, message: "--github-token takes no value" };
        args.githubToken = true;
        break;
      case "--app": {
        const v = value();
        if (!v || v.startsWith("-")) return { ok: false, message: "--app needs a slug" };
        args.app = v;
        break;
      }
      case "--demo":
        if (inline !== undefined) return { ok: false, message: "--demo takes no value" };
        args.demo = true;
        break;
      case "--ready-json":
        if (inline !== undefined) return { ok: false, message: "--ready-json takes no value" };
        args.readyJson = true;
        break;
      case "--parent-pid": {
        const v = value();
        if (v === undefined || !/^[1-9]\d{0,9}$/.test(v) || Number(v) > 2 ** 31 - 1)
          return { ok: false, message: "--parent-pid needs a process id (a positive number)" };
        args.parentPid = Number(v);
        break;
      }
      case "--port": {
        const v = value();
        if (v === undefined || !/^\d{1,5}$/.test(v) || Number(v) > 65535)
          return {
            ok: false,
            message: "--port needs a number from 0 to 65535 (0 picks a free port)",
          };
        args.port = Number(v);
        break;
      }
      case "--state-dir": {
        const v = value();
        if (!v) return { ok: false, message: "--state-dir needs a directory" };
        args.stateDir = v;
        break;
      }
      case "--web-dir": {
        const v = value();
        if (!v) return { ok: false, message: "--web-dir needs a directory" };
        args.webDir = v;
        break;
      }
      default:
        return {
          ok: false,
          message: a.startsWith("-") ? `unknown option: ${a}` : `unexpected argument: ${a}`,
        };
    }
  }
  if (args.githubToken && args.app) return { ok: false, message: "Choose --app or --github-token" };
  if ((args.repos || args.app || args.githubToken) && !args.verify)
    return { ok: false, message: "--repo, --app and --github-token require --verify" };
  if (args.demo && args.verify) return { ok: false, message: "Choose --demo or --verify" };
  return { ok: true, args };
}

export const UP_USAGE_LINE =
  "factory up [--port <n>] [--state-dir <dir>] [--web-dir <dir>] [--ready-json] [--parent-pid <pid>] [--demo | --verify [--repo owner/name]... [--app slug | --github-token]]";

export const UP_USAGE = `up        Start the local factory: the coordinator's HTTP API and the web app on
          http://127.0.0.1:<port>, over the event store in the state directory.
          Stop it with Ctrl+C.

up options:
  --port <n>         Port on 127.0.0.1 (default ${DEFAULT_PORT}; 0 picks a free port).
  --state-dir <dir>  Where the event store lives (default: .factory-local/ next to the
                     nearest .factory/ at or above the current directory, else in it).
  --web-dir <dir>    The built web app (default: apps/web/dist of this checkout).
  --verify           Poll pull requests. --repo owner/name is repeatable; --app selects a stored App.
  --github-token     Use GITHUB_TOKEN even when an App is stored. Requires checks:write.
  --demo             Serve demo verification runs from an in-memory store. Nothing is
                     written to the state directory.
  --ready-json       Once listening, also print one JSON line on stdout for programs that
                     start the factory: {"event":"ready","url":…,"port":…,"version":…}.
  --parent-pid <pid> Shut down when process <pid> exits (for an app that supervises it).
`;
