import type { AuthorityFence } from "@agentrail/contracts";
import type { TeamDirectoryView } from "@agentrail/directory";
import type { PlacementChecker } from "@agentrail/residency";
import type { EventStore, StoreTransaction } from "@agentrail/store";
import type { GitChange } from "@agentrail/workflow";
import type { Actor, GroupApproval, RevertApproval, RevertRun } from "./approvals.ts";
import type {
  AtomicCapability,
  ChangeGroupManifest,
  ChangeGroupMember,
  MemberPolicy,
} from "./manifest.ts";

export type Receipt =
  | { status: "landed"; landedSha: string }
  | { status: "conflict" | "unknown"; reason: string };
export interface MemberEffect {
  readonly groupId: string;
  readonly manifestDigest: string;
  readonly member: ChangeGroupMember;
  readonly effectKey: string;
}
export interface GroupForge {
  readMemberHead(
    member: ChangeGroupMember,
  ): Promise<{ baseSha: string; headSha: string; artifactHash: string }>;
  /** Compare base, head and artifact at the forge before writing. */
  mergeMember(effect: MemberEffect): Promise<Receipt>;
  reconcileMember(effect: MemberEffect): Promise<Receipt>;
  /** Idempotent by effectKey, including recovery after a lost reply. */
  openRevertRun(effect: MemberEffect, landedSha: string): Promise<RevertRun>;
  /** Append a revert commit with an exact target-head precondition. */
  applyRevert(effect: MemberEffect, landedSha: string, run: RevertRun): Promise<Receipt>;
}
export interface AtomicForge extends AtomicCapability {
  /** One all-or-none transaction. Return one correlated receipt per repository. */
  merge(effects: readonly MemberEffect[]): Promise<ReadonlyMap<string, Receipt>>;
  reconcile(effects: readonly MemberEffect[]): Promise<ReadonlyMap<string, Receipt>>;
}
export interface CoordinatorOptions {
  /** All adapters are bound to this authenticated team and the actual local endpoint. */
  tenantId: string;
  teamId: string;
  cellId: string;
  region: string;
  store: Pick<EventStore, "transaction">;
  placement: PlacementChecker;
  directory(tx: StoreTransaction, member?: ChangeGroupMember): Promise<TeamDirectoryView>;
  /** Read and verify the active git/change proposed by a run on this coordinator. */
  readRunChange?(
    tx: StoreTransaction,
    runId: string,
  ): Promise<{ git: GitChange; hash: string } | undefined>;
  /** Resolve the repository policy and revision provenance from authoritative records. */
  readMemberPolicy(
    tx: StoreTransaction,
    revision: Pick<
      ChangeGroupMember,
      "forgeId" | "repoId" | "targetRef" | "headSha" | "artifactHash" | "runId"
    >,
  ): Promise<MemberPolicy | undefined>;
  scopeKey(member: ChangeGroupMember): string;
  readScope(
    tx: StoreTransaction,
    key: string,
    now: number,
  ): Promise<
    { fence: AuthorityFence; globalSwitchActive: boolean; teamSwitchActive: boolean } | undefined
  >;
  /** Shared across workers and groups. A worker crash must relinquish ownership. */
  acquire(repoId: string): Promise<() => Promise<void>>;
  forge: GroupForge;
  atomic?: AtomicForge;
}

export interface MemberJournal {
  repoId: string;
  fence: AuthorityFence;
  intent?: { effectKey: string; recordedAt: string };
  status: "pending" | "intent" | "skipped" | Receipt["status"];
  /** Append-only observations, including reconciliation. */
  receipts: Receipt[];
  revert?: {
    run: RevertRun;
    votes: RevertApproval[];
    status: "open" | "intent" | "landed" | "handoff_required";
    receipt?: Receipt;
  };
}
export interface ChangeGroup {
  manifest: ChangeGroupManifest;
  digest: string;
  generation: number;
  state:
    | "awaiting_approval"
    | "invalidated"
    | "proceeding"
    | "succeeded"
    | "reconciling"
    | "partial_failed"
    | "stopped_partial"
    | "compensating"
    | "compensated"
    | "handoff_required";
  approvals: GroupApproval[];
  members: MemberJournal[];
  reason?: string;
  partialDigest?: string;
  decision?: Actor & { choice: "stop" | "compensate"; partialDigest: string; at: string };
  handoff?: { repoId: string; owners: readonly string[]; reason: string };
}
