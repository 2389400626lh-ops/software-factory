/**
 * Lead-owned Phase 5 regional cell & data-residency contract.
 * Named CellPlacement to stay distinct from workflow pool Placement.
 */

export type CellId = string;
export type RegionId = string;
export type PlacementGeneration = number;

export type ResidencySinkKind =
  | "database"
  | "blob_store"
  | "temporal_history"
  | "backup_store"
  | "log_sink"
  | "dead_letter"
  | "snapshot_store"
  | "kms"
  | "queue"
  | "worker"
  | "model_proxy_upstream"
  | "mcp_upstream"
  | "push_delivery"
  | "webhook_relay"
  | "telemetry_exporter"
  | "nats_cross_cell_link";

export interface PlacementScope {
  readonly tenantId: string;
  readonly teamId?: string;
}

export interface CellPlacement {
  readonly tenantId: string;
  readonly teamId?: string;
  readonly cellId: CellId;
  readonly region: RegionId;
  readonly generation: PlacementGeneration;
  readonly status: "active" | "suspended" | "migrating";
  readonly allowedRegions: readonly RegionId[];
  readonly updatedAt: string;
}

export interface PlacementFence {
  readonly tenantId: string;
  readonly cellId: CellId;
  readonly region: RegionId;
  readonly generation: PlacementGeneration;
}

export type PlacementRejectionCode =
  | "missing_placement"
  | "cell_suspended"
  | "cell_mismatch"
  | "region_mismatch"
  | "stale_generation"
  | "cross_cell_forbidden";

export type PlacementDecision =
  | { readonly ok: true; readonly placement: CellPlacement; readonly fence: PlacementFence }
  | {
      readonly ok: false;
      readonly code: PlacementRejectionCode;
      readonly reason: string;
      readonly sink: ResidencySinkKind;
    };

export interface PlacementChecker {
  /** Resolves authoritative server-derived placement for a tenant/team scope. */
  resolve(scope: PlacementScope): Promise<CellPlacement | undefined>;
  /** Fails closed if target cell, region, or generation does not match authoritative placement. */
  verify(input: {
    scope: PlacementScope;
    sink: ResidencySinkKind;
    targetCellId: CellId;
    targetRegion: RegionId;
    expectedGeneration?: PlacementGeneration;
  }): Promise<PlacementDecision>;
}
