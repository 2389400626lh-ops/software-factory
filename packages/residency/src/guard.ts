import { type OpaqueMobilePushPayload, parseOpaqueMobilePushPayload } from "@agentrail/contracts";
import type {
  PlacementChecker,
  PlacementDecision,
  PlacementFence,
  PlacementRejectionCode,
  PlacementScope,
  ResidencySinkKind,
} from "./contract.ts";
import type { PlacementRegistry } from "./registry.ts";

type PlacementReader = Pick<PlacementRegistry, "lookup">;
type Verification = Parameters<PlacementChecker["verify"]>[0];
type Rejection = Extract<PlacementDecision, { ok: false }>;

const reasons: Record<PlacementRejectionCode, string> = {
  missing_placement: "No placement for the authenticated scope.",
  cell_suspended: "Home cell placement is unavailable.",
  stale_generation: "Placement generation has changed.",
  cell_mismatch: "Endpoint is outside the home cell.",
  region_mismatch: "Endpoint is outside the pinned or allowed region.",
  cross_cell_forbidden: "Cross-cell NATS links cannot carry tenant data.",
};

function reject(code: PlacementRejectionCode, sink: ResidencySinkKind): Rejection {
  return { ok: false, code, sink, reason: reasons[code] };
}

function verify(registry: PlacementReader, input: Verification): PlacementDecision {
  const { scope, sink, targetCellId, targetRegion, expectedGeneration } = input;
  const placement = registry.lookup(scope);
  if (!placement || placement.tenantId !== scope.tenantId || placement.teamId !== scope.teamId)
    return reject("missing_placement", sink);
  if (placement.status !== "active") return reject("cell_suspended", sink);
  if (expectedGeneration !== undefined && placement.generation !== expectedGeneration)
    return reject("stale_generation", sink);
  if (targetCellId !== placement.cellId)
    return reject(sink === "nats_cross_cell_link" ? "cross_cell_forbidden" : "cell_mismatch", sink);
  if (targetRegion !== placement.region || !placement.allowedRegions.includes(targetRegion))
    return reject("region_mismatch", sink);
  // Even a local endpoint can source or mirror a stream across a cell boundary.
  if (sink === "nats_cross_cell_link") return reject("cross_cell_forbidden", sink);
  const { tenantId, cellId, region, generation } = placement;
  return { ok: true, placement, fence: { tenantId, cellId, region, generation } };
}

export function createPlacementGuard(
  registry: PlacementReader,
): PlacementChecker & Pick<PlacementRegistry, "lookup"> {
  return {
    lookup(scope) {
      return registry.lookup(scope);
    },
    async resolve(scope) {
      return registry.lookup(scope);
    },
    async verify(input) {
      return verify(registry, input);
    },
  };
}

export function assertOpaquePushPayload(
  payload: unknown,
): asserts payload is OpaqueMobilePushPayload {
  if (!parseOpaqueMobilePushPayload(payload)) throw new TypeError("Invalid opaque push payload");
}

export type SinkTarget = { readonly fence: PlacementFence } & (
  | { readonly sink: "push_delivery"; readonly payload: unknown }
  | { readonly sink: Exclude<ResidencySinkKind, "push_delivery"> }
);

type SinkResult<T> =
  | Rejection
  | { ok: false; code: "invalid_push_payload"; sink: "push_delivery"; reason: string }
  | { ok: true; value: T };

/** Supply the actual adapter endpoint/claim fence and a separately authenticated scope.
 * Deferred writes (including history, backups, logs, dead letters and snapshots)
 * must verify the storage destination when they actually write.
 * Start the effect in the callback. A deferred retry or heartbeat must re-enter this guard.
 */
export async function guardSinkCall<T>(
  registry: PlacementReader,
  scope: PlacementScope,
  target: SinkTarget,
  dispatch: (fence: PlacementFence, payload?: OpaqueMobilePushPayload) => T | Promise<T>,
): Promise<SinkResult<T>> {
  const { fence, sink } = target;
  if (scope.tenantId !== fence.tenantId) return reject("missing_placement", sink);
  if (!Number.isSafeInteger(fence.generation)) return reject("stale_generation", sink);
  const payload =
    target.sink === "push_delivery" ? parseOpaqueMobilePushPayload(target.payload) : undefined;
  // Keep lookup, verification and the start of dispatch in the same synchronous turn.
  const decision = verify(registry, {
    scope,
    sink,
    targetCellId: fence.cellId,
    targetRegion: fence.region,
    expectedGeneration: fence.generation,
  });
  if (!decision.ok) return decision;
  if (sink === "push_delivery" && !payload)
    return {
      ok: false,
      code: "invalid_push_payload",
      sink,
      reason: "Invalid opaque push payload.",
    };
  return { ok: true, value: await dispatch(decision.fence, payload) };
}
