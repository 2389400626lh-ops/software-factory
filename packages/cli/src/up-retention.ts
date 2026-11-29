import type { Json } from "@agentrail/core";
import type { EventStore } from "@agentrail/store";
import {
  referenceLedger,
  retentionExpiry,
  startRetentionSweeper,
  type WorkflowEngine,
} from "@agentrail/workflow";

/** Take one journal cut per page. Recheck policy and each reference in the writer
 * transaction that commits both its tombstone and its pending collection key. */
export function coordinatorRetention(
  store: EventStore,
  engine: WorkflowEngine,
  warn: (message: string) => void,
) {
  return startRetentionSweeper(
    async (after, limit) =>
      store.transaction(async (tx) => {
        const ledger = await referenceLedger(tx);
        const offset = Number(after ?? 0);
        const page = ledger.page(offset, limit);
        const now = engine.clock();
        return {
          refs: page.filter((r) => !ledger.tombstone(r) && retentionExpiry(r, ledger.team(), now)),
          ...(page.length === limit && { next: String(offset + limit) }),
        };
      }),
    (work) =>
      engine.core.retentionTransaction(async (tx, now, append) => {
        const ledger = await referenceLedger(tx);
        const last = (await tx.history()).at(-1);
        ledger.inventory(last?.id);
        return work({
          ledger,
          now,
          async appendAndQueue(stream, expiry) {
            await append(stream, {
              type: "artifact.tombstoned",
              typeVersion: 2,
              payload: expiry as unknown as Json,
            });
            await tx.put(
              "checkpoint",
              "retention-collection/" + expiry.sha256,
              JSON.stringify({ hash: expiry.sha256 }),
            );
          },
        });
      }),
    (e) => warn("retention: " + String(e)),
  );
}
