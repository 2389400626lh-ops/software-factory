/**
 * `BlobReferences` for the run domain (ADR-0013 "How blobs travel"): the blobs an event makes the
 * coordinator read to resume or decide a run. The coordinator keeps each one until a tombstone
 * removes it, and a replica's `pin` fetches them so a run stays readable offline.
 *
 * Only what the event itself names: a stored resume bundle names its state archive inside it, so
 * the archive is referenced by the bundle (read when it is opened), not by the event. A
 * `git/change` artifact's hash is of its commits, not a blob.
 */
import type { EventEnvelope, Sha256 } from "@agentrail/contracts";
import type { BlobReferences } from "./contract.ts";

const SHA256 = /^sha256:[0-9a-f]{64}$/;

export const runBlobReferences: BlobReferences = (event: EventEnvelope): readonly Sha256[] => {
  const p = (event.payload ?? {}) as Record<string, unknown>;
  const found: unknown[] = [];
  switch (event.type) {
    // The run's pinned configuration.
    case "run.created":
      found.push(p.configDigest);
      break;
    // Outputs, triage content, transcripts and resume bundles recorded as artifacts.
    case "artifact.recorded": {
      if (event.typeVersion === 2) {
        found.push(
          (p.blob as { sha256?: unknown })?.sha256,
          (p.manifestBlob as { sha256?: unknown })?.sha256,
        );
        break;
      }
      const m = (p.manifest ?? {}) as { hash?: unknown; type?: unknown };
      if (m.type !== "git/change") found.push(m.hash);
      break;
    }
    case "context.record_created":
    case "context.record_revised":
      if (event.typeVersion === 2) found.push((p.blob as { sha256?: unknown })?.sha256);
      break;
    case "stage.completed":
    case "run.input_requested":
      found.push(p.resume);
      break;
    // Gate feedback for the next attempt.
    case "stage.retry_scheduled":
      found.push(p.feedback);
      break;
    case "gate.result_recorded":
      for (const e of Array.isArray(p.evidence) ? p.evidence : [])
        found.push((e as { hash?: unknown }).hash);
      break;
    case "intake.event_received":
      found.push(p.payloadHash);
      break;
    // A review response's text, posted as a comment.
    case "effect.requested":
      found.push((p.params as { responseHash?: unknown } | undefined)?.responseHash);
      break;
  }
  return [...new Set(found.filter((h): h is Sha256 => typeof h === "string" && SHA256.test(h)))];
};
