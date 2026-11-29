/**
 * A replica's blob store (ADR-0013, "How blobs travel"): the local cache first, then the
 * coordinator's `SYNC_ROUTES.blob` on a miss. Bytes are checked against the hash they were asked
 * for before they are cached or returned, so a wrong answer is never content.
 */
import { createHash } from "node:crypto";
import type { EventEnvelope, Sha256 } from "@agentrail/contracts";
import type { BlobReferences, BlobStore } from "@agentrail/workflow";
import { isHash, readError } from "./codec.ts";
import {
  MEDIA_TYPE_HEADER,
  type PeerAddress,
  type PeerTransport,
  type ReplicaBlobs,
  SYNC_LIMITS,
  SYNC_ROUTES,
} from "./contract.ts";

/**
 * A blob that isn't cached and couldn't be fetched: the coordinator is unreachable, refused, or
 * sent bytes that don't hash to what was asked for. The replica's server answers 503. A blob the
 * coordinator doesn't serve (404) is not this: `get` answers `null`.
 */
export class BlobUnavailable extends Error {
  readonly hash: Sha256;
  constructor(hash: Sha256, why: string) {
    super(`blob ${hash} is not cached, and ${why}`);
    this.name = "BlobUnavailable";
    this.hash = hash;
  }
}

/** A replica's local cache: any `BlobStore`, plus how to drop a tombstoned blob. */
export type BlobCache = BlobStore & {
  /** Deletes a cached blob. Absent: tombstoned blobs stay cached until the cache is cleared. */
  remove?(hash: Sha256): Promise<void>;
};

export type ReplicaBlobsOptions = {
  cache: BlobCache;
  transport: PeerTransport;
  coordinator: PeerAddress;
  /** A blob fetch's timeout. Default 60 s. */
  timeoutMs?: number;
};

/** `ReplicaBlobs` that can also drop a blob the log tombstoned. */
export type LocalReplicaBlobs = ReplicaBlobs & { drop(hash: Sha256): Promise<void> };

const sha256 = (bytes: Uint8Array): Sha256 =>
  `sha256:${createHash("sha256").update(bytes).digest("hex")}`;

export function replicaBlobs(options: ReplicaBlobsOptions): LocalReplicaBlobs {
  const { cache, transport, coordinator } = options;
  const timeoutMs = options.timeoutMs ?? 60_000;
  /** One fetch per hash at a time: two viewers of one blob share it. */
  const inFlight = new Map<Sha256, Promise<{ content: Uint8Array; mediaType: string } | null>>();

  async function fetch(hash: Sha256, signal?: AbortSignal) {
    const answer = await transport.request(coordinator, {
      method: "GET",
      path: SYNC_ROUTES.blob.replace(":hash", encodeURIComponent(hash)),
      timeoutMs,
      ...(signal ? { signal } : {}),
    });
    if (!answer.ok)
      throw new BlobUnavailable(hash, `the coordinator is unreachable (${answer.error.code})`);
    const { status, headers, body } = answer.value;
    if (status === 404) return null;
    if (status !== 200) {
      const error = readError(answer.value);
      const why = "sync" in error ? error.sync.code : error.transport.message;
      throw new BlobUnavailable(hash, `the coordinator refused it (${why})`);
    }
    if (body.byteLength > SYNC_LIMITS.blobBytes)
      throw new BlobUnavailable(hash, "the coordinator sent more than a blob may hold");
    if (sha256(body) !== hash)
      throw new BlobUnavailable(hash, "the coordinator sent bytes with another hash");
    const mediaType = headers[MEDIA_TYPE_HEADER] ?? "application/octet-stream";
    const stored = await cache.put(body, mediaType);
    if (stored !== hash) throw new BlobUnavailable(hash, "the cache stored it under another hash");
    return { content: body, mediaType };
  }

  async function get(hash: Sha256, signal?: AbortSignal) {
    if (!isHash(hash)) return null;
    const local = await cache.get(hash);
    if (local && sha256(local.content) === hash) return local;
    if (local) await cache.remove?.(hash);
    let pending = inFlight.get(hash);
    if (!pending) {
      pending = fetch(hash, signal).finally(() => inFlight.delete(hash));
      inFlight.set(hash, pending);
    }
    return pending;
  }

  return {
    put: (content, mediaType) => cache.put(content, mediaType),
    get: (hash) => get(hash),
    async pin(hashes, signal) {
      let fetched = 0;
      const missing: Sha256[] = [];
      for (const hash of new Set(hashes)) {
        if (signal?.aborted) {
          missing.push(hash);
          continue;
        }
        const local = isHash(hash) && (await cache.get(hash));
        if (local && sha256(local.content) === hash) continue;
        try {
          if (await get(hash, signal)) fetched++;
          else missing.push(hash);
        } catch (error) {
          if (!(error instanceof BlobUnavailable)) throw error;
          missing.push(hash);
        }
      }
      return { fetched, missing };
    },
    async drop(hash) {
      if (isHash(hash)) await cache.remove?.(hash);
    },
  };
}

/** Every blob a run's events reference, once each: what `ReplicaBlobs.pin` takes. */
export function referencedBlobs(
  events: Iterable<EventEnvelope>,
  blobRefs: BlobReferences,
): Sha256[] {
  const hashes = new Set<Sha256>();
  for (const event of events) for (const hash of blobRefs(event)) hashes.add(hash);
  return [...hashes];
}

/** Reconstruct from durable events on restart. Execution holds remain independent of public retention. */
export function standbyReferences(
  events: Iterable<EventEnvelope>,
  live: BlobReferences,
  executionHeld: ReadonlyMap<Sha256, readonly string[]> = new Map(),
) {
  const links = new Map<Sha256, Map<string, string>>();
  const dead = new Set<Sha256>();
  const held = new Map<string, Set<Sha256>>();
  for (const event of events) {
    const run = event.stream.startsWith("run:") ? event.stream.slice(4) : "*";
    if (event.type === "artifact.tombstoned") {
      if (event.typeVersion === 1) {
        const { hash } = event.payload as { hash: Sha256 };
        links.delete(hash);
        dead.add(hash);
      } else if (event.typeVersion === 2) {
        const { sha256, refEvent } = event.payload as { sha256: Sha256; refEvent: string };
        links.get(sha256)?.delete(refEvent);
      }
      continue;
    }
    if (event.type === "stage.submitted") {
      const hashes = held.get(run) ?? new Set();
      for (const artifact of (event.payload as { artifacts: { hash: Sha256 }[] }).artifacts)
        hashes.add(artifact.hash);
      held.set(run, hashes);
    }
    if (
      event.type === "run.status_changed" &&
      ["succeeded", "no_op", "rejected", "failed", "expired", "canceled", "rolled_back"].includes(
        (event.payload as { to: string }).to,
      )
    )
      held.delete(run);
    for (const hash of live(event)) {
      if (dead.has(hash)) continue;
      const refs = links.get(hash) ?? new Map();
      refs.set(event.id, run);
      links.set(hash, refs);
    }
  }
  const refs = new Map<Sha256, Set<string>>();
  function add(hash: Sha256, run: string) {
    const runs = refs.get(hash) ?? new Set();
    runs.add(run);
    refs.set(hash, runs);
  }
  for (const [hash, entries] of links) for (const run of entries.values()) add(hash, run);
  // Legacy git hashes identify a commit pair without a blob. Hold only a materialized reference.
  for (const [run, hashes] of held) for (const hash of hashes) if (links.has(hash)) add(hash, run);
  for (const [hash, runs] of executionHeld)
    for (const run of runs.length ? runs : ["*"]) add(hash, run);
  return refs;
}

export async function standbyReadiness(
  refs: ReadonlyMap<Sha256, Set<string>>,
  blobs: ReplicaBlobs,
  baseline: boolean,
  caughtUp: boolean,
  signal?: AbortSignal,
) {
  const { missing } = await blobs.pin([...refs.keys()].sort(), signal);
  const runs = new Map<string, Sha256[]>();
  for (const hash of missing)
    for (const run of refs.get(hash) ?? ["*"]) {
      const held = runs.get(run) ?? [];
      held.push(hash);
      runs.set(run, held);
    }
  return {
    readiness: {
      caughtUp,
      missingBlobs: missing.length,
      missing: missing.slice(0, 32),
      ready: baseline && caughtUp && !missing.length,
    },
    holds: [...runs].map(([runId, missing]) => ({ runId, missing })),
  };
}
