/**
 * `WORKER_ROUTES` (ADR-0014): the coordinator's `WorkerService` as a `SyncRoutes` group the sync
 * server mounts after authentication, and lease blobs. One POST route per method, whose body is
 * the method's arguments after `worker` (`{ hello }`, `{ claim }`, `{ fence }`, `{ fence, report }`,
 * `{ fence, reason }`), answered with its `Result`: `{ "ok": true, "value": … }` with 200, or
 * `{ "ok": false, "error": WorkerRefusal }` with a 4xx or 5xx status. Malformed requests get a
 * `SyncErrorBody`.
 *
 * `worker` is always the node id the transport proved (`PeerIdentity.node`), never one from a
 * body, and its pools and tags come from its grant: the routes admit the peer's grant into the
 * dispatcher before every call. With `reauthenticate`, they also give the dispatcher a way to ask
 * for the grant again when a claim is about to be assigned (R1a-H8): a long-polled claim outlives
 * the authentication its request started with, and a quiet worker sends nothing else that would
 * carry a revocation.
 */
import { createHash } from "node:crypto";
import type { NodeId } from "@agentrail/contracts";
import type { Fence } from "@agentrail/core";
import { REMOTE_ADDR_HEADER } from "@agentrail/net";
import type {
  Dispatcher,
  GrantNow,
  Result,
  WorkerGrant,
  WorkerRefusal,
  WorkerService,
} from "@agentrail/workflow";
import {
  type InboundPeerRequest,
  LEASE_HEADER,
  MEDIA_TYPE_HEADER,
  NODE_HEADER,
  type PeerAuthenticator,
  type PeerIdentity,
  type PeerResponse,
  SYNC_LIMITS,
  SYNC_ROUTES,
  type SyncError,
  type SyncErrorBody,
  type SyncErrorCode,
  type SyncRoutes,
  WORKER_ROUTES,
} from "./contract.ts";

/** What the routes call: the dispatcher (`createScheduler(…).workers`). */
export type WorkerRoutesService = WorkerService & Pick<Dispatcher, "admit" | "blobs">;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

const json = (status: number, body: unknown): PeerResponse => ({
  status,
  headers: { "content-type": "application/json" },
  body: encoder.encode(JSON.stringify(body)),
});

const syncError = (status: number, code: SyncErrorCode, message: string): PeerResponse =>
  json(status, { ok: false, error: { code, message } } satisfies SyncErrorBody);

/** The HTTP status each refusal travels with. */
export const REFUSAL_STATUS: Record<WorkerRefusal["code"], number> = {
  stale_fence: 409,
  not_coordinator: 409,
  not_allowed: 403,
  blob_missing: 409,
  invalid_report: 422,
  unavailable: 503,
};

function answer(result: Result<unknown, WorkerRefusal>): PeerResponse {
  if (result.ok) return json(200, { ok: true, value: result.value ?? null });
  return json(REFUSAL_STATUS[result.error.code] ?? 400, { ok: false, error: result.error });
}

/** The grant a peer's identity carries. A worker over a Unix socket runs on this host: no relay. */
export function grantOf(peer: PeerIdentity): WorkerGrant {
  return {
    key: peer.key,
    pools: peer.pools ?? [],
    tags: peer.tags ?? [],
    relay: peer.transport !== "unix",
    trusted: false,
    person: peer.owner !== undefined,
  };
}

/** Who a peer is now, asked again: refused when it can't be proved (or not now: `unavailable`). */
export type Reauthenticate = (
  peer: PeerIdentity,
  request: InboundPeerRequest,
) => Promise<Result<PeerIdentity, SyncError>>;

export type WorkerRoutesOptions = {
  /**
   * Who the peer is now, asked when one of its claims is about to be assigned (R1a-H8). Without
   * it, a claim is assigned under the grant its worker's latest call proved.
   */
  reauthenticate?: Reauthenticate;
};

/**
 * `reauthenticate` for the sync server's own authenticator: a tailnet caller is proved again from
 * the request it sent (its `Factory-Net-Remote-Addr`, resolved with WhoIs, and the directory as
 * it stands now). A Unix socket's peer keeps its grant: it is the listener's configuration.
 */
export function reauthenticateWith(authenticator: PeerAuthenticator): Reauthenticate {
  return async (peer, request) => {
    if (peer.transport !== "tailnet") return { ok: true, value: peer };
    return authenticator.authenticate({
      transport: "tailnet",
      declaredNode: request.headers[NODE_HEADER] ?? peer.node,
      remoteAddr: request.headers[REMOTE_ADDR_HEADER] ?? "",
    });
  };
}

/**
 * The dispatcher's `GrantNow` for one call: the same node, under the same key and still a worker,
 * with its grant as it stands now; nothing when it isn't.
 */
function grantNow(reauthenticate: Reauthenticate, peer: PeerIdentity, request: InboundPeerRequest) {
  const now: GrantNow = async () => {
    const who = await reauthenticate(peer, request);
    if (!who.ok) return who.error.code === "unavailable" ? "unavailable" : undefined;
    const p = who.value;
    if (p.node !== peer.node || p.key !== peer.key || !p.roles.includes("worker")) return undefined;
    return grantOf(p);
  };
  return now;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function isFence(v: unknown): v is Fence {
  return (
    isRecord(v) &&
    typeof v.stream === "string" &&
    typeof v.holder === "string" &&
    Number.isSafeInteger(v.epoch) &&
    Number.isSafeInteger(v.generation)
  );
}

const BLOBS = WORKER_ROUTES.blob.replace(":hash", "");
const HASH = /^sha256:[0-9a-f]{64}$/;

export function workerRoutes(
  service: WorkerRoutesService,
  options: WorkerRoutesOptions = {},
): SyncRoutes {
  const { reauthenticate } = options;
  async function blob(
    worker: NodeId,
    request: InboundPeerRequest,
    hash: string,
  ): Promise<PeerResponse> {
    if (!HASH.test(hash)) return syncError(400, "invalid", "A blob is named by its sha256.");
    let fence: unknown;
    try {
      fence = JSON.parse(request.headers[LEASE_HEADER] ?? "");
    } catch {
      fence = undefined;
    }
    if (!isFence(fence)) return syncError(400, "invalid", `${LEASE_HEADER} must name the lease.`);
    if (request.method === "GET") {
      const read = await service.blobs.read(worker, fence, hash);
      if (!read.ok) return answer(read);
      if (read.value === null) return syncError(404, "not_found", "No such blob.");
      return {
        status: 200,
        headers: {
          "content-type": "application/octet-stream",
          [MEDIA_TYPE_HEADER]: read.value.mediaType,
        },
        body: read.value.content,
      };
    }
    if (request.method !== "PUT") return syncError(400, "invalid", "Blobs are read and uploaded.");
    if (request.body.byteLength > SYNC_LIMITS.blobBytes)
      return syncError(413, "too_large", "The blob is larger than an upload may be.");
    const digest = `sha256:${createHash("sha256").update(request.body).digest("hex")}`;
    if (digest !== hash)
      return syncError(400, "invalid", "The bytes don't hash to the blob's name.");
    const mediaType = request.headers[MEDIA_TYPE_HEADER] ?? "application/octet-stream";
    const written = await service.blobs.write(worker, fence, hash, request.body, mediaType);
    if (!written.ok) return answer(written);
    return json(written.value.existing ? 200 : 201, { ok: true, value: written.value });
  }

  return {
    prefix: SYNC_ROUTES.worker,
    async handle(peer, request) {
      if (!peer.roles.includes("worker"))
        return syncError(403, "forbidden", "Only a worker may use the worker routes.");
      // Who the transport proved, with its grant: the dispatcher never takes either from a body.
      const worker = peer.node;
      service.admit(
        worker,
        grantOf(peer),
        reauthenticate ? grantNow(reauthenticate, peer, request) : undefined,
      );
      const path = request.path.split("?")[0] ?? "";
      if (path.startsWith(BLOBS))
        return blob(worker, request, decodeURIComponent(path.slice(BLOBS.length)));
      if (request.method !== "POST") return syncError(400, "invalid", "Worker calls are POSTs.");
      if (request.body.byteLength > SYNC_LIMITS.requestBytes)
        return syncError(413, "too_large", "The request is larger than a worker call may be.");
      let body: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(decoder.decode(request.body));
        if (!isRecord(parsed)) throw new Error("not an object");
        body = parsed;
      } catch {
        return syncError(400, "invalid", "The body must be a JSON object.");
      }
      switch (path) {
        case WORKER_ROUTES.hello:
          if (!isRecord(body.hello)) return syncError(400, "invalid", "hello is missing.");
          return answer(
            await service.hello(worker, body.hello as Parameters<WorkerService["hello"]>[1]),
          );
        case WORKER_ROUTES.claim: {
          const claim = body.claim;
          if (!isRecord(claim) || typeof claim.claimId !== "string")
            return syncError(400, "invalid", "claim is missing.");
          const waitMs = Math.min(Math.max(0, Number(claim.waitMs) || 0), SYNC_LIMITS.waitMs);
          return answer(
            await service.claim(
              worker,
              { ...(claim as Parameters<WorkerService["claim"]>[1]), waitMs },
              request.signal,
            ),
          );
        }
        case WORKER_ROUTES.renew:
        case WORKER_ROUTES.pushes:
        case WORKER_ROUTES.report:
        case WORKER_ROUTES.release: {
          if (!isFence(body.fence)) return syncError(400, "invalid", "fence is missing.");
          const fence = body.fence;
          if (path === WORKER_ROUTES.renew) return answer(await service.renew(worker, fence));
          if (path === WORKER_ROUTES.pushes) return answer(await service.pushes(worker, fence));
          if (path === WORKER_ROUTES.release) {
            if (body.reason !== "shutdown")
              return syncError(400, "invalid", "A lease is released only at shutdown.");
            return answer(await service.release(worker, fence, "shutdown"));
          }
          if (!isRecord(body.report)) return syncError(400, "invalid", "report is missing.");
          return answer(
            await service.report(
              worker,
              fence,
              body.report as Parameters<WorkerService["report"]>[2],
            ),
          );
        }
        default:
          return syncError(404, "not_found", "No such worker route.");
      }
    },
  };
}
