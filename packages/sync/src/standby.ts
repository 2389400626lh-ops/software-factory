import type { EventEnvelope, Sha256 } from "@agentrail/contracts";
import { type CommitRef, commitRef, requireFullStore, storedRole } from "@agentrail/core";
import { journal, type StoreTransaction } from "@agentrail/store";
import type { BlobReferences } from "@agentrail/workflow";

type BlobIndex = { position: number; live: [Sha256, string[]][]; dead: Sha256[] };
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
  const raw = await tx.get("authority", "standby-blobs");
  const index: BlobIndex = raw ? JSON.parse(raw) : { position: 0, live: [], dead: [] };
  const live = new Map<Sha256, Set<string>>(
    index.live.map(([hash, runs]) => [hash, new Set(runs)]),
  );
  const dead = new Set(index.dead);
  function add(hash: Sha256, run: string) {
    const runs = live.get(hash) ?? new Set();
    runs.add(run);
    live.set(hash, runs);
  }
  for (let pos = index.position + 1; end && pos <= end.position; pos++) {
    const body = await log.body(pos);
    if (!body) throw new Error("incomplete standby journal");
    for (const id of (JSON.parse(body) as { events: string[] }).events) {
      const event = (await tx.event(id)) as EventEnvelope | undefined;
      if (!event) throw new Error("missing standby event");
      if (event.type === "artifact.tombstoned") {
        const hash = (event.payload as { hash: Sha256 }).hash;
        dead.add(hash);
        live.delete(hash);
      } else
        for (const hash of references(event))
          if (!dead.has(hash))
            add(hash, event.stream.startsWith("run:") ? event.stream.slice(4) : "*");
    }
  }
  if (end && index.position !== end.position)
    await tx.put(
      "authority",
      "standby-blobs",
      JSON.stringify({
        position: end.position,
        live: [...live].map(([h, r]) => [h, [...r]]),
        dead: [...dead],
      }),
    );
  for (const [hash, runs] of execution)
    for (const run of runs.length ? runs : ["*"]) add(hash, run);
  return { refs: live, tip: end ? commitRef(end as CommitRef) : undefined };
}
