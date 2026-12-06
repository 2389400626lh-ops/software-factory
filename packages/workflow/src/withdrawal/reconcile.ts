import type { EventStore, StoreTransaction } from "@agentrail/store";
import type { createModelWithdrawal } from "./index.ts";

/** Pass the committed command's runIds for immediate delivery. Omit them at startup to
 * recover the durable queue. Overlapping deliveries use the permanent run ID for idempotency.
 * The writer must enforce coordinator authority for the acknowledgement transaction. */
export async function reconcileWithdrawals(
  authority: ReturnType<typeof createModelWithdrawal>,
  writer: Pick<EventStore, "transaction">,
  revoke: (runId: string) => Promise<void>,
  settle: (tx: StoreTransaction, runId: string) => Promise<void>,
  runIds?: readonly string[],
) {
  const pending = runIds ?? (await writer.transaction(authority.pending));
  return Promise.all(
    pending.map(async (runId) => {
      try {
        await revoke(runId);
        await writer.transaction((tx) => authority.acknowledge(tx, runId, settle));
        return { ok: true as const, runId };
      } catch {
        // Other runs must still finish when a disconnected worker cannot acknowledge yet.
        return { ok: false as const, runId, error: "cancellation_pending" as const };
      }
    }),
  );
}
