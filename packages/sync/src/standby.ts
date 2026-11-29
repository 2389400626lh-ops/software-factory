import type { Sha256 } from "@agentrail/contracts";
import { type CommitRef, commitRef, requireFullStore, storedRole } from "@agentrail/core";
import { journal, type StoreTransaction } from "@agentrail/store";
import type { BlobReferences } from "@agentrail/workflow";

import { standbyReferences } from "./blobs.ts";
/** Advance the durable hash-to-run index under the same serialization barrier as journal ingestion or promotion. */
export async function standbySnapshot(
  tx: StoreTransaction,
  references: BlobReferences,
  execution: ReadonlyMap<Sha256, readonly string[]>,
) {
  await requireFullStore(tx);
  if ((await storedRole(tx))?.role !== "replica")
    throw new Error("standby requires a replica store");
  const log = journal(tx);
  const end = await log.head();
  const raw = await tx.get("authority", "standby-live-v2");
  const prior = raw
    ? (JSON.parse(raw) as { chain: string; refs: [Sha256, string[]][] })
    : undefined;
  const refs =
    prior && end?.chain === prior.chain
      ? new Map(prior.refs.map(([hash, runs]) => [hash, new Set(runs)]))
      : standbyReferences(await tx.history(), references);
  if (end && prior?.chain !== end.chain)
    await tx.put(
      "authority",
      "standby-live-v2",
      JSON.stringify({
        chain: end.chain,
        refs: [...refs].map(([hash, runs]) => [hash, [...runs]]),
      }),
    );
  for (const [hash, runs] of execution) {
    const owners = refs.get(hash) ?? new Set();
    for (const run of runs.length ? runs : ["*"]) owners.add(run);
    refs.set(hash, owners);
  }
  return { refs, tip: end ? commitRef(end as CommitRef) : undefined };
}
