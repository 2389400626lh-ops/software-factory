import type { AccessAction, ApprovalChannel, Principal, RiskTier } from "@agentrail/contracts";
import type { HostedAuthentication, TeamDirectoryView } from "@agentrail/directory";
import type { ChangeGroupMember } from "./manifest.ts";

/** Proof and channel come from the authenticated ingress, never from the decision body. */
export interface Actor {
  actor: Principal;
  proof: HostedAuthentication;
}
export interface Vote extends Actor {
  repoId: string;
  channel: ApprovalChannel;
  riskTier: RiskTier;
}
export interface GroupApproval extends Vote {
  manifestDigest: string;
}
export interface RevertBinding {
  groupId: string;
  repoId: string;
  revertArtifactHash: string;
  currentLiveHeadSha: string;
}
export interface RevertApproval extends Vote, RevertBinding {}
export interface RevertRun extends RevertBinding {
  requester: Principal;
  contributors: readonly Principal[];
}

export function activeHuman(view: TeamDirectoryView, who: Actor, action: AccessAction) {
  return (
    who?.actor?.kind === "user" &&
    !!who.proof &&
    view.user(who.actor.id)?.status === "active" &&
    view.canActAs(who.proof, who.actor, action)
  );
}
function eligible(
  view: TeamDirectoryView,
  r: ChangeGroupMember,
  v: Vote,
  excluded: readonly Principal[],
) {
  return (
    v.repoId === r.repoId &&
    v.riskTier === r.riskTier &&
    r.channels.includes(v.channel) &&
    (v.channel !== "slack" || r.riskTier === "low") &&
    (!(v.channel === "teams" || v.channel === "mobile_push") || r.riskTier !== "high") &&
    activeHuman(view, v, "approvals.decide") &&
    ![r.requester, ...r.contributors, ...excluded].some((p) => view.samePerson(p, v.actor))
  );
}
export function verifyGroupApproval(
  view: TeamDirectoryView,
  r: ChangeGroupMember,
  digest: string,
  v: GroupApproval,
) {
  return digest === v.manifestDigest && eligible(view, r, v, []);
}
export function verifyRevertApproval(
  view: TeamDirectoryView,
  r: ChangeGroupMember,
  run: RevertRun,
  liveSha: string,
  v: RevertApproval,
) {
  return (
    run.groupId === v.groupId &&
    run.repoId === v.repoId &&
    run.revertArtifactHash === v.revertArtifactHash &&
    run.currentLiveHeadSha === v.currentLiveHeadSha &&
    liveSha === v.currentLiveHeadSha &&
    eligible(view, r, v, [run.requester, ...run.contributors])
  );
}
export function hasQuorum(view: TeamDirectoryView, votes: readonly Vote[], required: number) {
  const distinct: Principal[] = [];
  for (const v of votes)
    if (!distinct.some((p) => view.samePerson(p, v.actor))) distinct.push(v.actor);
  return distinct.length >= required;
}
