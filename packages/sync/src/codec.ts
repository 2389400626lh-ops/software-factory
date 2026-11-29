/**
 * The wire format of the sync routes (ADR-0013, "Wire format"): JSON bodies, `{ ok: true, value }`
 * on success and `{ ok: false, error }` with a 4xx or 5xx status otherwise. Both ends check what
 * they read here, at the edge. A commit's own shape, its chain and its events are core's to check
 * when it is ingested.
 */
import type { NodeId, Sha256 } from "@agentrail/contracts";
import { validAuthority } from "@agentrail/core";
import type { CoordinatorAuthority, Result } from "@agentrail/workflow";
import {
  type CommitRef,
  type CommitStub,
  type LogCommit,
  type LogPage,
  type NodeRole,
  type PeerResponse,
  SYNC_PROTOCOL,
  type SyncError,
  type SyncErrorCode,
  type SyncHello,
  type SyncWelcome,
  type TransportError,
} from "./contract.ts";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

/** The HTTP status each error travels with. */
export const SYNC_STATUS: Record<SyncErrorCode, number> = {
  unauthenticated: 401,
  forbidden: 403,
  not_found: 404,
  not_coordinator: 409,
  fork: 409,
  stale_epoch: 409,
  epoch_conflict: 409,
  orphaned: 409,
  standby_not_ready: 409,
  ahead: 409,
  clock_skew: 409,
  invalid: 400,
  too_large: 413,
  protocol: 400,
  unavailable: 503,
};

const JSON_HEADERS = { "content-type": "application/json; charset=utf-8" };

export const utf8 = (text: string): Uint8Array => encoder.encode(text);

export function okResponse(value: unknown, status = 200): PeerResponse {
  return {
    status,
    headers: { ...JSON_HEADERS },
    body: utf8(JSON.stringify({ ok: true, value })),
  };
}

export function errorResponse(error: SyncError): PeerResponse {
  const retry =
    error.retryAfterMs === undefined
      ? {}
      : { "retry-after": String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))) };
  return {
    status: SYNC_STATUS[error.code],
    headers: { ...JSON_HEADERS, ...retry },
    body: utf8(JSON.stringify({ ok: false, error })),
  };
}

export const syncError = (
  code: SyncErrorCode,
  message: string,
  more: Partial<SyncError> = {},
): SyncError => ({ code, message, ...more });

/** A body as JSON. Undefined when it isn't UTF-8 JSON. */
export function parseJson(body: Uint8Array): { value: unknown } | undefined {
  try {
    return { value: JSON.parse(decoder.decode(body)) };
  } catch {
    return undefined;
  }
}

// ─── Shapes ──────────────────────────────────────────────────────────────────────────────────────

const NODE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;
const HASH = /^sha256:[0-9a-f]{64}$/;
const CODES = new Set<string>(Object.keys(SYNC_STATUS));
const ROLES = new Set<string>(["worker", "replica", "standby", "filtered_replica", "mcp_client"]);

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const count = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 1;
const time = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;

export const isNodeId = (value: unknown): value is NodeId =>
  typeof value === "string" && NODE.test(value);
export const isHash = (value: unknown): value is Sha256 =>
  typeof value === "string" && HASH.test(value);

export function isCommitRef(value: unknown): value is CommitRef {
  return record(value) && isNodeId(value.writer) && count(value.seq) && isHash(value.chain);
}

export function isAuthority(value: unknown): value is CoordinatorAuthority {
  return validAuthority(value);
}

const isRoles = (value: unknown): value is NodeRole[] =>
  Array.isArray(value) && value.every((role) => typeof role === "string" && ROLES.has(role));

export function isSyncError(value: unknown): value is SyncError {
  return (
    record(value) &&
    typeof value.code === "string" &&
    CODES.has(value.code) &&
    typeof value.message === "string" &&
    (value.retryAfterMs === undefined || time(value.retryAfterMs)) &&
    (value.coordinator === undefined || isNodeId(value.coordinator))
  );
}

export function isHello(value: unknown): value is SyncHello {
  return (
    record(value) &&
    value.protocol === SYNC_PROTOCOL &&
    typeof value.version === "string" &&
    isRoles(value.roles) &&
    (value.epochSeen === undefined || count(value.epochSeen)) &&
    (value.coordinatorKeySeen === undefined || typeof value.coordinatorKeySeen === "string") &&
    (value.promotionVersion === undefined || value.promotionVersion === 1) &&
    time(value.clock) &&
    (value.last === undefined || isCommitRef(value.last))
  );
}

export function isWelcome(value: unknown): value is SyncWelcome {
  return (
    record(value) &&
    value.protocol === SYNC_PROTOCOL &&
    isNodeId(value.node) &&
    ["coordinator", "replica", "handing_off", "retired", "recovering"].includes(
      String(value.state),
    ) &&
    (value.authority === undefined || isAuthority(value.authority)) &&
    (value.head === undefined || isCommitRef(value.head)) &&
    (value.successor === undefined ||
      (record(value.successor) &&
        isNodeId(value.successor.node) &&
        typeof value.successor.key === "string" &&
        value.successor.key.length > 0)) &&
    (value.promotionVersion === undefined || value.promotionVersion === 1) &&
    isRoles(value.granted) &&
    time(value.serverTime) &&
    time(value.maxSkewMs)
  );
}

export const isStub = (entry: LogCommit | CommitStub): entry is CommitStub =>
  "stub" in entry && entry.stub === true;

function isStubShape(value: Record<string, unknown>): boolean {
  return value.stub === true && isCommitRef(value.ref) && time(value.sizeBytes);
}

/**
 * A page's own fields. Each commit is only required to be an object that names its place
 * (`writer`, `seq`, `chain`); core validates the rest when it ingests it.
 */
export function isLogPage(value: unknown): value is LogPage {
  return (
    record(value) &&
    Array.isArray(value.commits) &&
    value.commits.every(
      (entry) => record(entry) && ("stub" in entry ? isStubShape(entry) : isCommitRef(entry)),
    ) &&
    isCommitRef(value.head) &&
    typeof value.more === "boolean" &&
    isAuthority(value.authority)
  );
}

export const refOf = (entry: LogCommit | CommitStub): CommitRef =>
  isStub(entry) ? entry.ref : { writer: entry.writer, seq: entry.seq, chain: entry.chain };

export const sameRef = (a: CommitRef | undefined, b: CommitRef | undefined): boolean =>
  a !== undefined &&
  b !== undefined &&
  a.writer === b.writer &&
  a.seq === b.seq &&
  a.chain === b.chain;

export const showRef = (ref: CommitRef | undefined): string =>
  ref ? `${ref.writer}:${ref.seq} (${ref.chain.slice(0, 19)}…)` : "the start";

// ─── Query strings and paths ─────────────────────────────────────────────────────────────────────

/** `after=<writer>:<seq>&chain=<sha256>`, as `SYNC_ROUTES.log` takes a commit reference. */
export function refQuery(ref: CommitRef | undefined): string {
  return ref
    ? `after=${encodeURIComponent(`${ref.writer}:${ref.seq}`)}&chain=${encodeURIComponent(ref.chain)}`
    : "";
}

/** A positive decimal with no sign, space or exponent. */
function decimal(text: string | null): number | undefined {
  if (text === null || !/^(0|[1-9][0-9]{0,15})$/.test(text)) return undefined;
  const n = Number(text);
  return Number.isSafeInteger(n) ? n : undefined;
}

export type LogQuery = { after?: CommitRef; limit?: number; waitMs?: number };

/** The log route's query. Absent `after`: from the start. `chain` without `after`, or the reverse, is malformed. */
export function parseLogQuery(search: URLSearchParams): Result<LogQuery, SyncError> {
  const bad = (what: string) =>
    ({ ok: false, error: syncError("invalid", `malformed log query: ${what}`) }) as const;
  const query: LogQuery = {};
  const after = search.get("after");
  const chain = search.get("chain");
  if ((after === null) !== (chain === null)) return bad("after and chain go together");
  if (after !== null && chain !== null) {
    const at = after.lastIndexOf(":");
    const writer = after.slice(0, Math.max(at, 0));
    const seq = decimal(after.slice(at + 1));
    if (at < 1 || !isNodeId(writer) || seq === undefined || seq < 1 || !isHash(chain))
      return bad("after is <writer>:<seq>, with its chain");
    query.after = { writer, seq, chain };
  }
  for (const name of ["limit", "waitMs"] as const) {
    const raw = search.get(name);
    if (raw === null) continue;
    const n = decimal(raw);
    if (n === undefined) return bad(`${name} is a whole number`);
    query[name] = n;
  }
  return { ok: true, value: query };
}

/** `/sync/v1/commits/<writer>/<seq>`: the commit route's path for a reference. */
export const commitPath = (prefix: string, ref: Pick<CommitRef, "writer" | "seq">) =>
  `${prefix}/commits/${encodeURIComponent(ref.writer)}/${ref.seq}`;

export function splitPath(path: string): { pathname: string; search: URLSearchParams } {
  const at = path.indexOf("?");
  return at < 0
    ? { pathname: path, search: new URLSearchParams() }
    : { pathname: path.slice(0, at), search: new URLSearchParams(path.slice(at + 1)) };
}

// ─── The client's reading of an answer ───────────────────────────────────────────────────────────

/** What a call to a peer can fail with: the transport's trouble, or the peer's refusal. */
export type CallError = { transport: TransportError } | { sync: SyncError };

const protocolError = (message: string): CallError => ({
  transport: { code: "protocol", message },
});

/** A refusal as the peer sent it, or a protocol error when its body isn't one. */
export function readError(response: PeerResponse): CallError {
  const parsed = parseJson(response.body);
  if (parsed && record(parsed.value) && parsed.value.ok === false) {
    const { error } = parsed.value;
    if (isSyncError(error)) return { sync: error };
  }
  return protocolError(`HTTP ${response.status} without a sync error body`);
}

/** A JSON answer: its `value` when the status is 2xx and `check` accepts it. */
export function readValue<T>(
  response: PeerResponse,
  check: (value: unknown) => value is T,
  what: string,
): Result<T, CallError> {
  if (response.status < 200 || response.status >= 300)
    return { ok: false, error: readError(response) };
  const parsed = parseJson(response.body);
  if (!parsed || !record(parsed.value) || parsed.value.ok !== true || !check(parsed.value.value))
    return { ok: false, error: protocolError(`the peer's ${what} is malformed`) };
  return { ok: true, value: parsed.value.value };
}

export function isHandoffRequest(v: unknown): v is import("./contract.ts").HandoffRequest {
  return (
    record(v) &&
    typeof v.operation === "string" &&
    v.operation.length > 0 &&
    v.operation.length <= 256 &&
    count(v.epoch) &&
    record(v.successor) &&
    isNodeId(v.successor.node) &&
    typeof v.successor.key === "string" &&
    v.successor.key.length > 0 &&
    isCommitRef(v.checkpoint)
  );
}
