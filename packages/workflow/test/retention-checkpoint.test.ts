import type { EventEnvelope } from "@agentrail/contracts";
import { expect, it } from "vitest";
import { blobLedger, foldBlobEvent } from "../src/blob-ledger.ts";
import { hashBytes } from "../src/canonical.ts";
import { memoryStore } from "../src/memory-store.ts";
import { referenceLedger } from "../src/restricted-recorder.ts";

it("resumes from the last event position, including facts in the current transaction", async () => {
  const store = memoryStore();
  const hash = hashBytes("test reference");
  const events = [1, 2].map(
    (seq) =>
      ({
        id: `node:${seq}`,
        node: "node",
        seq,
        occurredAt: new Date(seq).toISOString(),
        stream: "run:r_test",
        type: "artifact.recorded",
        typeVersion: 1,
        payload: {
          manifest: {
            hash,
            type: "harness/transcript",
            sensitivity: "restricted",
            derivedFrom: [],
          },
        },
      }) as EventEnvelope,
  );
  const scanned: (number | string)[] = [];
  const replay = blobLedger();
  await store.transaction(async (tx) => {
    const counted = {
      ...tx,
      async history() {
        throw Error("unbounded history read");
      },
      historyPage(after: number | string, limit: number) {
        scanned.push(after);
        return tx.historyPage(after, limit);
      },
    };
    for (const event of events) {
      await tx.append(event);
      foldBlobEvent(replay, event, undefined, true);
      expect((await referenceLedger(counted)).page(0, 10)).toEqual(replay.page(0, 10));
    }
    expect((await referenceLedger(counted)).page(0, 10)).toEqual(replay.page(0, 10));
  });
  expect(scanned).toEqual([0, 1, 2]);
  await store.close();
});
