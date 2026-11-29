import { beginHandoff, type Successor, sealHandoff } from "@agentrail/core";
import type { EventStore } from "@agentrail/store";
import { syncError } from "./codec.ts";
import type { HandoffRequest, SourceLog } from "./contract.ts";

/** The drain adapter cancels outstanding work and requires acknowledgments from every configured holder. */
export function handoffHandler(
  store: EventStore,
  local: Successor,
  standby: Successor & { transportKey?: string },
  drain: (
    operation: string,
    signal: AbortSignal,
  ) => Promise<{ revoked: boolean; inFlight: string[] }>,
  clock = Date.now,
): NonNullable<SourceLog["handoff"]> {
  return async (peer, req: HandoffRequest) => {
    if (
      !peer.roles.includes("standby") ||
      peer.roles.includes("filtered_replica") ||
      peer.node !== standby.node ||
      req.successor.node !== standby.node ||
      req.successor.key !== standby.key
    )
      return { ok: false, error: syncError("forbidden", "handoff requires appointed standby") };
    // The transport credential may differ from the installation key. This adapter requires a direct key pin.
    if (peer.key !== (standby.transportKey ?? standby.key))
      return { ok: false, error: syncError("forbidden", "standby key mismatch") };
    try {
      const existing = await store.transaction((tx) => beginHandoff(tx, req, local, clock()));
      if (existing) return { ok: true, value: existing };
      const settled = await drain(req.operation, AbortSignal.timeout(60_000));
      if (!settled.revoked)
        return {
          ok: false,
          error: syncError("standby_not_ready", "revocation incomplete", { retryAfterMs: 1000 }),
        };
      return {
        ok: true,
        value: await store.transaction((tx) =>
          sealHandoff(tx, req, local, settled.inFlight, clock()),
        ),
      };
    } catch (e) {
      const why = e instanceof Error ? e.message : "handoff failed";
      if (why === "handoff_canceled")
        return {
          ok: false,
          error: syncError("epoch_conflict", why, { canceledOperation: req.operation }),
        };
      const code =
        why === "standby_not_ready" || why === "not_coordinator" || why === "epoch_conflict"
          ? why
          : "unavailable";
      return {
        ok: false,
        error: syncError(code, why, code === "standby_not_ready" ? { retryAfterMs: 1000 } : {}),
      };
    }
  };
}
