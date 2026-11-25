/**
 * FactoryClient over HTTP API v0 (packages/contracts/src/api.ts), the API `factory up` serves.
 *
 * v0 is verify-only: runs, run detail, the Inbox's gate asks, two event streams and one action
 * (`rerun_gate`). Everything else the interface has answers "not available yet", and
 * `capabilities` says so up front, so screens disable or hide those controls instead of failing.
 *
 * fetch and EventSource are injected; nothing here touches a global except through them.
 */
import type {
  ApiError,
  FactoryEvent,
  HealthResponse,
  InboxResponse,
  LedgerResponse,
  MeResponse,
  RunActionRequest,
  RunActionResponse,
  RunDetailResponse,
  RunsResponse,
} from "@agentrail/contracts";
import type { RunEvent } from "../model/events.ts";
import type { Principal, RunDetail } from "../model/types.ts";
import type {
  Capabilities,
  ConnectionState,
  FactoryClient,
  Result,
  RunAction,
  Unsubscribe,
} from "./client.ts";
import { NOT_AVAILABLE } from "./client.ts";
import {
  principalsOf,
  toInboxItem,
  toPrincipal,
  toRunDetail,
  toRunEvent,
  toRunSummary,
} from "./contract-map.ts";
import {
  type Backoff,
  type EventSourceFactory,
  type EventStream,
  openEventStream,
  type StreamState,
  type Timers,
} from "./sse.ts";

/**
 * The route templates of API v0, as `API_ROUTES` in the contract has them. Restated here because
 * importing the contract's runtime values would bundle its JSON Schemas and Ajv into the app; a
 * test checks the two stay equal.
 */
export const ROUTES = {
  health: "/api/v0/health",
  me: "/api/v0/me",
  runs: "/api/v0/runs",
  run: "/api/v0/runs/:id",
  inbox: "/api/v0/inbox",
  ledger: "/api/v0/ledger",
  events: "/api/v0/events",
  runEvents: "/api/v0/runs/:id/events",
  runActions: "/api/v0/runs/:id/actions",
} as const;

const withId = (route: string, id: string) => route.replace(":id", encodeURIComponent(id));

export const V0_CAPABILITIES: Capabilities = {
  decide: false,
  bulkApprove: false,
  actions: new Set<RunAction["kind"]>(["rerun_gate"]),
  people: false,
  ledger: true,
  catalog: false,
};

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type HttpClientOptions = {
  /** "" (same origin, the default) or an origin such as "http://127.0.0.1:7347" */
  baseUrl?: string;
  fetch: FetchLike;
  EventSource: EventSourceFactory;
  /** The signed-in person, from GET me */
  me: MeResponse;
  timers?: Timers;
  backoff?: Backoff;
};

export type HttpClient = FactoryClient & {
  /** Closes every open stream */
  close(): void;
};

/** A non-2xx answer or a body of the wrong shape. */
export class ApiFailure extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function readJson(res: Response): Promise<unknown> {
  const text = await res.text();
  if (text.length === 0) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ApiFailure(res.status, `Not JSON from the server (HTTP ${res.status})`);
  }
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const errorText = (body: unknown, status: number): string =>
  isObject(body) && body.ok === false && typeof body.error === "string"
    ? (body as ApiError).error
    : `HTTP ${status}`;

/** Shape checks at the edge: enough to fail loudly on a wrong server, not a full schema check. */
const isRunSummaryLike = (v: unknown): boolean =>
  isObject(v) &&
  typeof v.id === "string" &&
  typeof v.status === "string" &&
  isObject(v.workItem) &&
  isObject(v.workflow) &&
  Array.isArray(v.stages);

const isRunsResponse = (v: unknown): v is RunsResponse =>
  Array.isArray(v) && v.every(isRunSummaryLike);
const isRunDetailResponse = (v: unknown): v is RunDetailResponse =>
  isObject(v) && isRunSummaryLike(v.run) && Array.isArray(v.evidence) && Array.isArray(v.events);
const isInboxResponse = (v: unknown): v is InboxResponse =>
  Array.isArray(v) && v.every((i) => isObject(i) && typeof i.id === "string" && isObject(i.run));
const isLedgerResponse = (v: unknown): v is LedgerResponse =>
  Array.isArray(v) &&
  v.every(
    (e) =>
      isObject(e) &&
      typeof e.id === "string" &&
      typeof e.runId === "string" &&
      isObject(e.outcome) &&
      typeof e.outcome.value === "string" &&
      isObject(e.taskKind) &&
      isObject(e.cost) &&
      isObject(e.time) &&
      Array.isArray(e.gates),
  );
const isHealthResponse = (v: unknown): v is HealthResponse =>
  isObject(v) && v.ok === true && typeof v.version === "string" && v.mode === "local";
const isPrincipal = (v: unknown): v is MeResponse =>
  isObject(v) && typeof v.id === "string" && typeof v.kind === "string";
const isFactoryEvent = (v: unknown): v is FactoryEvent =>
  isObject(v) &&
  typeof v.id === "string" &&
  typeof v.type === "string" &&
  typeof v.stream === "string" &&
  isObject(v.payload) &&
  isObject(v.actor);

async function getJson<T>(
  fetchFn: FetchLike,
  url: string,
  guard: (v: unknown) => v is T,
  init?: RequestInit,
): Promise<T> {
  const res = await fetchFn(url, { headers: { accept: "application/json" }, ...init });
  const body = await readJson(res);
  if (!res.ok) throw new ApiFailure(res.status, errorText(body, res.status));
  if (!guard(body)) throw new ApiFailure(res.status, `Unexpected response from ${url}`);
  return body;
}

const RANK: Record<StreamState, number> = { live: 0, connecting: 1, reconnecting: 2, offline: 3 };

export function createHttpClient(opts: HttpClientOptions): HttpClient {
  const base = opts.baseUrl ?? "";
  const url = (path: string) => `${base}${path}`;
  const me = toPrincipal(opts.me);
  const people = new Map<string, Principal>([[me.id, me]]);
  const learn = (list: readonly { id: string; kind: string }[]) => {
    for (const p of list) {
      const principal = toPrincipal(p as MeResponse);
      if (!people.has(principal.id)) people.set(principal.id, principal);
    }
  };
  const diffViews = new Map<string, Set<string>>();

  type Feed = {
    stream: EventStream;
    listeners: Set<(e: RunEvent) => void>;
    runId: string;
  };
  const feeds = new Map<string, Feed>();
  const connectionListeners = new Set<(s: ConnectionState) => void>();
  let lastConnection: ConnectionState = "live";

  const connection = (): ConnectionState => {
    let worst: StreamState = "live";
    for (const f of feeds.values())
      if (RANK[f.stream.state()] > RANK[worst]) worst = f.stream.state();
    return worst;
  };
  const announce = () => {
    const now = connection();
    if (now === lastConnection) return;
    lastConnection = now;
    for (const l of connectionListeners) l(now);
  };

  /** One stream per path, shared by every subscriber, closed when the last one leaves. */
  function follow(path: string, runId: string, listener: (e: RunEvent) => void): Unsubscribe {
    let feed = feeds.get(path);
    if (!feed) {
      const listeners = new Set<(e: RunEvent) => void>();
      const deliver = (e: RunEvent) => {
        for (const l of [...listeners]) l(e);
      };
      const stream = openEventStream({
        url: url(path),
        EventSource: opts.EventSource,
        ...(opts.timers ? { timers: opts.timers } : {}),
        ...(opts.backoff ? { backoff: opts.backoff } : {}),
        onMessage: (m) => {
          let parsed: unknown;
          try {
            parsed = JSON.parse(m.data);
          } catch {
            return;
          }
          if (!isFactoryEvent(parsed)) return;
          deliver(toRunEvent(parsed, people));
        },
        onState: () => announce(),
        onResync: () => deliver({ type: "stream.resynced", runId, at: Date.now() }),
      });
      feed = { stream, listeners, runId };
      feeds.set(path, feed);
      announce();
    }
    const current = feed;
    current.listeners.add(listener);
    return () => {
      current.listeners.delete(listener);
      if (current.listeners.size === 0 && feeds.get(path) === current) {
        current.stream.close();
        feeds.delete(path);
        announce();
      }
    };
  }

  const notAvailable = <T>(): Promise<Result<T>> =>
    Promise.resolve({ ok: false as const, error: NOT_AVAILABLE });

  return {
    source: "api",
    capabilities: V0_CAPABILITIES,
    connection,
    subscribeConnection(listener) {
      connectionListeners.add(listener);
      return () => connectionListeners.delete(listener);
    },
    me: () => me,
    // v0 has no people route: everyone the runs named so far, starting with you
    listPeople: async () => [...people.values()],
    async listInbox() {
      const items = await getJson(opts.fetch, url(ROUTES.inbox), isInboxResponse);
      for (const i of items) learn([i.owner, ...(i.assignees ?? [])]);
      return items.map(toInboxItem);
    },
    async listRuns() {
      const runs = await getJson(opts.fetch, url(ROUTES.runs), isRunsResponse);
      for (const r of runs) learn(principalsOf(r));
      return runs.map(toRunSummary);
    },
    async getRun(id): Promise<RunDetail | null> {
      try {
        const res = await getJson(opts.fetch, url(withId(ROUTES.run, id)), isRunDetailResponse);
        learn(principalsOf(res.run));
        return toRunDetail(res, people);
      } catch (e) {
        if (e instanceof ApiFailure && e.status === 404) return null;
        throw e;
      }
    },
    listLedger: () => getJson(opts.fetch, url(ROUTES.ledger), isLedgerResponse),
    subscribe: (listener) => follow(ROUTES.events, "", listener),
    subscribeRun: (runId, listener) => follow(withId(ROUTES.runEvents, runId), runId, listener),
    async recordDiffViewed(runId, hash) {
      // Kept in this tab only: v0 has no route for it, and nothing in v0 depends on it
      const set = diffViews.get(runId) ?? new Set();
      set.add(hash);
      diffViews.set(runId, set);
    },
    diffViewed: async (runId) => [...(diffViews.get(runId) ?? [])],
    decide: () => notAvailable(),
    bulkApprove: () => notAvailable(),
    async act(runId, action): Promise<Result> {
      if (action.kind !== "rerun_gate") return { ok: false, error: NOT_AVAILABLE };
      const body: RunActionRequest =
        action.gate === undefined
          ? { kind: "rerun_gate" }
          : { kind: "rerun_gate", gate: action.gate };
      try {
        const res = await opts.fetch(url(withId(ROUTES.runActions, runId)), {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify(body),
        });
        const parsed = (await readJson(res)) as RunActionResponse | undefined;
        if (res.ok && isObject(parsed) && parsed.ok === true) return { ok: true, value: undefined };
        return { ok: false, error: errorText(parsed, res.status) };
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    },
    close() {
      for (const f of feeds.values()) f.stream.close();
      feeds.clear();
      announce();
    },
  };
}

export type ConnectOptions = Omit<HttpClientOptions, "me"> & {
  /** How long to wait for /health before deciding nothing is there */
  timeoutMs?: number;
};

export type Connected =
  | { ok: true; client: HttpClient; health: HealthResponse }
  | { ok: false; error: string };

/** Asks /health and /me, then builds the client. Never throws. */
export async function connectHttpClient(opts: ConnectOptions): Promise<Connected> {
  const base = opts.baseUrl ?? "";
  const timers = opts.timers;
  const timeoutMs = opts.timeoutMs ?? 1500;
  const controller = typeof AbortController === "function" ? new AbortController() : undefined;
  const set = timers?.setTimeout ?? ((fn: () => void, ms: number) => globalThis.setTimeout(fn, ms));
  const clear = timers?.clearTimeout ?? ((h: unknown) => globalThis.clearTimeout(h as number));
  let timedOut = false;
  const handle = set(() => {
    timedOut = true;
    controller?.abort();
  }, timeoutMs);
  try {
    const init: RequestInit = controller ? { signal: controller.signal } : {};
    const health = await getJson(opts.fetch, `${base}${ROUTES.health}`, isHealthResponse, init);
    const me = await getJson(opts.fetch, `${base}${ROUTES.me}`, isPrincipal, init);
    return { ok: true, health, client: createHttpClient({ ...opts, me }) };
  } catch (e) {
    if (timedOut) return { ok: false, error: `No answer from ${ROUTES.health} in ${timeoutMs} ms` };
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  } finally {
    clear(handle);
  }
}
