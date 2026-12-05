import type { PlacementFence } from "@agentrail/residency/contract";
import type { Labels, Sandbox, SandboxRef, SnapshotRef } from "@agentrail/sandbox";
import type { PoolTemplate } from "./policy.ts";

export interface Lease extends PlacementFence {
  readonly teamId?: string;
  readonly runId: string;
  /** Unique per allocation attempt, never recycled. */
  readonly leaseId: string;
}
export interface Claim {
  lease: Lease;
  labels: Labels;
  ttlMs: number;
  snapshot?: SnapshotRef;
  relayEnabled: boolean;
}
export interface PodSource {
  podUid: string;
  podIp: string;
}
export type RelayService = "git" | "model" | "mcp";
export interface LeaseAuthority {
  /** Check the entire fenced tuple against coordinator state; fail closed. */
  live(lease: Lease): boolean;
  permits(lease: Lease, service: RelayService): boolean;
}

/** Trusted controller port. reserve must CAS the stock pod and attempt together,
 * fence every returned handle, and reconcile ambiguous replies by lease ID.
 * snapshot must quiesce writes and produce an independent encrypted volume ref.
 * release invalidates relay identity before deleting pod and writable volume.
 */
export interface KubernetesApiClient {
  readonly template: Readonly<PoolTemplate>;
  /** Set only for a CSI driver qualified for isolation, independent writes,
   * parent deletion and cleanup in this cell. */
  readonly snapshotCloningQualified: boolean;
  readonly isolation: SandboxRef["isolation"];
  reserve(claim: Claim): Promise<Sandbox>;
  list(scope: { tenantId: string; teamId?: string }, labels: Labels): Promise<SandboxRef[]>;
  reap(): Promise<void>;
}
