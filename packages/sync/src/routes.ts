/**
 * The sync routes a node serves (ADR-0013, "Wire format"): hello, the log, one commit for a
 * stub, and referenced blobs. They are a `SyncRoutes` group; `syncServer` authenticates each
 * request and hands it to the group that owns its path, so P2-02's worker routes mount beside
 * these.
 *
 * | Caller    | hello | log, commit | blob GET             |
 * | --------- | ----- | ----------- | -------------------- |
 * | `replica` | yes   | yes         | any referenced blob  |
 * | `worker`  | yes   | no (403)    | no (403): `WORKER_ROUTES.blob`, under its lease |
 *
 * A replica's node serves hello only: the log, commits and blobs answer `not_coordinator`.
 */

import type { Sha256 } from "@agentrail/contracts";
import { isReservedWriterId } from "@agentrail/core";
import type { BlobStore } from "@agentrail/workflow";
import {
  errorResponse,
  isHandoffRequest,
  isHash,
  isHello,
  isNodeId,
  okResponse,
  parseJson,
  parseLogQuery,
  splitPath,
  syncError,
} from "./codec.ts";
import {
  type CommitRef,
  type InboundPeerRequest,
  MEDIA_TYPE_HEADER,
  type PeerAuthenticator,
  type PeerIdentity,
  type PeerResponse,
  SYNC_LIMITS,
  SYNC_PREFIX,
  SYNC_PROTOCOL,
  SYNC_ROUTES,
  type SyncHello,
  type SyncRoutes,
  type SyncWelcome,
  type TransportCaller,
} from "./contract.ts";
import type { LogSource } from "./source.ts";

/** What the routes tell the node about its peers: for logs and the node list. Never an error. */
export type PeerSeen =
  | { kind: "hello"; peer: PeerIdentity; hello: SyncHello; at: number }
  /** A peer claimed commits beyond this log's head, or of another chain. Refused, not obeyed. */
  | { kind: "refused"; peer: PeerIdentity; code: "fork" | "ahead"; after: CommitRef; at: number };

export type SyncRoutesOptions = {
  log: LogSource;
  /** The coordinator's blobs, and whether the log references one that no tombstone removed. */
  blobs?: {
    store: BlobStore;
    referenced(hash: Sha256): Promise<boolean>;
    executionHeld?(hash: Sha256): Promise<boolean>;
    expired?(hash: Sha256, now: number): Promise<boolean>;
  };
  clock?: () => number;
  /** Largest clock difference accepted from a peer (`SYNC_LIMITS.skewMs`). */
  maxSkewMs?: number;
  /** Longest a long-poll is held (`SYNC_LIMITS.waitMs`). Tests make it short. */
  maxWaitMs?: number;
  onPeer?: (seen: PeerSeen) => void;
};

const forbidden = (what: string) => errorResponse(syncError("forbidden", what));
const invalid = (what: string) => errorResponse(syncError("invalid", what));

export function syncRoutes(options: SyncRoutesOptions): SyncRoutes {
  const { log, blobs } = options;
  const clock = options.clock ?? Date.now;
  const maxSkewMs = options.maxSkewMs ?? SYNC_LIMITS.skewMs;
  const maxWaitMs = Math.min(options.maxWaitMs ?? SYNC_LIMITS.waitMs, SYNC_LIMITS.waitMs);
  const seen = (event: PeerSeen) => {
    try {
      options.onPeer?.(event);
    } catch {
      // An observer never breaks a route.
    }
  };

  async function hello(peer: PeerIdentity, request: InboundPeerRequest): Promise<PeerResponse> {
    const parsed = parseJson(request.body);
    const body = parsed?.value as { protocol?: unknown } | undefined;
    if (typeof body !== "object" || body === null) return invalid("hello is a JSON object");
    if (body.protocol !== SYNC_PROTOCOL)
      return errorResponse(
        syncError("protocol", `this node speaks sync protocol ${SYNC_PROTOCOL}`),
      );
    if (!isHello(body)) return invalid("malformed hello");
    const now = clock();
    // Before any commit moves (ADR-0013 condition 1).
    const skew = Math.abs(body.clock - now);
    if (skew > maxSkewMs)
      return errorResponse(
        syncError(
          "clock_skew",
          `your clock and this node's differ by ${skew} ms; at most ${maxSkewMs} ms is allowed`,
        ),
      );

    const state = await log.authority();
    if (state.state === "coordinator" || state.state === "replica")
      seen({ kind: "hello", peer, hello: body, at: now });
    const authority = state.state === "replica" ? state.following : state.authority;
    const head = await log.head();
    const welcome: SyncWelcome = {
      protocol: SYNC_PROTOCOL,
      node: log.node,
      state: state.state,
      ...("successor" in state ? { successor: state.successor } : {}),
      ...(log.handoff ? { promotionVersion: 1 } : {}),
      ...(authority ? { authority } : {}),
      ...(head ? { head } : {}),
      granted: body.roles.filter((role) => peer.roles.includes(role)),
      serverTime: now,
      maxSkewMs,
    };
    return okResponse(welcome);
  }

  async function page(
    peer: PeerIdentity,
    request: InboundPeerRequest,
    search: URLSearchParams,
  ): Promise<PeerResponse> {
    const query = parseLogQuery(search);
    if (!query.ok) return errorResponse(query.error);
    const { after, limit = SYNC_LIMITS.pageCommits, waitMs = 0 } = query.value;
    if (limit < 1) return invalid("limit is at least 1");
    const read = async () => {
      const result = await log.page(after, limit);
      if (!result.ok && after && (result.error.code === "fork" || result.error.code === "ahead"))
        seen({ kind: "refused", peer, code: result.error.code, after, at: clock() });
      return result;
    };
    let result = await read();
    if (result.ok && result.value.commits.length === 0 && waitMs > 0 && !request.signal.aborted) {
      // Nothing yet: hold the request until a commit lands, the wait runs out or the caller goes.
      const wait = new AbortController();
      const stop = () => wait.abort();
      const timer = setTimeout(stop, Math.min(waitMs, maxWaitMs));
      request.signal.addEventListener("abort", stop, { once: true });
      try {
        await log.appended(after, wait.signal);
      } finally {
        clearTimeout(timer);
        request.signal.removeEventListener("abort", stop);
      }
      result = await read();
    }
    return result.ok ? okResponse(result.value) : errorResponse(result.error);
  }

  async function commit(writer: string, seq: string, search: URLSearchParams) {
    const chain = search.get("chain");
    const n = /^[1-9][0-9]{0,15}$/.test(seq) ? Number(seq) : Number.NaN;
    if (!isNodeId(writer) || !Number.isSafeInteger(n) || !isHash(chain))
      return invalid("a commit is named <writer>/<seq>, with its chain in the query");
    const ref: CommitRef = { writer, seq: n, chain };
    const bytes = await log.commit(ref);
    if (!bytes.ok) return errorResponse(bytes.error);
    return {
      status: 200,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: bytes.value,
    };
  }

  async function blob(hash: string, standby: boolean): Promise<PeerResponse> {
    const state = await log.authority();
    if (state.state === "replica")
      return errorResponse(
        syncError("not_coordinator", "this node is a replica: ask the coordinator for blobs", {
          ...(state.following ? { coordinator: state.following.coordinator } : {}),
        }),
      );
    const missing = errorResponse(syncError("not_found", "no such blob"));
    // One answer for "never existed", "not referenced" and "tombstoned": nothing to probe.
    if (
      !blobs ||
      !isHash(hash) ||
      !((await blobs.referenced(hash)) || (standby && (await blobs.executionHeld?.(hash))))
    )
      return missing;
    const found = await blobs.store.get(hash);
    if (!found || (await blobs.expired?.(hash, clock()))) return missing;
    if (found.content.byteLength > SYNC_LIMITS.blobBytes)
      return errorResponse(syncError("too_large", "the blob is over the size a node serves"));
    return {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        [MEDIA_TYPE_HEADER]: found.mediaType,
      },
      body: found.content,
    };
  }

  return {
    async admitWorker() {
      const state = await log.authority();
      if (
        state.state === "retired" ||
        state.state === "handing_off" ||
        state.state === "recovering"
      )
        return syncError("not_coordinator", "coordinator admission is closed", {
          reason: state.state,
        });
    },
    prefix: SYNC_PREFIX,
    async handle(peer, request) {
      const { pathname, search } = splitPath(request.path);
      const standby = peer.roles.includes("standby") && !peer.roles.includes("filtered_replica");
      const replica =
        !peer.roles.includes("filtered_replica") && (peer.roles.includes("replica") || standby);
      if (pathname === SYNC_ROUTES.handoff && log.handoff) {
        if (request.method !== "POST") return invalid("handoff requires POST");
        if (!standby) return forbidden("appointed standby required");
        const req = parseJson(request.body)?.value;
        if (!isHandoffRequest(req)) return invalid("malformed handoff");
        const reply = await log.handoff(peer, req);
        return reply.ok ? okResponse(reply.value) : errorResponse(reply.error);
      }
      if (pathname === SYNC_ROUTES.hello)
        return request.method === "POST" ? hello(peer, request) : invalid("hello is a POST");
      const get = request.method === "GET";
      const wrongMethod = () => invalid("this route is a GET");
      if (pathname === SYNC_ROUTES.log) {
        if (!get) return wrongMethod();
        return replica ? page(peer, request, search) : forbidden("only a replica may read the log");
      }
      const rest = pathname.startsWith(`${SYNC_PREFIX}/`)
        ? pathname.slice(SYNC_PREFIX.length + 1).split("/")
        : [];
      let parts: string[];
      try {
        parts = rest.map((part) => decodeURIComponent(part));
      } catch {
        return invalid("malformed path");
      }
      if (parts.length === 3 && parts[0] === "commits") {
        if (!get) return wrongMethod();
        return replica
          ? commit(parts[1] ?? "", parts[2] ?? "", search)
          : forbidden("only a replica may read commits");
      }
      if (parts.length === 2 && parts[0] === "blobs") {
        if (!get) return wrongMethod();
        return replica
          ? blob(parts[1] ?? "", standby)
          : forbidden("only a replica reads blobs here; a worker reads them under its lease");
      }
      return errorResponse(syncError("not_found", "no such sync route"));
    },
  };
}

/**
 * The handler a `PeerListener` serves: authenticates the caller, then hands the request to the
 * route group with the longest prefix its path is under. An unknown path is 404 only after
 * authentication, so the routes can't be mapped from outside.
 */
type RouterOptions = {
  routes: readonly SyncRoutes[];
  /** Told when authentication or a route throws: a bug, answered 503 without its details. */
  onError?: (error: unknown) => void;
};

function unavailable(options: RouterOptions, error: unknown): PeerResponse {
  options.onError?.(error);
  return errorResponse(
    syncError("unavailable", "this node couldn't answer", { retryAfterMs: 1000 }),
  );
}

/** Routes a request whose identity was already checked before reading the body. */
export function syncPeerHandler(options: RouterOptions) {
  const groups = [...options.routes].sort((a, b) => b.prefix.length - a.prefix.length);
  const under = (prefix: string, pathname: string) =>
    pathname === prefix || pathname.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`);
  return async (peer: PeerIdentity, request: InboundPeerRequest): Promise<PeerResponse> => {
    try {
      if (isReservedWriterId(peer.node)) return forbidden("reserved node id");
      const { pathname } = splitPath(request.path);
      if (pathname.startsWith(SYNC_ROUTES.worker)) {
        const guard = groups.find((g) => g.admitWorker)?.admitWorker;
        const refused = await guard?.();
        if (refused) return errorResponse(refused);
      }
      const group = groups.find((candidate) => under(candidate.prefix, pathname));
      if (!group) return errorResponse(syncError("not_found", "no such sync route"));
      return await group.handle(peer, request);
    } catch (error) {
      return unavailable(options, error);
    }
  };
}

export function syncServer(options: RouterOptions & { authenticator: PeerAuthenticator }) {
  const handle = syncPeerHandler(options);
  return async (caller: TransportCaller, request: InboundPeerRequest): Promise<PeerResponse> => {
    try {
      const who = await options.authenticator.authenticate(caller);
      return who.ok ? await handle(who.value, request) : errorResponse(who.error);
    } catch (error) {
      return unavailable(options, error);
    }
  };
}

export { promotionSourceLog } from "./log.ts";
