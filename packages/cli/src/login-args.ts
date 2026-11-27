/** Command-line options of `factory login`. */

export interface LoginArgs {
  stateDir: string | undefined;
}

export type LoginParsed = { ok: true; args: LoginArgs } | { ok: false; message: string } | "help";

export function parseLoginArgs(argv: readonly string[]): LoginParsed {
  let stateDir: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    const [flag, inline] = a.startsWith("--") && a.includes("=") ? a.split(/=(.*)/s) : [a];
    if (flag === "-h" || flag === "--help" || flag === "help") return "help";
    if (flag === "--state-dir") {
      if (stateDir !== undefined) return { ok: false, message: "--state-dir can be given once" };
      const v = inline !== undefined ? inline : argv[++i];
      if (!v) return { ok: false, message: "--state-dir needs a directory" };
      stateDir = v;
    } else if (a.startsWith("-")) return { ok: false, message: `unknown option: ${a}` };
    else return { ok: false, message: `unexpected argument: ${a}` };
  }
  return { ok: true, args: { stateDir } };
}

export const LOGIN_USAGE_LINE = "factory login [--state-dir <dir>]";

export const LOGIN_USAGE = `login     Open the web UI as the host's owner, in team mode, on the coordinator or on your
          replica. Asks the running \`factory up\` over its owner socket (<state dir>/owner.sock)
          for a one-time link and prints it with when it expires (at most two minutes). Open it in
          your browser: it signs you in once and then stops working. The link is the secret: it
          isn't logged anywhere, so don't paste it elsewhere. In solo mode you need no login.

login options:
  --state-dir <dir>  The state directory of the \`factory up\` to talk to (default: .factory-local/
                     next to the nearest .factory/, as \`factory up\` picks it).

login exit codes: 0 the link was printed, 1 factory up refused or couldn't be reached, 2 usage.
`;
