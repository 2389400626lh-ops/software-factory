/** Command-line options of `factory team` (ADR-0015's command table). */
import type {
  DirectoryCommand,
  Group,
  Identity,
  Role,
  TeamInitCommand,
} from "@agentrail/contracts";

/** `factory team init` sends `TeamInitCommand` (the API contract); every other subcommand a `DirectoryCommand`. */
export type { TeamInitCommand };

export type TeamCommandBody = DirectoryCommand | TeamInitCommand;

export interface TeamArgs {
  /** The subcommand as typed. */
  sub: TeamSub;
  command: TeamCommandBody;
  stateDir: string | undefined;
}

export type TeamParsed = { ok: true; args: TeamArgs } | { ok: false; message: string } | "help";

export const TEAM_SUBCOMMANDS = [
  "init",
  "add",
  "update",
  "role",
  "bind",
  "unbind",
  "deactivate",
  "reactivate",
  "default-role",
  "group",
] as const;
export type TeamSub = (typeof TEAM_SUBCOMMANDS)[number];

const ROLES: readonly Role[] = ["admin", "maintainer", "approver", "requester", "viewer"];
// The patterns of schemas/v1beta1/user.schema.json, checked here so a typo gets a message that
// names the flag instead of a 400 from the server.
const USER_ID = /^(?=[a-z0-9._-]*[._])[a-z0-9]+(?:[._-][a-z0-9]+)*$/;
const GROUP_ID = /^[a-z0-9](?:[a-z0-9._/-]{0,126}[a-z0-9])?$/;
const GITHUB_LOGIN = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/;
const DECIMAL_ID = /^[1-9][0-9]{0,19}$/;
const SLACK_TEAM = /^[TE][A-Z0-9]{2,}$/;
const SLACK_USER = /^[UW][A-Z0-9]{2,}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REPO_GLOB = /^[A-Za-z0-9_.*-]+\/[A-Za-z0-9_.*-]+$/;

type Fail = { ok: false; message: string };
const fail = (message: string): Fail => ({ ok: false, message });

function userId(text: string | undefined, what: string): string | Fail {
  if (text === undefined || text === "") return fail(`${what} needs a directory user id`);
  if (!USER_ID.test(text))
    return fail(
      `${what}: "${text}" is not a directory user id: lowercase letters and digits joined by '.', '_' or '-', with at least one '.' or '_' (alice.chen, ops_bot)`,
    );
  return text;
}

function roles(texts: readonly string[]): Role[] | Fail {
  const out: Role[] = [];
  for (const text of texts.flatMap((t) => t.split(","))) {
    const role = text.trim();
    if (!ROLES.includes(role as Role))
      return fail(`unknown role "${role}": use ${ROLES.join(", ")}`);
    if (!out.includes(role as Role)) out.push(role as Role);
  }
  return out;
}

/** `login`, or `login:<numeric id>`. */
function github(text: string): (Identity & { kind: "github" }) | Fail {
  const [login, id, extra] = text.split(":");
  if (extra !== undefined || !login || !GITHUB_LOGIN.test(login) || login.length > 39)
    return fail(`--github needs login or login:<numeric id> (octocat:583231), not "${text}"`);
  if (id === undefined) return { kind: "github", login };
  if (!DECIMAL_ID.test(id) || !Number.isSafeInteger(Number(id)))
    return fail(`--github ${text}: the id after ':' must be GitHub's numeric user id`);
  return { kind: "github", login, id: Number(id) };
}

/** `login`, or `login:<numeric user id>`; the login may itself hold ':' only before the id. */
function tailnet(text: string): Identity | Fail {
  const at = text.lastIndexOf(":");
  const tail = at < 0 ? "" : text.slice(at + 1);
  const [login, id] =
    at > 0 && DECIMAL_ID.test(tail) ? [text.slice(0, at), tail] : [text, undefined];
  if (login === "" || login.length > 254)
    return fail(`--tailnet needs login or login:<user id> (alice@example.com:67890)`);
  return id === undefined ? { kind: "tailnet", login } : { kind: "tailnet", login, id };
}

function slack(text: string): Identity | Fail {
  const [team, user, extra] = text.split("/");
  if (extra !== undefined || !team || !user || !SLACK_TEAM.test(team) || !SLACK_USER.test(user))
    return fail(`--slack needs <team id>/<user id> (T0ACME42/U0PRIYA7), not "${text}"`);
  return { kind: "slack", team, user };
}

function linear(text: string): Identity | Fail {
  const [organization, user, extra] = text.split("/");
  if (extra !== undefined || !organization || !user || !UUID.test(organization) || !UUID.test(user))
    return fail(`--linear needs <organization uuid>/<user uuid>, not "${text}"`);
  return { kind: "linear", organization, user };
}

const IDENTITY_FLAGS: Readonly<Record<string, (text: string) => Identity | Fail>> = {
  "--github": github,
  "--tailnet": tailnet,
  "--slack": slack,
  "--linear": linear,
};

function budget(text: string | undefined, flag: string): number | Fail {
  const n = text === undefined ? Number.NaN : Number(text);
  if (text === undefined || text.trim() === "" || !Number.isFinite(n) || n < 0)
    return fail(`${flag} needs a dollar amount (25 or 12.50)`);
  return n;
}

const isFail = (v: unknown): v is Fail =>
  typeof v === "object" && v !== null && (v as { ok?: unknown }).ok === false;

/** Splits argv into flags (repeatable, in order) and positionals. `--flag=value` works too. */
function split(
  argv: readonly string[],
  valued: ReadonlySet<string>,
  bare: ReadonlySet<string>,
): { flags: [string, string][]; positionals: string[] } | Fail | "help" {
  const flags: [string, string][] = [];
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "-h" || a === "--help") return "help";
    if (!a.startsWith("-") || a === "-") {
      positionals.push(a);
      continue;
    }
    const [flag, inline] = a.startsWith("--") && a.includes("=") ? a.split(/=(.*)/s) : [a];
    if (flag === undefined) return fail(`unknown option: ${a}`);
    if (bare.has(flag)) {
      if (inline !== undefined) return fail(`${flag} takes no value`);
      flags.push([flag, ""]);
    } else if (valued.has(flag)) {
      const value = inline !== undefined ? inline : argv[++i];
      if (value === undefined) return fail(`${flag} needs a value`);
      flags.push([flag, value]);
    } else return fail(`unknown option: ${a}`);
  }
  return { flags, positionals };
}

export function parseTeamArgs(argv: readonly string[]): TeamParsed {
  const [first, ...rest] = argv;
  if (first === undefined) return fail(`team needs a subcommand: ${TEAM_SUBCOMMANDS.join(", ")}`);
  if (first === "-h" || first === "--help" || first === "help") return "help";
  if (!TEAM_SUBCOMMANDS.includes(first as TeamSub))
    return fail(`unknown team subcommand: ${first} (use ${TEAM_SUBCOMMANDS.join(", ")})`);
  const sub = first as TeamSub;
  const valued = new Set([
    "--state-dir",
    ...(sub === "init" ? ["--id", "--github", "--name"] : []),
    ...(sub === "add" ? ["--role", "--name", ...Object.keys(IDENTITY_FLAGS)] : []),
    ...(sub === "update" ? ["--name"] : []),
    ...(sub === "bind" || sub === "unbind" ? Object.keys(IDENTITY_FLAGS) : []),
    ...(sub === "deactivate" ? ["--reason"] : []),
    ...(sub === "group" ? ["--name", "--member", "--repo", "--daily-usd", "--monthly-usd"] : []),
  ]);
  const bare = new Set(sub === "group" ? ["--remove"] : []);
  const parts = split(rest, valued, bare);
  if (parts === "help") return "help";
  if (isFail(parts)) return parts;
  const { flags, positionals } = parts;
  const all = (flag: string) => flags.filter(([f]) => f === flag).map(([, v]) => v);
  const once = (flag: string): string | undefined | Fail => {
    const values = all(flag);
    return values.length > 1 ? fail(`${flag} can be given once`) : values[0];
  };
  const stateDir = once("--state-dir");
  if (isFail(stateDir)) return stateDir;
  if (stateDir === "") return fail("--state-dir needs a directory");
  const done = (command: TeamCommandBody): TeamParsed => ({
    ok: true,
    args: { sub, command, stateDir },
  });
  const identities = (): Identity[] | Fail => {
    const out: Identity[] = [];
    for (const [flag, value] of flags) {
      const parse = IDENTITY_FLAGS[flag];
      if (!parse) continue;
      const identity = parse(value);
      if (isFail(identity)) return identity;
      out.push(identity);
    }
    return out;
  };
  const name = () => {
    const n = once("--name");
    return isFail(n)
      ? n
      : n === undefined
        ? undefined
        : n.trim() === ""
          ? fail("--name needs a name")
          : n;
  };

  switch (sub) {
    case "init": {
      if (positionals.length) return fail(`unexpected argument: ${positionals[0]}`);
      const id = once("--id");
      if (isFail(id)) return id;
      const user = userId(id, "team init --id");
      if (isFail(user)) return user;
      const gh = once("--github");
      if (isFail(gh)) return gh;
      if (gh === undefined)
        return fail(
          "team init needs --github <login>:<numeric id>: the first admin is bound by their GitHub account's id",
        );
      const identity = github(gh);
      if (isFail(identity)) return identity;
      if (identity.id === undefined)
        return fail(
          `team init --github ${gh}: add your numeric GitHub id (${gh}:<id>); an admin must be bound by it`,
        );
      const displayName = name();
      if (isFail(displayName)) return displayName;
      return done({
        kind: "initialize",
        id: user,
        github: { kind: "github", login: identity.login, id: identity.id },
        ...(displayName !== undefined && { displayName }),
      });
    }
    case "add": {
      const [id, ...extra] = positionals;
      if (extra.length) return fail(`unexpected argument: ${extra[0]}`);
      const user = userId(id, "team add");
      if (isFail(user)) return user;
      const roleTexts = all("--role");
      if (!roleTexts.length)
        return fail(
          `team add needs --role (${ROLES.join(", ")}; repeat it or separate with commas)`,
        );
      const granted = roles(roleTexts);
      if (isFail(granted)) return granted;
      const bound = identities();
      if (isFail(bound)) return bound;
      const displayName = name();
      if (isFail(displayName)) return displayName;
      return done({
        kind: "add_user",
        user: {
          id: user,
          roles: granted,
          ...(displayName !== undefined && { displayName }),
          ...(bound.length > 0 && { identities: bound }),
        },
      });
    }
    case "update":
    case "reactivate": {
      const [id, ...extra] = positionals;
      if (extra.length) return fail(`unexpected argument: ${extra[0]}`);
      const user = userId(id, `team ${sub}`);
      if (isFail(user)) return user;
      if (sub === "reactivate") return done({ kind: "reactivate_user", id: user });
      const displayName = name();
      if (isFail(displayName)) return displayName;
      if (displayName === undefined || [...displayName].length > 200)
        return fail("team update needs --name with 1 to 200 characters");
      return done({ kind: "update_user", id: user, displayName });
    }
    case "default-role": {
      const [role] = positionals;
      if (positionals.length !== 1 || (role !== "viewer" && role !== "none"))
        return fail("team default-role needs viewer or none");
      return done({ kind: "set_default_role", role: role === "viewer" ? role : null });
    }
    case "role": {
      const [id, ...roleTexts] = positionals;
      const user = userId(id, "team role");
      if (isFail(user)) return user;
      if (!roleTexts.length)
        return fail(
          `team role needs the user's roles after the id (${ROLES.join(", ")}); they replace the current ones`,
        );
      const granted = roles(roleTexts);
      if (isFail(granted)) return granted;
      return done({ kind: "set_roles", id: user, roles: granted });
    }
    case "bind":
    case "unbind": {
      const [id, ...extra] = positionals;
      if (extra.length) return fail(`unexpected argument: ${extra[0]}`);
      const user = userId(id, `team ${sub}`);
      if (isFail(user)) return user;
      const bound = identities();
      if (isFail(bound)) return bound;
      if (bound.length !== 1)
        return fail(
          `team ${sub} needs exactly one identity: --github, --tailnet, --slack or --linear`,
        );
      return done({
        kind: sub === "bind" ? "bind_identity" : "unbind_identity",
        id: user,
        identity: bound[0] as Identity,
      });
    }
    case "deactivate": {
      const [id, ...extra] = positionals;
      if (extra.length) return fail(`unexpected argument: ${extra[0]}`);
      const user = userId(id, "team deactivate");
      if (isFail(user)) return user;
      const reason = once("--reason");
      if (isFail(reason)) return reason;
      if (reason === undefined || reason.trim() === "")
        return fail("team deactivate needs --reason: it is recorded with the change");
      return done({ kind: "deactivate_user", id: user, reason });
    }
    case "group": {
      const [id, ...extra] = positionals;
      if (extra.length) return fail(`unexpected argument: ${extra[0]}`);
      if (id === undefined || !GROUP_ID.test(id))
        return fail(
          id === undefined
            ? "team group needs a group id"
            : `team group: "${id}" is not a group id: lowercase letters, digits, '.', '_', '-' and '/' (platform, acme/web)`,
        );
      if (all("--remove").length) {
        if (flags.some(([f]) => f !== "--remove" && f !== "--state-dir"))
          return fail("team group --remove takes no other options");
        return done({ kind: "remove_group", id });
      }
      const members: string[] = [];
      for (const m of all("--member").flatMap((t) => t.split(","))) {
        const member = userId(m.trim(), "--member");
        if (isFail(member)) return member;
        if (!members.includes(member)) members.push(member);
      }
      const repos = all("--repo").flatMap((t) => t.split(","));
      for (const repo of repos)
        if (!REPO_GLOB.test(repo))
          return fail(`--repo needs owner/name, globs allowed (acme/*), not "${repo}"`);
      const displayName = name();
      if (isFail(displayName)) return displayName;
      const budgets: NonNullable<Group["budgets"]> = {};
      for (const [flag, key] of [
        ["--daily-usd", "daily"],
        ["--monthly-usd", "monthly"],
      ] as const) {
        const text = once(flag);
        if (isFail(text)) return text;
        if (text === undefined) continue;
        const usd = budget(text, flag);
        if (isFail(usd)) return usd;
        budgets[key] = { maxCostUsd: usd };
      }
      const group: Group = {
        id,
        members,
        ...(displayName !== undefined && { displayName }),
        ...(repos.length > 0 && { repos: [...new Set(repos)] }),
        ...(Object.keys(budgets).length > 0 && { budgets }),
      };
      return done({ kind: "put_group", group });
    }
  }
}

export const TEAM_USAGE_LINE = `factory team <${TEAM_SUBCOMMANDS.join("|")}> ... [--state-dir <dir>]`;

export const TEAM_USAGE = `team      Manage the team directory: who may do what (ADR-0015). Each command is one change,
          sent to the running \`factory up\` over its owner socket (<state dir>/owner.sock), which
          only the host's owner can open. The directory records it as an event.

  factory team init --id <your.id> --github <login>:<numeric id> [--name <display name>]
          On the coordinator host, as its owner: switch from solo mode to team mode. Creates the
          directory with you as its first admin, bound to your GitHub account by its numeric id
          (\`gh api user --jq .id\` prints it). Until someone runs it, nothing changes.
  factory team add <user.id> --role <role>[,<role>] [--name <display name>] [<identity>]...
          Add a user with the roles given.
  factory team update <user.id> --name <display name>
          Change a user's display name.
  factory team role <user.id> <role>...
          Replace a user's roles with the ones given.
  factory team bind <user.id> <identity>
  factory team unbind <user.id> <identity>
          Bind an identity to a user, or unbind it. An identity names one user at a time: unbind
          it from one before binding it to another.
  factory team deactivate <user.id> --reason <text>
          The user keeps their history but can do nothing.
  factory team reactivate <user.id>
          Restore a deactivated user's access.
  factory team default-role <viewer|none>
          Grant viewer access to unlisted tailnet users, or require directory membership.
  factory team group <group.id> [--name <name>] [--member <user.id>]... [--repo <owner/name>]...
                     [--daily-usd <n>] [--monthly-usd <n>]
          Create or replace a group: list every member, repository and budget it should have.
  factory team group <group.id> --remove
          Remove a group.

  User ids are lowercase, with at least one '.' or '_' (alice.chen, ops_bot), and never change.
  Roles: ${ROLES.join(", ")}.
  Admin implies maintainer; maintainer implies approver and requester; approver and requester
  imply viewer.
  Identities:
    --github <login>[:<numeric id>]    --tailnet <login>[:<user id>]
    --slack <team id>/<user id>        --linear <organization uuid>/<user uuid>
  Admins, maintainers and approvers must be bound by stable ids: a GitHub or tailnet identity
  needs its numeric id.

team options:
  --state-dir <dir>  The state directory of the \`factory up\` to talk to (default: .factory-local/
                     next to the nearest .factory/, as \`factory up\` picks it).

team exit codes: 0 the change was accepted, 1 it was refused or factory up couldn't be reached,
2 usage.
`;
