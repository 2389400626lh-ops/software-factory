import {
  type ApprovalChannel,
  type Principal,
  type RiskTier,
  validateRef,
} from "@agentrail/contracts";
import { canonical, digestOf } from "@agentrail/workflow";

export interface ChangeGroupMember {
  readonly runId?: string;
  readonly repoId: string;
  readonly forgeId: string;
  readonly targetRef: string;
  readonly expectedBaseSha: string;
  readonly headSha: string;
  readonly artifactHash: string;
  readonly dependsOn: readonly string[];
  readonly owners: readonly string[];
  readonly riskTier: RiskTier;
  readonly requiredApprovals: number;
  readonly channels: readonly ApprovalChannel[];
  readonly contributors: readonly Principal[];
  readonly requester: Principal;
  readonly atomicTransactionBackend?: string;
}
export interface ChangeGroupManifest {
  readonly schemaVersion: "change-group/v1";
  readonly groupId: string;
  readonly tenantId: string;
  readonly teamId: string;
  readonly cellId: string;
  readonly mode: "ordered" | "atomic";
  readonly members: readonly ChangeGroupMember[];
}

export interface AtomicCapability {
  readonly backendId: string;
  /** Trusted backend capability lookup covering every named repository and target ref. */
  covers(manifest: ChangeGroupManifest): boolean;
}
const text = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
function list<T>(v: readonly T[], check: (entry: T) => boolean) {
  return Array.isArray(v) && v.every(check);
}
export const gitSha = (v: unknown) => validateRef("common.schema.json#/$defs/GitSha", v).ok;
export const artifactHash = (v: unknown) => validateRef("common.schema.json#/$defs/Sha256", v).ok;
export const principal = (v: unknown) => validateRef("common.schema.json#/$defs/Principal", v).ok;

export const denied = (error: string) => ({ ok: false as const, error });
export function canonicalReservationOrder(m: ChangeGroupManifest) {
  return m.members.map((r) => r.repoId).sort();
}
/** Kahn's algorithm. Throw only when called without validating the input DAG. */
export function topologicalMergeOrder(m: ChangeGroupManifest): string[] {
  const pending = new Map(m.members.map((r) => [r.repoId, new Set(r.dependsOn)]));
  const order: string[] = [];
  while (pending.size) {
    const next = [...pending.keys()].filter((k) => pending.get(k)?.size === 0).sort()[0];
    if (next === undefined) throw new RangeError("invalid dependency graph");
    order.push(next);
    pending.delete(next);
    for (const dependencies of pending.values()) dependencies.delete(next);
  }
  return order;
}
export const reverseCompensationOrder = (m: ChangeGroupManifest) =>
  topologicalMergeOrder(m).reverse();

export function validateChangeGroupManifest(m: ChangeGroupManifest, atomic?: AtomicCapability) {
  if (
    !m ||
    m.schemaVersion !== "change-group/v1" ||
    ![m.groupId, m.tenantId, m.teamId, m.cellId].every(text) ||
    !["ordered", "atomic"].includes(m.mode) ||
    !Array.isArray(m.members) ||
    !m.members.length
  )
    return denied("invalid_manifest");
  const ids = new Set<string>();
  for (const r of m.members as readonly ChangeGroupMember[]) {
    if (
      !r ||
      ![r.repoId, r.forgeId, r.targetRef].every(text) ||
      (r.runId !== undefined && !text(r.runId)) ||
      !gitSha(r.expectedBaseSha) ||
      !gitSha(r.headSha) ||
      !artifactHash(r.artifactHash) ||
      !list(r.dependsOn, text) ||
      !list(r.owners, text) ||
      !r.owners.length ||
      !principal(r.requester) ||
      !list(r.contributors, principal) ||
      !["low", "medium", "high"].includes(r.riskTier) ||
      !Number.isSafeInteger(r.requiredApprovals) ||
      r.requiredApprovals < 1 ||
      !list(r.channels, (c) =>
        ["web", "slack", "teams", "mobile_push", "github_review"].includes(c),
      ) ||
      !r.channels.length ||
      (r.atomicTransactionBackend !== undefined && !text(r.atomicTransactionBackend))
    )
      return denied("invalid_member");
    if (ids.has(r.repoId)) return denied("duplicate_repo");
    ids.add(r.repoId);
  }
  for (const r of m.members as readonly ChangeGroupMember[]) {
    if (r.dependsOn.includes(r.repoId)) return denied("self_dependency");
    if (r.dependsOn.some((d) => !ids.has(d))) return denied("unknown_dependency");
  }
  try {
    topologicalMergeOrder(m);
  } catch {
    return denied("cycle");
  }
  if (
    m.mode === "atomic" &&
    (!atomic ||
      !m.members.every(
        (r) =>
          r.forgeId === m.members[0]?.forgeId && r.atomicTransactionBackend === atomic.backendId,
      ) ||
      !atomic.covers(m))
  )
    return denied("atomic_unsupported");
  return { ok: true as const };
}

export type MemberPolicy = Pick<
  ChangeGroupMember,
  "riskTier" | "requiredApprovals" | "channels" | "owners" | "requester" | "contributors"
>;
function compare(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}
export function canonicalPolicy(r: MemberPolicy) {
  return {
    riskTier: r.riskTier,
    requiredApprovals: r.requiredApprovals,
    requester: r.requester,
    channels: [...r.channels].sort(),
    owners: [...r.owners].sort(),
    contributors: [...r.contributors].sort((a, b) => compare(canonical(a), canonical(b))),
  };
}
export function manifestDigest(m: ChangeGroupManifest) {
  return digestOf({
    ...m,
    members: [...m.members]
      .sort((a, b) => compare(a.repoId, b.repoId))
      .map((r) => ({
        ...r,
        ...canonicalPolicy(r),
        dependsOn: [...r.dependsOn].sort(),
      })),
  });
}
