import type { CellId, CellPlacement, PlacementScope } from "./contract.ts";

// A tuple encoding keeps tenant-only, team, and delimiter-containing scopes distinct.
function scopeKey(scope: PlacementScope): string {
  return JSON.stringify(
    scope.teamId === undefined ? [scope.tenantId] : [scope.tenantId, scope.teamId],
  );
}

/** Owned by the control plane. Hydrate from authoritative routing before admitting effects. */
export function createPlacementRegistry() {
  const placements = new Map<string, CellPlacement>();
  const unavailable = new Set<CellId>();
  return {
    lookup(scope: PlacementScope): CellPlacement | undefined {
      return placements.get(scopeKey(scope));
    },
    /** Accept only newer revisions, including status and allowlist changes. */
    set(placement: CellPlacement): boolean {
      const key = scopeKey(placement);
      const previous = placements.get(key);
      if (
        !Number.isSafeInteger(placement.generation) ||
        placement.generation < 0 ||
        (previous && previous.generation >= placement.generation)
      )
        return false;
      placements.set(
        key,
        Object.freeze({
          ...placement,
          status: unavailable.has(placement.cellId) ? "suspended" : placement.status,
          allowedRegions: Object.freeze([...placement.allowedRegions]),
        }),
      );
      return true;
    },
    suspendCell(cellId: CellId): void {
      unavailable.add(cellId);
      for (const [key, placement] of placements) {
        if (placement.cellId === cellId && placement.status !== "suspended")
          placements.set(key, Object.freeze({ ...placement, status: "suspended" }));
      }
    },
    /** Each affected scope still needs an explicit, newer active placement. */
    resumeCell(cellId: CellId): void {
      unavailable.delete(cellId);
    },
  };
}

export type PlacementRegistry = ReturnType<typeof createPlacementRegistry>;
