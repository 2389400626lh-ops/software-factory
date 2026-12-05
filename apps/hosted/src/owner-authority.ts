import type { RunRegistry } from "@agentrail/broker";
import type { RunDetailResponse } from "@agentrail/contracts";
import type { factorySessions } from "@agentrail/factory-mcp";
import type { DeviceMembership, NodeGrant } from "@agentrail/sync";
import type { Workspace } from "./model.ts";
import type { HostedDirectory } from "./scim.ts";

/** Persist with the authenticated enrollment, session or delegated run. */
export type OwnerCredential = { userId: string; generation?: string | undefined };
type Directory = Pick<HostedDirectory, "eligible">;
function live(directory: Directory, owner: OwnerCredential | undefined) {
  return !!owner && directory.eligible(owner.userId, owner.generation);
}

export function ownerBrokerRuns(
  runs: RunRegistry,
  directory: Directory,
  lookup: (runId: string, jti: string) => OwnerCredential | undefined,
): RunRegistry {
  return {
    ...runs,
    status(runId, jti, leaseId, exp) {
      return live(directory, lookup(runId, jti)) ? runs.status(runId, jti, leaseId, exp) : "ended";
    },
  };
}
export function ownerDeviceMembership(
  directory: Directory,
  enrollment: (
    binding: Parameters<DeviceMembership["grant"]>[0],
  ) => Promise<{ grant: NodeGrant; owner: OwnerCredential } | undefined>,
): Pick<DeviceMembership, "grant"> {
  return {
    async grant(binding) {
      const record = await enrollment(binding);
      if (record && live(directory, record.owner)) return record.grant;
    },
  };
}

/** Both scheduler lookup and MCP authentication read the same owner binding. */
export function ownerMcpSessions(
  sessions: ReturnType<typeof factorySessions>,
  directory: Directory,
  lookup: (runId: string) => OwnerCredential | undefined,
): ReturnType<typeof factorySessions> {
  return {
    ...sessions,
    async heldFor(runId, tx) {
      const worker = await sessions.heldFor(runId, tx);
      return live(directory, lookup(runId)) ? worker : undefined;
    },
    async authenticate(token) {
      const session = await sessions.authenticate(token);
      return session && live(directory, lookup(session.runId)) ? session : undefined;
    },
    async forWorker(worker, tx) {
      const session = await sessions.forWorker(worker, tx);
      return session && live(directory, lookup(session.runId)) ? session : undefined;
    },
  };
}

/** Compose provider introspection with the owner recorded at delegated-token
 * issuance. An unknown token cannot inherit an active user's authority. */
export function ownerGrantActive(
  directory: Directory,
  introspect: (token: string) => Promise<OwnerCredential | undefined>,
) {
  return async (token: string) => live(directory, await introspect(token));
}

export function runOwnerEligible(
  directory: Directory | undefined,
  r: RunDetailResponse,
  stamp?: string,
) {
  const owner = r.workItem?.requester;
  return !directory || (owner?.kind === "user" && directory.eligible(owner.id, stamp));
}
export function approvalEligible(
  directory: Directory | undefined,
  a: NonNullable<RunDetailResponse["approvals"]>[number],
  workspace: Workspace,
  stamp?: string,
) {
  const approvals = a.decisions.filter((d) => d.decision === "approve");
  const stamps: Record<string, string> | undefined = stamp?.startsWith("{")
    ? JSON.parse(stamp)
    : undefined;
  return (
    approvals.length > 0 &&
    approvals.every(
      ({ actor }) =>
        actor.kind === "user" &&
        (!directory || directory.eligible(actor.id, stamps ? stamps[actor.id] : stamp)) &&
        workspace.members.some((m) => m.userId === actor.id && m.role !== "viewer"),
    )
  );
}
