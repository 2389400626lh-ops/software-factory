/**
 * The worker's side of `WORKER_ROUTES` (ADR-0014): a `WorkerService` over a `PeerTransport`, with
 * a fanout branch's blackboard (`blackboard`, P2-32b), and `LeaseBlobs`. `factory worker` hands
 * the client to the worker runner (`createWorkerRunner` in `@agentrail/workflow`), so the runner
 * is the same code in-process and across machines.
 *
 * The client never retries on its own and never throws for network trouble: a request that got
 * no answer is `unavailable` (the runner keeps a claim's id and a report's bytes, and sends them
 * again). The `worker` argument is ignored on the wire: the coordinator takes the worker's id
 * from what the transport proved.
 */
import { createHash } from "node:crypto";
import type { Sha256 } from "@agentrail/contracts";
import type { Fence } from "@agentrail/core";
import type { BlobStore, Result, WorkerRefusal, WorkerService } from "@agentrail/workflow";
import {
  LEASE_HEADER,
  type LeaseBlobs,
  MEDIA_TYPE_HEADER,
  type PeerAddress,
  type PeerTransport,
  SYNC_ROUTES,
  type SyncError,
  WORKER_ROUTES,
  type WorkerBlackboard,
} from "./contract.ts";

export type WorkerClientOptions = {
  transport: PeerTransport;
  /** The coordinator, by the one address the worker was given (`--coordinator`). */
  coordinator: PeerAddress;
  /** Per request. Default 15 s; claims also allow for polling, preparation and handover. */
  timeoutMs?: number;
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();
/** The dispatcher's default 120 s preparation bound plus the 10 s handover cap. */
const CLAIM_SETUP_MS = 130_000;

/** A transport-level answer as the worker protocol's refusal. */
function fromSyncError(error: SyncError): WorkerRefusal {
  switch (error.code) {
    case "unauthenticated":
    case "forbidden":
      return { code: "not_allowed", message: error.message };
    case "not_coordinator":
      return {
        code: "not_coordinator",
        message: error.message,
        ...(error.coordinator ? { coordinator: error.coordinator } : {}),
      };
    case "unavailable":
    case "clock_skew":
      return {
        code: "unavailable",
        message: error.message,
        ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
      };
    default:
      return { code: "invalid_report", message: `${error.code}: ${error.message}` };
  }
}

const REFUSALS = new Set<string>([
  "stale_fence",
  "not_coordinator",
  "not_allowed",
  "blob_missing",
  "invalid_report",
  "unavailable",
]);

export function workerClient(
  options: WorkerClientOptions,
): WorkerService & { blackboard: WorkerBlackboard } {
  const timeoutMs = options.timeoutMs ?? 15_000;
  async function call<T>(
    route: string,
    body: unknown,
    extra: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<Result<T, WorkerRefusal>> {
    const sent = await options.transport.request(options.coordinator, {
      method: "POST",
      // The whole route, prefix included: the transports send the path as given (H2).
      path: route,
      headers: { "content-type": "application/json" },
      body: encoder.encode(JSON.stringify(body)),
      ...(extra.signal ? { signal: extra.signal } : {}),
      timeoutMs: extra.timeoutMs ?? timeoutMs,
    });
    if (!sent.ok)
      return {
        ok: false,
        error: { code: "unavailable", message: `${sent.error.code}: ${sent.error.message}` },
      };
    let parsed: unknown;
    try {
      parsed = JSON.parse(decoder.decode(sent.value.body));
    } catch {
      return {
        ok: false,
        error: { code: "unavailable", message: `the coordinator answered ${sent.value.status}` },
      };
    }
    const r = parsed as { ok?: unknown; value?: unknown; error?: { code?: unknown } };
    if (r.ok === true && sent.value.status < 300) return { ok: true, value: r.value as T };
    const error = r.error as (WorkerRefusal | SyncError) | undefined;
    if (r.ok === false && error && typeof error.code === "string")
      return {
        ok: false,
        error: REFUSALS.has(error.code)
          ? (error as WorkerRefusal)
          : fromSyncError(error as SyncError),
      };
    return {
      ok: false,
      error: { code: "unavailable", message: `the coordinator answered ${sent.value.status}` },
    };
  }
  return {
    hello: (_worker, hello) => call(WORKER_ROUTES.hello, { hello }),
    claim: (_worker, claim, signal) =>
      call(
        WORKER_ROUTES.claim,
        { claim },
        { signal, timeoutMs: timeoutMs + claim.waitMs + CLAIM_SETUP_MS },
      ),
    reviewClaim: (_worker, claim, signal) =>
      call(
        SYNC_ROUTES.worker + "reviews/claim",
        { claim },
        { signal, timeoutMs: timeoutMs + claim.waitMs + CLAIM_SETUP_MS },
      ),
    controlPoll: (_worker, fence, after, waitMs, signal) =>
      call(
        SYNC_ROUTES.worker + "control/poll",
        { fence, after, waitMs },
        { signal, timeoutMs: timeoutMs + waitMs },
      ),
    controlReply: (_worker, fence, reply) =>
      call(SYNC_ROUTES.worker + "control/reply", { fence, reply }),
    renew: (_worker, fence) => call(WORKER_ROUTES.renew, { fence }),
    pushes: (_worker, fence) => call(WORKER_ROUTES.pushes, { fence }),
    report: (_worker, fence, report) => call(WORKER_ROUTES.report, { fence, report }),
    release: (_worker, fence, reason) => call(WORKER_ROUTES.release, { fence, reason }),
    previewOpened: (_worker, fence, preview) =>
      call(WORKER_ROUTES.previewOpened, { fence, preview }),
    previewClosed: (_worker, fence, closed) => call(WORKER_ROUTES.previewClosed, { fence, closed }),
    previewViewer: (_worker, fence, request) =>
      call(WORKER_ROUTES.previewViewer, { fence, request }),
    sessionEvents: (_worker, fence, events) => call(WORKER_ROUTES.sessionEvents, { fence, events }),
    guidanceDelivered: (_worker, fence, delivered) =>
      call(WORKER_ROUTES.guidanceDelivered, { fence, delivered }),
    /** The run's blackboard under a branch's lease; a retried note lands once. */
    blackboard: {
      read: (_worker, fence, page = {}) => call(WORKER_ROUTES.blackboardRead, { fence, ...page }),
      append: (_worker, fence, note) => call(WORKER_ROUTES.blackboardAppend, { fence, note }),
    },
  };
}

/**
 * Reads and uploads under one lease (`WORKER_ROUTES.blob`). `put` hashes the bytes and uploads
 * them, throwing when the coordinator didn't take them; `get` is `null` for a blob it doesn't hold.
 */
export function leaseBlobs(options: WorkerClientOptions): LeaseBlobs {
  const timeoutMs = options.timeoutMs ?? 120_000;
  return (fence: Fence): BlobStore => {
    const path = (hash: string) => WORKER_ROUTES.blob.replace(":hash", encodeURIComponent(hash));
    const lease = JSON.stringify(fence);
    return {
      async put(content, mediaType) {
        const bytes = typeof content === "string" ? encoder.encode(content) : content;
        const hash = `sha256:${createHash("sha256").update(bytes).digest("hex")}` as Sha256;
        const sent = await options.transport.request(options.coordinator, {
          method: "PUT",
          path: path(hash),
          headers: { [LEASE_HEADER]: lease, [MEDIA_TYPE_HEADER]: mediaType },
          body: bytes,
          timeoutMs,
        });
        if (!sent.ok) throw new Error(`upload of ${hash} failed: ${sent.error.message}`);
        if (sent.value.status !== 200 && sent.value.status !== 201)
          throw new Error(
            `upload of ${hash} refused (${sent.value.status}): ${decoder.decode(sent.value.body).slice(0, 300)}`,
          );
        return hash;
      },
      async get(hash) {
        const sent = await options.transport.request(options.coordinator, {
          method: "GET",
          path: path(hash),
          headers: { [LEASE_HEADER]: lease },
          timeoutMs,
        });
        if (!sent.ok) throw new Error(`read of ${hash} failed: ${sent.error.message}`);
        if (sent.value.status === 404) return null;
        if (sent.value.status !== 200)
          throw new Error(
            `read of ${hash} refused (${sent.value.status}): ${decoder.decode(sent.value.body).slice(0, 300)}`,
          );
        return {
          content: sent.value.body,
          mediaType: sent.value.headers[MEDIA_TYPE_HEADER] ?? "application/octet-stream",
        };
      },
    };
  };
}
