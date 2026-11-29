/**
 * `WORKER_ROUTES` (ADR-0014): the coordinator's `WorkerService` as a `SyncRoutes` group the sync
 * server mounts after authentication, lease blobs, and a fanout branch's blackboard (P2-32b). One
 * POST route per method, whose body is the method's arguments after `worker` (`{ hello }`,
 * `{ claim }`, `{ fence }`, `{ fence, report }`, `{ fence, reason }`, `{ fence, note }`), answered
 * with its `Result`: `{ "ok": true, "value": … }` with 200, or
 * `{ "ok": false, "error": WorkerRefusal }` with a 4xx or 5xx status. Malformed requests get a
 * `SyncErrorBody`.
 *
 * `worker` is always the node id the transport proved (`PeerIdentity.node`), never one from a
 * body, and its pools and tags come from its grant: the routes admit the peer's grant into the
 * dispatcher before every call, with a way to ask for it again when a claim is about to be
 * assigned (R1a-H8): a long-polled claim outlives the authentication its request started with,
 * and a quiet worker sends nothing else that would carry a revocation. That way is plain data the
 * dispatcher keeps until the worker's next call: the peer's identity and the two transport fields
 * it is proved again from, never the request (a blob upload's body may be 256 MiB). Without
 * `reauthenticate` a worker over the tailnet is assigned nothing (its claims are refused, never
 * served from the grant its call carried); a Unix socket's worker keeps its configured grant.
 */
import { createHash } from "node:crypto";
import type { NodeId, TailnetIdentity } from "@agentrail/contracts";
import type { Fence } from "@agentrail/core";
import type { HarnessEvent } from "@agentrail/harness";
import { REMOTE_ADDR_HEADER } from "@agentrail/net";
import type {
  ControlReply,
  Dispatcher,
  GrantCheck,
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
  type WorkerBlackboard,
} from "./contract.ts";

/**
 * What the routes call: the dispatcher (`createScheduler(…).workers`). Without `blackboard` the
 * blackboard routes answer 404.
 */
export type WorkerRoutesService = WorkerService &
  Pick<Dispatcher, "admit" | "blobs"> & { blackboard?: WorkerBlackboard };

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
  stale_epoch: 409,
  epoch_conflict: 409,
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
    // The names the tailnet proved for it (P2-49): where its previews may be recorded.
    ...(peer.tailnetNames && peer.tailnetNames.length > 0
      ? { tailnetNames: [...peer.tailnetNames] }
      : {}),
  };
}

/**
 * The transport fields a peer's call carried that it is proved again from, copied out of the
 * request: never the request itself.
 */
export type PeerCall = {
  /** The node id the call declared (`NODE_HEADER`). */
  declaredNode: string;
  /** factory-net's `Factory-Net-Remote-Addr` (on the tailnet; empty otherwise). */
  remoteAddr: string;
};

/** The transport fields of one call (`PeerCall`), and nothing else of it. */
export function callOf(peer: PeerIdentity, request: InboundPeerRequest): PeerCall {
  return {
    declaredNode: request.headers[NODE_HEADER] ?? peer.node,
    remoteAddr: request.headers[REMOTE_ADDR_HEADER] ?? "",
  };
}

/** Who a peer is now, asked again: refused when it can't be proved (or not now: `unavailable`). */
export type Reauthenticate = (
  peer: PeerIdentity,
  call: PeerCall,
) => Promise<Result<PeerIdentity, SyncError>>;

export type WorkerRoutesOptions = {
  /**
   * Who the peer is now, asked when one of its claims is about to be assigned (R1a-H8). Required
   * to serve workers over the tailnet: without it their claims are refused, never assigned under
   * the grant a worker's latest call proved. A Unix socket's worker keeps its configured grant.
   */
  reauthenticate?: Reauthenticate;
};

/**
 * `reauthenticate` for the sync server's own authenticator: a tailnet caller is proved again from
 * the transport fields its call carried (its `Factory-Net-Remote-Addr`, resolved with WhoIs, and
 * the directory as it stands now). A Unix socket's peer keeps its grant: it is the listener's
 * configuration. An HTTPS peer's verified node and key are checked against the current directory.
 */
export function reauthenticateWith(authenticator: PeerAuthenticator): Reauthenticate {
  return async (peer, call) => {
    if (peer.transport === "unix") return { ok: true, value: peer };
    if (peer.transport === "https")
      return authenticator.authenticate({
        transport: "https",
        declaredNode: peer.node,
        key: peer.key,
      });
    return authenticator.authenticate({
      transport: "tailnet",
      declaredNode: call.declaredNode,
      remoteAddr: call.remoteAddr,
    });
  };
}

/** What the dispatcher keeps to prove a worker again: its identity and its call's fields. */
export type WorkerProof = { peer: PeerIdentity; call: PeerCall };

/**
 * The dispatcher's `GrantCheck` ask, one for the route group (so it holds nothing of any one
 * call): the same node, under the same key and still a worker, with its grant as it stands now;
 * nothing when it isn't.
 */
function asker(reauthenticate: Reauthenticate): GrantCheck<WorkerProof>["ask"] {
  return async ({ peer, call }) => {
    const who = await reauthenticate(peer, call);
    if (!who.ok) return who.error.code === "unavailable" ? "unavailable" : undefined;
    const p = who.value;
    if (p.node !== peer.node || p.key !== peer.key || !p.roles.includes("worker")) return undefined;
    return grantOf(p);
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function isIdentity(value: unknown): value is TailnetIdentity {
  return (
    isRecord(value) &&
    value.kind === "tailnet" &&
    typeof value.login === "string" &&
    value.login.length > 0 &&
    value.login.length <= 320 &&
    (value.id === undefined ||
      (typeof value.id === "string" && value.id.length > 0 && value.id.length <= maxLiveIdLength))
  );
}

const maxLiveIdLength = 256;
const maxSessionEventBytes = 1024 * 1024;
const guidanceOutcomes = new Set(["interrupted", "next_turn", "injected", "unsupported"]);

function isFence(v: unknown): v is Fence {
  return (
    isRecord(v) &&
    typeof v.stream === "string" &&
    typeof v.holder === "string" &&
    Number.isSafeInteger(v.epoch) &&
    Number.isSafeInteger(v.generation)
  );
}

const fields = (o: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(o).length === keys.length && keys.every((k) => Object.hasOwn(o, k));
const id = (x: unknown): x is string =>
  typeof x === "string" && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,255}$/.test(x);
const count = (x: unknown): x is number =>
  typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
function controlReply(x: unknown): x is ControlReply {
  if (!isRecord(x) || !id(x.leaseId) || !id(x.controlId)) return false;
  const base = ["leaseId", "controlId", "op"];
  switch (x.op) {
    case "paused":
    case "quiesced":
    case "failed":
      return fields(x, base);
    case "output":
      return (
        fields(x, [...base, "seq", "chunk", "text"]) &&
        count(x.seq) &&
        x.seq > 0 &&
        count(x.chunk) &&
        x.chunk > 0 &&
        typeof x.text === "string" &&
        Buffer.byteLength(x.text) <= 16384
      );
    case "done":
      return (
        fields(x, [...base, "seq", "exitCode"]) &&
        count(x.seq) &&
        x.seq > 0 &&
        Number.isSafeInteger(x.exitCode)
      );
    default:
      return false;
  }
}

const BLOBS = WORKER_ROUTES.blob.replace(":hash", "");
const HASH = /^sha256:[0-9a-f]{64}$/;

export function workerRoutes(
  service: WorkerRoutesService,
  options: WorkerRoutesOptions = {},
): SyncRoutes {
  const ask = options.reauthenticate ? asker(options.reauthenticate) : undefined;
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
      // Without a way to prove a tailnet worker again, it is admitted with none, and the
      // dispatcher assigns it nothing (R1a-H8).
      service.admit(
        worker,
        grantOf(peer),
        ask ? { proof: { peer, call: callOf(peer, request) }, ask } : undefined,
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
        case `${SYNC_ROUTES.worker}control/poll`:
        case `${SYNC_ROUTES.worker}control/reply`: {
          const f = body.fence;
          if (
            !isFence(f) ||
            !isRecord(f) ||
            !fields(f, ["stream", "holder", "epoch", "generation"]) ||
            f.stream.length > 512 ||
            f.holder !== worker
          )
            return syncError(400, "invalid", "Invalid control fence.");
          if (path.endsWith("/poll")) {
            if (
              !fields(body, ["fence", "after", "waitMs"]) ||
              !count(body.after) ||
              !count(body.waitMs) ||
              body.waitMs > SYNC_LIMITS.waitMs
            )
              return syncError(400, "invalid", "Invalid poll.");
            if (service.controlPoll)
              return answer(
                await service.controlPoll(worker, f, body.after, body.waitMs, request.signal),
              );
          } else {
            if (!fields(body, ["fence", "reply"]) || !controlReply(body.reply))
              return syncError(400, "invalid", "Invalid control reply.");
            if (service.controlReply)
              return answer(await service.controlReply(worker, f, body.reply));
          }
          return syncError(404, "not_found", "Control unavailable.");
        }
        case `${SYNC_ROUTES.worker}reviews/claim`: {
          const c = body.claim;
          if (
            !fields(body, ["claim"]) ||
            !isRecord(c) ||
            !fields(c, [
              "claimId",
              "free",
              "waitMs",
              ...(c.pools === undefined ? [] : ["pools"]),
            ]) ||
            !id(c.claimId) ||
            !count(c.free) ||
            !count(c.waitMs) ||
            c.waitMs > SYNC_LIMITS.waitMs ||
            (c.pools !== undefined && !(Array.isArray(c.pools) && c.pools.every(id)))
          )
            return syncError(400, "invalid", "Invalid review claim.");
          if (!service.reviewClaim)
            return syncError(404, "not_found", "Review previews unavailable.");
          return answer(
            await service.reviewClaim(
              worker,
              {
                claimId: c.claimId,
                free: c.free,
                waitMs: c.waitMs,
                ...(Array.isArray(c.pools) ? { pools: c.pools } : {}),
              },
              request.signal,
            ),
          );
        }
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
        case WORKER_ROUTES.previewOpened:
        case WORKER_ROUTES.previewClosed:
        case WORKER_ROUTES.previewViewer:
        case WORKER_ROUTES.sessionEvents:
        case WORKER_ROUTES.guidanceDelivered: {
          if (!isFence(body.fence)) return syncError(400, "invalid", "fence is missing.");
          const { fence } = body;
          const invalid = () =>
            syncError(400, "invalid", "Invalid worker preview or session request.");
          if (fence.stream.length > 512 || fence.holder.length > maxLiveIdLength) return invalid();
          const missing = () => syncError(404, "not_found", "No such worker route.");
          if (path === WORKER_ROUTES.previewOpened) {
            if (!service.previewOpened) return missing();
            const preview = body.preview;
            if (
              !isRecord(preview) ||
              typeof preview.port !== "number" ||
              !Number.isInteger(preview.port) ||
              preview.port < 1024 ||
              preview.port > 65535 ||
              typeof preview.url !== "string" ||
              preview.url.length > 2048
            )
              return invalid();
            const url = URL.parse(preview.url);
            if (
              !url ||
              !["http:", "https:"].includes(url.protocol) ||
              url.username ||
              url.password ||
              url.pathname !== "/" ||
              url.search ||
              url.hash
            )
              return invalid();
            return answer(
              await service.previewOpened(worker, fence, { port: preview.port, url: preview.url }),
            );
          }
          if (path === WORKER_ROUTES.previewClosed) {
            if (!service.previewClosed) return missing();
            const closed = body.closed;
            if (
              !isRecord(closed) ||
              typeof closed.previewId !== "string" ||
              closed.previewId.length > maxLiveIdLength ||
              (closed.detail !== undefined &&
                (typeof closed.detail !== "string" || closed.detail.length > 4096))
            )
              return invalid();
            return answer(
              await service.previewClosed(worker, fence, {
                previewId: closed.previewId,
                ...(typeof closed.detail === "string" ? { detail: closed.detail } : {}),
              }),
            );
          }
          if (path === WORKER_ROUTES.previewViewer) {
            if (!service.previewViewer) return missing();
            const viewer = body.request;
            if (
              !isRecord(viewer) ||
              typeof viewer.previewId !== "string" ||
              viewer.previewId.length > maxLiveIdLength ||
              !isIdentity(viewer.identity)
            )
              return invalid();
            return answer(
              await service.previewViewer(worker, fence, {
                previewId: viewer.previewId,
                identity: viewer.identity,
              }),
            );
          }
          if (path === WORKER_ROUTES.sessionEvents) {
            if (!service.sessionEvents) return missing();
            const events = body.events;
            if (
              !Array.isArray(events) ||
              events.length > 64 ||
              !events.every(
                (event: unknown) =>
                  isRecord(event) &&
                  typeof event.type === "string" &&
                  Number.isSafeInteger(event.seq) &&
                  Number.isSafeInteger(event.turn) &&
                  Buffer.byteLength(JSON.stringify(event)) <= maxSessionEventBytes,
              )
            )
              return invalid();
            return answer(await service.sessionEvents(worker, fence, events as HarnessEvent[]));
          }
          if (!service.guidanceDelivered) return missing();
          const delivered = body.delivered;
          if (
            !Array.isArray(delivered) ||
            delivered.length > 64 ||
            !delivered.every(
              (item: unknown) =>
                isRecord(item) &&
                typeof item.id === "string" &&
                item.id.length <= maxLiveIdLength &&
                typeof item.outcome === "string" &&
                guidanceOutcomes.has(item.outcome),
            )
          )
            return invalid();
          return answer(await service.guidanceDelivered(worker, fence, delivered));
        }
        case WORKER_ROUTES.blackboardRead:
        case WORKER_ROUTES.blackboardAppend: {
          // Under the lease the body names; the dispatcher checks it is the worker's, live, and a
          // branch of a fanout that shares a blackboard.
          const board = service.blackboard;
          if (!board) return syncError(404, "not_found", "No such worker route.");
          if (!isFence(body.fence)) return syncError(400, "invalid", "fence is missing.");
          if (path === WORKER_ROUTES.blackboardRead) {
            const { after, limit } = body;
            if (
              (after !== undefined && typeof after !== "string") ||
              (limit !== undefined && (!Number.isSafeInteger(limit) || (limit as number) < 1))
            )
              return syncError(
                400,
                "invalid",
                "after is a page's next cursor, and limit a positive integer.",
              );
            return answer(
              await board.read(worker, body.fence, {
                ...(typeof after === "string" ? { after } : {}),
                ...(typeof limit === "number" ? { limit } : {}),
              }),
            );
          }
          const note = body.note;
          if (
            !isRecord(note) ||
            typeof note.text !== "string" ||
            (note.previousDigest !== undefined && typeof note.previousDigest !== "string")
          )
            return syncError(400, "invalid", "note needs its text, and the revision read.");
          return answer(
            await board.append(worker, body.fence, {
              text: note.text,
              ...(typeof note.previousDigest === "string"
                ? { previousDigest: note.previousDigest }
                : {}),
            }),
          );
        }
        default:
          return syncError(404, "not_found", "No such worker route.");
      }
    },
  };
}
