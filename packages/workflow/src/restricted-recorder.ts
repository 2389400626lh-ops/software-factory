import type { ArtifactManifest, EventEnvelope } from "@agentrail/contracts";
import type { EngineOptions, Fact } from "@agentrail/core";
import type { StoreTransaction } from "@agentrail/store";
import { blobLedger, foldBlobEvent } from "./blob-ledger.ts";
import { runBlobReferences } from "./blob-refs.ts";
import type { CompiledWorkflow } from "./compile.ts";
import type { BlobStore } from "./contract.ts";
import {
  hydrateRestrictedArtifact,
  prepareRestrictedArtifact,
  restrictedArtifactId,
} from "./decide/artifacts.ts";
import { type RunView, resolveRestrictedOutputs, TRANSCRIPT_TYPE } from "./state.ts";

/** Rebuild from the transaction's own cut, including earlier facts in this decision. */
export async function referenceLedger(tx: StoreTransaction) {
  const ledger = blobLedger();
  for (const e of await tx.history()) foldBlobEvent(ledger, e, undefined, true);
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
) {
  const snapshot = resolveRestrictedOutputs(view, config);
  if (!snapshot.restrictedLinks?.length) return snapshot;
  const ledger = await referenceLedger(tx);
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
