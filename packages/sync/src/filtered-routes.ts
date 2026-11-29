import type { Sha256 } from "@agentrail/contracts";
import { canonical, type DirectoryView, hashBytes } from "@agentrail/workflow";
import {
  errorResponse,
  isHash,
  isNodeId,
  okResponse,
  parseJson,
  splitPath,
  syncError,
  utf8,
} from "./codec.ts";
import {
  type InboundPeerRequest,
  type PeerIdentity,
  type PeerResponse,
  SYNC_LIMITS,
  SYNC_PREFIX,
  SYNC_PROTOCOL,
} from "./contract.ts";
import {
  cursorOf,
  type FCommit,
  type FCursor,
  type FPage,
  fields,
  filteredCursor,
  genesis,
  VIEW,
} from "./filtered-contract.ts";

export interface FilteredSnapshot {
  head: FCursor;
  commit(seq: number): FCommit | undefined | Promise<FCommit | undefined>;
  blob(hash: Sha256): { status: 200 } | { status: 404 } | { status: 410; tombstonedAt: string };
}
export interface FilteredServer {
  node: string;
  /** Re-resolve the fixed-view credential, bound node, device and active directory user. */
  authorized(): Promise<boolean>;
  snapshot(): Promise<FilteredSnapshot>;
  changed?(after: FCursor, ms: number, signal: AbortSignal): Promise<void>;
  /** The authoritative ledger refuses lapsed references before sweep. */
  livePublic(hash: Sha256): Promise<boolean>;
  bytes(hash: Sha256): Promise<Uint8Array | null>;
  state: () => "coordinator" | "handing_off" | "retired" | "recovering";
  successor?: () => string | undefined;
  clock?: () => number;
}
const fail = (
  code: "invalid" | "ahead" | "fork" | "not_found" | "forbidden" | "unavailable" | "clock_skew",
  message: string,
) => errorResponse(syncError(code, message));
const decimal = (s: string | null) =>
  s !== null && /^(0|[1-9][0-9]{0,15})$/.test(s) && Number.isSafeInteger(Number(s))
    ? Number(s)
    : NaN;
const denied = () => fail("forbidden", "filtered grant required");
const unavailable = () => fail("unavailable", "filtered resource unavailable");

async function page(snap: FilteredSnapshot, start: number, limit: number) {
  const page: FPage = { head: snap.head, commits: [], more: false };
  let size = okResponse(page).body.length;
  for (let seq = start + 1; seq <= snap.head.seq && page.commits.length < limit; seq++) {
    const c = await snap.commit(seq);
    if (!c) return unavailable();
    size += utf8(JSON.stringify(c)).byteLength + (page.commits.length ? 1 : 0);
    if (size > SYNC_LIMITS.pageBytes) {
      if (!page.commits.length)
        page.commits.push({ stub: true, ref: cursorOf(c), sizeBytes: utf8(canonical(c)).length });
      break;
    }
    page.commits.push(c);
  }
  page.more = start + page.commits.length < snap.head.seq;
  return okResponse(page);
}

export function filteredRoutes(api: FilteredServer) {
  async function dispatch(request: InboundPeerRequest): Promise<PeerResponse> {
    const { pathname, search } = splitPath(request.path);
    let snap = await api.snapshot();
    const first = genesis(snap.head.stream);
    if (pathname === SYNC_PREFIX + "/hello" && request.method === "POST") {
      const h = parseJson(request.body)?.value;
      if (
        !fields(h, "protocol version roles clock", "lastFiltered") ||
        h.protocol !== SYNC_PROTOCOL ||
        typeof h.version !== "string" ||
        !Array.isArray(h.roles) ||
        h.roles.length !== 1 ||
        h.roles[0] !== "filtered_replica" ||
        !Number.isSafeInteger(h.clock) ||
        (h.lastFiltered !== undefined && !filteredCursor(h.lastFiltered))
      )
        return fail("invalid", "invalid filtered hello");
      const serverTime = (api.clock ?? Date.now)();
      if (Math.abs(serverTime - Number(h.clock)) > SYNC_LIMITS.skewMs)
        return fail("clock_skew", "peer clock differs");
      if (
        h.lastFiltered &&
        (h.lastFiltered.stream !== first.stream ||
          (h.lastFiltered.seq === 0 ? first : await snap.commit(h.lastFiltered.seq))?.chain !==
            h.lastFiltered.chain)
      )
        return fail("fork", "filtered cursor mismatch");
      const successor = api.successor?.();
      if (successor && !isNodeId(successor)) return unavailable();
      return okResponse({
        protocol: SYNC_PROTOCOL,
        node: api.node,
        state: api.state(),
        granted: ["filtered_replica"],
        serverTime,
        maxSkewMs: SYNC_LIMITS.skewMs,
        filteredHead: snap.head,
        ...(successor && { successor: { node: successor } }),
      });
    }
    if (api.state() === "retired" || api.state() === "recovering") return unavailable();
    if (request.method !== "GET" && request.method !== "HEAD")
      return fail("not_found", "no such resource");
    if (pathname === SYNC_PREFIX + "/filtered-log") {
      const stream = search.get("stream"),
        after = search.get("after"),
        chain = search.get("chain");
      if (
        [...search.keys()].some(
          (k) =>
            !["stream", "after", "chain", "limit", "waitMs"].includes(k) ||
            search.getAll(k).length !== 1,
        )
      )
        return fail("invalid", "invalid filtered query");
      const seq = after === null ? 0 : decimal(after),
        limit = decimal(search.get("limit") ?? String(SYNC_LIMITS.pageCommits)),
        wait = decimal(search.get("waitMs") ?? "0");
      if (
        !Number.isFinite(seq) ||
        !(limit >= 1) ||
        !Number.isFinite(wait) ||
        (stream === null) !== (after === null) ||
        (after === null) !== (chain === null)
      )
        return fail("invalid", "invalid filtered query");
      const from = seq === 0 ? first : await snap.commit(seq);
      if (seq > snap.head.seq) return fail("ahead", "cursor is ahead");
      if (stream !== null && (stream !== first.stream || chain !== from?.chain))
        return fail("fork", "filtered cursor mismatch");
      if (seq === snap.head.seq && wait && api.changed) {
        await api.changed(snap.head, Math.min(wait, SYNC_LIMITS.waitMs), request.signal);
        snap = await api.snapshot();
        if (
          snap.head.stream !== first.stream ||
          snap.head.seq < seq ||
          (seq > 0 && (await snap.commit(seq))?.chain !== from?.chain)
        )
          return fail("fork", "filtered stream replaced");
      }
      return page(snap, seq, Math.min(limit, SYNC_LIMITS.pageCommits));
    }
    const parts = pathname.slice(SYNC_PREFIX.length + 1).split("/");
    if (!pathname.startsWith(SYNC_PREFIX + "/")) return fail("not_found", "no such resource");
    if (parts[0] === "filtered-commits" && parts.length === 3 && parts[1] === first.stream) {
      const c = await snap.commit(decimal(parts[2] ?? null));
      if (!c) return fail("not_found", "no such resource");
      const bytes = utf8(canonical(c));
      const range = request.headers.range;
      const m = range && /^bytes=(\d+)-(\d+)$/.exec(range);
      if (range && !m) return { status: 416, headers: {}, body: new Uint8Array() };
      const start = m ? Number(m[1]) : 0,
        end = m ? Math.min(Number(m[2]), bytes.length - 1) : bytes.length - 1;
      if (
        !Number.isSafeInteger(start) ||
        start > end ||
        (end - start + 1 > SYNC_LIMITS.pageBytes && request.method !== "HEAD")
      )
        return { status: 416, headers: {}, body: new Uint8Array() };
      return {
        status: m ? 206 : 200,
        headers: {
          "content-type": "application/json",
          "accept-ranges": "bytes",
          "content-length": String(end - start + 1),
          ...(m && { "content-range": `bytes ${start}-${end}/${bytes.length}` }),
        },
        body: request.method === "HEAD" ? new Uint8Array() : bytes.slice(start, end + 1),
      };
    }
    if (parts[0] === "blobs" && parts.length === 2 && isHash(parts[1])) {
      const hash = parts[1];
      const response = (state: ReturnType<FilteredSnapshot["blob"]>) =>
        state.status === 404
          ? fail("not_found", "no such blob")
          : state.status === 410
            ? {
                status: 410,
                headers: { "content-type": "application/json" },
                body: utf8(
                  JSON.stringify({
                    ok: false,
                    error: {
                      code: "artifact_tombstoned",
                      tombstone: {
                        sha256: hash,
                        reason: "retention",
                        tombstonedAt: state.tombstonedAt,
                      },
                    },
                  }),
                ),
              }
            : undefined;
      const before = response(snap.blob(hash));
      if (before) return before;
      if (!(await api.livePublic(hash))) return fail("not_found", "no such blob");
      const bytes = await api.bytes(hash);
      const after = response((await api.snapshot()).blob(hash));
      return (
        after ??
        (!(await api.livePublic(hash)) ? fail("not_found", "no such blob") : undefined) ??
        (!bytes || bytes.length > SYNC_LIMITS.blobBytes || hashBytes(bytes) !== hash
          ? unavailable()
          : {
              status: 200,
              headers: {
                "content-type": "application/octet-stream",
                "content-length": String(bytes.length),
              },
              body: request.method === "HEAD" ? new Uint8Array() : bytes,
            })
      );
    }
    return fail("not_found", "no such resource");
  }
  return async (request: InboundPeerRequest) => {
    if (!(await api.authorized())) return denied();
    let response: PeerResponse;
    try {
      response = await dispatch(request);
    } catch {
      return unavailable();
    }
    if (request.method !== "POST" && (api.state() === "retired" || api.state() === "recovering"))
      return unavailable();
    if (!(await api.authorized())) return denied();
    return request.method === "HEAD" ? { ...response, body: new Uint8Array() } : response;
  };
}

/** Persist the returned id in the authoritative journal before serving it. */
export const filteredStreamId = (persisted: string | undefined, lossy: boolean) =>
  !lossy && persisted ? persisted : crypto.randomUUID();

/** The binding is the live enrollment row read after transport authentication.
 * Its fixed view does not expand when a member gains a directory role. */
export function filteredGrant(
  peer: Pick<PeerIdentity, "transport" | "key" | "node" | "owner">,
  binding: { view: string; active: boolean; node: string; key: string; userId: string } | undefined,
  directory: Pick<DirectoryView, "user" | "can">,
) {
  if (
    !binding?.active ||
    binding.view !== VIEW ||
    binding.node !== peer.node ||
    binding.key !== peer.key
  )
    return false;
  if (
    peer.transport === "tailnet" &&
    (peer.owner?.kind !== "user" || peer.owner.id !== binding.userId)
  )
    return false;
  if (peer.transport !== "https" && peer.transport !== "tailnet") return false;
  return (
    directory.user(binding.userId)?.status === "active" &&
    directory.can({ kind: "user", id: binding.userId }, "read")
  );
}
