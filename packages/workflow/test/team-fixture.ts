/**
 * A team's directory for the dispatcher's tests (ADR-0015): the directory's domain composed into
 * the workflow engine, an owner, and one person per role, each bound to a GitHub account with its
 * numeric id and to a tailnet user with its stable id. Synthetic: no real account.
 */
import { approvalPolicies } from "@agentrail/approvals";
import type {
  DirectoryAuthentication,
  GithubIdentity,
  Identity,
  Principal,
  Role,
  TailnetIdentity,
} from "@agentrail/contracts";
import {
  type DirectorySnapshot,
  directoryDomain,
  directoryView,
  type TeamCommand,
} from "@agentrail/directory";
import {
  type ApprovalPolicies,
  userActor,
  type WorkflowEngine,
  type WorkflowEngineOptions,
} from "../src/index.ts";

export const person = (id: string): Principal => ({ kind: "user", id });
const github = (login: string, id: number): GithubIdentity & { id: number } => ({
  kind: "github",
  login,
  id,
});
export const tailnet = (login: string, id: string): TailnetIdentity => ({
  kind: "tailnet",
  login,
  id,
});

export const OLIVIA = person("olivia.owner");
export const PRIYA = person("priya.patel");
export const DEV = person("dev.shah");
export const RHEA = person("rhea.reviewer");
export const MAX = person("max.maintainer");
export const VIK = person("vik.viewer");

export const PROOF = {
  olivia: github("olivia", 1),
  priya: github("priya", 2),
  rhea: github("rhea", 3),
  max: github("max", 4),
  dev: github("dev", 5),
  vik: github("vik", 6),
  socket: { kind: "owner_socket" },
} as const satisfies Record<string, DirectoryAuthentication>;

/** Each person's tailnet user, as WhoIs on a worker's factory-net names them. */
export const NODE = {
  olivia: tailnet("olivia@example.test", "101"),
  priya: tailnet("priya@example.test", "102"),
  rhea: tailnet("rhea@example.test", "103"),
  max: tailnet("max@example.test", "104"),
  dev: tailnet("dev@example.test", "105"),
  vik: tailnet("vik@example.test", "106"),
} as const;

/** How `factory up` gives the engine the directory: its domain, and a view of its row. */
export const directoryOption: NonNullable<WorkflowEngineOptions["directory"]> = {
  domain: directoryDomain(),
  view: (views) =>
    views.directory ? directoryView(views.directory as DirectorySnapshot) : undefined,
  approvals: (directory) => approvalPolicies({ directory }) as ApprovalPolicies,
};

/** Directory changes on `engine`, as the admin on the owner socket. */
export function teamAdmin(engine: WorkflowEngine) {
  let keys = 0;
  return async (command: TeamCommand) => {
    const result = await engine.core.handle({
      key: `directory:${++keys}:${command.kind}`,
      stream: "directory",
      actor: userActor(OLIVIA),
      body: { ...command, authenticatedBy: PROOF.socket } as never,
    });
    if (!result.ok) throw new Error(result.error);
  };
}

/** The directory every team test starts from: the owner, and one person per role. */
export async function seedTeam(engine: WorkflowEngine) {
  const admin = teamAdmin(engine);
  await admin({ kind: "initialize", id: OLIVIA.id, github: { ...PROOF.olivia } });
  await admin({ kind: "bind_identity", id: OLIVIA.id, identity: NODE.olivia });
  const add = (who: Principal, roles: Role[], identities: Identity[], displayName?: string) =>
    admin({
      kind: "add_user",
      user: { id: who.id, roles, identities, ...(displayName ? { displayName } : {}) },
    });
  await add(PRIYA, ["requester"], [PROOF.priya, NODE.priya], "Priya Patel");
  await add(DEV, ["requester"], [PROOF.dev, NODE.dev]);
  await add(RHEA, ["approver"], [PROOF.rhea, NODE.rhea]);
  await add(MAX, ["maintainer"], [PROOF.max, NODE.max]);
  await add(VIK, ["viewer"], [PROOF.vik, NODE.vik]);
  return admin;
}
