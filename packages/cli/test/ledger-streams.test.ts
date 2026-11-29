import type { EventStore } from "@agentrail/store";
import { memoryStore } from "@agentrail/workflow";
import { expect, it } from "vitest";
import { readLedgerEntries } from "../src/ledger.ts";

it("resumes per-stream backfill at the stored anchor and never writes from a read-only consumer", async () => {
  const store = memoryStore();
  await store.transaction((tx) =>
    tx.append({
      type: "other",
      typeVersion: 1,
      actor: { kind: "system", component: "test" },
      id: "n:1",
      seq: 1,
      stream: "other",
      node: "n",
      occurredAt: new Date(0).toISOString(),
      hlc: "0",
      payload: {},
    }),
  );
  await readLedgerEntries(store, true);
  const reads: string[] = [];
  const reader: EventStore = {
    readOnly: true,
    transaction: (f) =>
      store.transaction((tx) =>
        f({
          ...tx,
          put: async () => {
            throw new Error("read-only");
          },
          historyPage: (after, limit) => {
            reads.push(after + ":" + limit);
            return tx.historyPage(after, limit);
          },
        }),
      ),
    close: async () => {},
  };
  expect(await readLedgerEntries(reader)).toEqual([]);
  expect(reads).toEqual(["0:1", "1:256"]);
});
