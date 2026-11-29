import type { ArtifactManifest, EventEnvelope, EventId } from "@agentrail/contracts";
import type { EngineOptions, Fact } from "@agentrail/core";
import type { StoreTransaction } from "@agentrail/store";
import { type BlobLedgerSnapshot, blobLedger, foldBlobEvent } from "./blob-ledger.ts";
import { runBlobReferences } from "./blob-refs.ts";
import type { CompiledWorkflow } from "./compile.ts";
import type { BlobStore } from "./contract.ts";
import {
  hydrateRestrictedArtifact,
  prepareRestrictedArtifact,
  restrictedArtifactId,
} from "./decide/artifacts.ts";
import { type RunView, resolveRestrictedOutputs, TRANSCRIPT_TYPE } from "./state.ts";

const LEDGER_KEY = "blob-references/v1";
type LedgerCheckpoint = {
  lastPosition: number | string;
  lastEvent: EventId;
  ledger: BlobLedgerSnapshot;
};

/** Event positions include earlier facts in the current decision, before journal sealing.
 * The checkpoint rolls back with those facts and is discarded on replica reset. */
export async function referenceLedger(
  tx: StoreTransaction,
  { inventory = false, readOnly = false } = {},
) {
  const raw = await tx.get("checkpoint", LEDGER_KEY);
  const saved: LedgerCheckpoint | undefined = raw ? JSON.parse(raw) : undefined;
  const ledger = blobLedger(saved?.ledger);
  let position = saved?.lastPosition ?? 0;
  let lastEvent = saved?.lastEvent;
  const limit = 512;
  for (;;) {
    const page = await tx.historyPage(position, limit);
    for (const row of page) foldBlobEvent(ledger, row.event, undefined, true);
    const last = page.at(-1);
    if (last) {
      position = last.position;
      lastEvent = last.event.id;
    }
    if (page.length < limit) break;
  }
  if (!readOnly && lastEvent && position !== saved?.lastPosition) {
    await tx.put(
      "checkpoint",
      LEDGER_KEY,
      JSON.stringify({
        lastPosition: position,
        lastEvent,
        ledger: ledger.snapshot(),
      } satisfies LedgerCheckpoint),
    );
  }
  if (inventory) ledger.inventory(lastEvent);
  return ledger;
}

export function restrictedRecorder(
  blobs: BlobStore,
  configs: ReadonlyMap<string, CompiledWorkflow>,
): NonNullable<EngineOptions["prepareFact"]> {
  return async (tx, fact, cmd, views, now) => {
    const check = { ...fact, stream: cmd.stream } as EventEnvelope;
    if (fact.type !== "artifact.recorded" && !runBlobReferences(check).length) return fact;
    const ledger = await referenceLedger(tx);
    if (fact.type === "artifact.recorded" && fact.typeVersion === 1) {
      const { manifest } = fact.payload as unknown as { manifest: ArtifactManifest };
      if (manifest.sensitivity !== "restricted") {
        if (manifest.derivedFrom.some((h) => ledger.classification(h) === "restricted"))
          throw Error("artifact classification conflict");
      } else {
        const view = views.run as unknown as RunView;
        const stage = manifest.producedBy.stage;
        const declaration = configs
          .get(view.configDigest)
          ?.definition.spec.stages.find((s) => s.id === stage.id);
        const slot =
          manifest.type === TRANSCRIPT_TYPE
            ? "transcript"
            : declaration?.kind === "agent"
              ? declaration.outputs.indexOf(manifest.name)
              : -1;
        if (slot === -1) throw Error("invalid restricted artifact slot");
        fact = (await prepareRestrictedArtifact(blobs, manifest, {
          artifactId: restrictedArtifactId(cmd.key, stage, slot),
          stage,
          slot,
          kind: manifest.type,
          runId: view.runId,
        })) as Fact;
      }
    }
    // Test the prospective event against every committed reference before append.
    // This temporary ID lives only in this private ledger instance.
    const result = foldBlobEvent(ledger, {
      ...fact,
      stream: cmd.stream,
      id: "pending:1",
      node: "pending",
      seq: 1,
      hlc: "0000000000000-000000-pending",
      occurredAt: new Date(now).toISOString(),
      actor: cmd.actor,
    } as EventEnvelope);
    if (result && !result.ok) throw Error("content classification conflict");
    return fact;
  };
}

/** Enrich only this coordinator invocation. The durable projection retains opaque handles. */
export async function executionArtifacts(
  tx: StoreTransaction,
  view: RunView,
  config: CompiledWorkflow,
  blobs: BlobStore,
  now: number,
  readOnly = false,
) {
  const snapshot = resolveRestrictedOutputs(view, config);
  if (!snapshot.restrictedLinks?.length) return snapshot;
  const ledger = await referenceLedger(tx, { readOnly });
  const records = [
    ...snapshot.versions,
    ...Object.values(snapshot.artifacts),
    ...(snapshot.fanout?.branches.flatMap((b) => Object.values(b.artifacts)) ?? []),
  ];
  for (const { handle, event } of snapshot.restrictedLinks) {
    const tied = records.filter(
      (r) =>
        r.hash === handle.blob.sha256 &&
        r.stage.id === handle.stage.id &&
        r.stage.attempt === handle.stage.attempt &&
        r.stage.branch === handle.stage.branch,
    );
    if (!tied.length) continue;
    const saved = await hydrateRestrictedArtifact(handle, blobs, async () =>
      [handle.blob.sha256, handle.manifestBlob.sha256].every((hash) => {
        const access = ledger.read(hash, { restricted: true, refEvent: event, now });
        return (
          access.state === "live" ||
          (access.state !== "missing" &&
            (access.state !== "tombstoned" || access.tombstone.reason === "retention") &&
            ledger.executionHeld(hash))
        );
      }),
    );
    if (saved)
      for (const r of tied) {
        const m = saved.manifest;
        if (m.name !== r.name)
          throw Error("restricted manifest does not match the pinned output slot");
        if (m.git) r.git = m.git;
        if (m.supersedes) r.supersedes = m.supersedes;
      }
  }
  return snapshot;
}
