/**
 * `factory team`: one directory change per run, POSTed to `TEAM_API_ROUTES.users` on the owner
 * socket. The server attaches the proof (`authenticatedBy: owner_socket`) and the directory
 * decides; this command only builds the body and explains the answer.
 */
import { TEAM_API_ROUTES } from "@agentrail/contracts";
import type { TeamArgs, TeamCommandBody } from "./team-args.ts";
import {
  describeAccessError,
  describeDirectoryRefusal,
  describeOtherStatus,
  ownerSocketPath,
  postOwner,
} from "./team-client.ts";

export interface TeamRuntime {
  cwd: string;
  out: (text: string) => void;
  err: (text: string) => void;
  /** How long to wait for `factory up`. Default: OWNER_SOCKET_TIMEOUT_MS. */
  timeoutMs?: number;
}

const roleList = (roles: readonly string[]) => roles.join(", ");

function describeIdentity(command: Extract<TeamCommandBody, { identity: unknown }>): string {
  const i = command.identity;
  switch (i.kind) {
    case "gitlab":
      return `GitLab ${i.origin}/${i.userId}`;
    case "bitbucket":
      return `Bitbucket ${i.accountUuid}`;
    case "saml":
      return `SAML ${i.issuer} / ${i.subject.value}`;
    case "oidc":
      return `OIDC ${i.issuer} / ${i.sub}`;
    case "github":
      return `GitHub ${i.login}${i.id !== undefined ? ` (${i.id})` : ""}`;
    case "tailnet":
      return `tailnet ${i.login}${i.id !== undefined ? ` (${i.id})` : ""}`;
    case "slack":
      return `Slack ${i.team}/${i.user}`;
    case "linear":
      return `Linear ${i.organization}/${i.user}`;
  }
}

/** What the command asks for, as the object of "may not …" and "couldn't …". */
function intent(command: TeamCommandBody): string {
  switch (command.kind) {
    case "initialize":
      return "create the team directory";
    case "add_user":
      return `add ${command.user.id}`;
    case "update_user":
      return `change ${command.id}'s display name`;
    case "set_roles":
      return `change ${command.id}'s roles`;
    case "bind_identity":
      return `bind an identity to ${command.id}`;
    case "unbind_identity":
      return `unbind an identity from ${command.id}`;
    case "deactivate_user":
      return `deactivate ${command.id}`;
    case "reactivate_user":
      return `reactivate ${command.id}`;
    case "set_default_role":
      return "change the default role";
    case "put_group":
      return `change group ${command.group.id}`;
    case "remove_group":
      return `remove group ${command.id}`;
    default:
      return "change the directory";
  }
}

/** The line printed when the change was accepted. */
function accepted(command: TeamCommandBody): string {
  switch (command.kind) {
    case "initialize":
      return `Team mode is on: the directory has ${command.id} as its first admin, bound to GitHub ${command.github.login} (${command.github.id}).\nFrom now on loopback is not the owner: open the web UI with \`factory login\`, and add people with \`factory team add\`.`;
    case "add_user":
      return `Added ${command.user.id} (${roleList(command.user.roles)})${command.user.identities?.length ? ` with ${command.user.identities.length} identit${command.user.identities.length === 1 ? "y" : "ies"}` : ""}.`;
    case "update_user":
      return `Updated the display name for ${command.id}.`;
    case "set_roles":
      return `${command.id}'s roles are now: ${roleList(command.roles)}.`;
    case "bind_identity":
      return `Bound ${describeIdentity(command)} to ${command.id}.`;
    case "unbind_identity":
      return `Unbound ${describeIdentity(command)} from ${command.id}.`;
    case "deactivate_user":
      return `Deactivated ${command.id}.`;
    case "reactivate_user":
      return `Reactivated ${command.id}.`;
    case "set_default_role":
      return command.role === "viewer" ? "Default role set to viewer." : "Default role cleared.";
    case "put_group": {
      const { group } = command;
      const n = group.members.length;
      return `Group ${group.id} now has ${n} member${n === 1 ? "" : "s"}${group.repos?.length ? ` and owns ${group.repos.join(", ")}` : ""}.`;
    }
    case "remove_group":
      return `Removed group ${command.id}.`;
    default:
      return "The directory accepted the change.";
  }
}

export async function teamCommand(args: TeamArgs, rt: TeamRuntime): Promise<number> {
  const socketPath = ownerSocketPath(rt.cwd, args.stateDir);
  const what = intent(args.command);
  const result = await postOwner(socketPath, TEAM_API_ROUTES.users, args.command, {
    ...(rt.timeoutMs !== undefined && { timeoutMs: rt.timeoutMs }),
  });
  if (!result.ok) {
    rt.err(`factory team ${args.sub}: ${result.error.message}\n`);
    return 1;
  }
  const { status, body } = result.value;
  if (status >= 200 && status < 300) {
    rt.out(`${accepted(args.command)}\n`);
    return 0;
  }
  let message: string | undefined;
  if (status === 404)
    message =
      args.command.kind === "initialize"
        ? "This factory up doesn't serve the team directory (no POST /api/v0/users route): update it to a version with team mode."
        : "This factory is in solo mode: it has no team directory yet. On the coordinator host, as its owner, run `factory team init --id <your.id> --github <login>:<numeric id>` first.";
  else if (status === 409)
    message =
      args.command.kind === "reactivate_user" &&
      body &&
      typeof body === "object" &&
      "code" in body &&
      body.code === "duplicate"
        ? `${args.command.id} is already active.`
        : describeDirectoryRefusal(body);
  else if (status === 401 || status === 403 || status === 503)
    message = describeAccessError(body, what);
  rt.err(`factory team ${args.sub}: ${message ?? describeOtherStatus(status, body, what)}\n`);
  return 1;
}
