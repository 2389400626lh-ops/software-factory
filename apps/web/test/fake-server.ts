/**
 * A tiny API v0 server, shaped by packages/contracts/src/api.ts and nothing else: an injected
 * fetch for the JSON routes and a fake EventSource for the two SSE routes. It doesn't depend on
 * packages/server (P1-05 and P1-26 build that in parallel). Not a test file.
 *
 * Without `agent` it is a verify-only server (Milestone 1a): the Milestone 1b routes answer 404
 * and every action but `rerun_gate` answers 501. With `agent` (the demo backend, which holds agent
 * runs in the API's shapes) it serves work items, the estimate, workflows, blobs and every action
 * kind, with 409 refusals and `Idempotency-Key`.
 *
 * With `team` it is a Phase 2 coordinator or replica in team mode: `TEAM_API_ROUTES.users` and
 * `nodes`, and `refuse` answers any route (but health) with an `AccessError`, as a server does to
 * a browser without a session, a viewer's action, or a replica still copying history.
 */
import type {
  AccessError,
  DirectoryResponse,
  FactoryEvent,
  HealthResponse,
  InboxResponse,
  LedgerResponse,
  MeResponse,
  NodeSummary,
  RunActionRequest,
  RunDetailResponse,
  RunsResponse,
} from "@agentrail/contracts";
import { API_ROUTES, TEAM_API_ROUTES } from "@agentrail/contracts";
import type { DemoBackend } from "../src/data/demo/backend.ts";
import type { EventSourceLike } from "../src/data/sse.ts";
import { CLOSED, CONNECTING, OPEN, type Timers } from "../src/data/sse.ts";

export type FakeState = {
  health: HealthResponse;
  me: MeResponse;
  runs: RunsResponse;
  details: Map<string, RunDetailResponse>;
  inbox: InboxResponse;
  ledger: LedgerResponse;
  /** The log, in order; the SSE routes replay from it */
  events: FactoryEvent[];
  /** Agent runs and the Milestone 1b routes. Absent: a verify-only server */
  agent?: DemoBackend;
  /** Phase 2, team mode: the directory and the node list. Absent: solo (both answer 404) */
  team?: { directory: DirectoryResponse; nodes: NodeSummary[] };
  /** Phase 2: routes (by name) that answer this refusal, with its status */
  refuse?: { routes: string[]; status: 401 | 403 | 503; error: AccessError };
};

export type Hit = {
  method: string;
  path: string;
  route: keyof typeof API_ROUTES | keyof typeof TEAM_API_ROUTES | "unknown";
  body?: unknown;
  /** Request headers, lower-cased */
  headers: Record<string, string>;
};

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const routeOf = (path: string): Hit["route"] => {
  for (const [name, template] of Object.entries(API_ROUTES)) {
    const re = new RegExp(`^${template.replace(":id", "[^/]+").replace(":hash", "[^/]+")}$`);
    if (re.test(path)) return name as keyof typeof API_ROUTES;
  }
  for (const [name, template] of Object.entries(TEAM_API_ROUTES))
    if (path === template) return name as keyof typeof TEAM_API_ROUTES;
  return "unknown";
};

/** fetch for the JSON routes. `fail` makes every request answer that status. */
export function fakeFetch(
  state: FakeState,
  opts: {
    fail?: number;
    hang?: boolean;
    /** The first N action requests reach the server, then the connection drops before the answer */
    dropActions?: number;
  } = {},
) {
  const hits: Hit[] = [];
  const actions: { runId: string; body: RunActionRequest }[] = [];
  let drops = opts.dropActions ?? 0;
  const agent = state.agent;
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input, "http://127.0.0.1:7400");
    const method = init?.method ?? "GET";
    const route = routeOf(url.pathname);
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init?.headers ?? {}) as Record<string, string>))
      headers[k.toLowerCase()] = v;
    hits.push({
      method,
      path: url.pathname,
      route,
      ...(body !== undefined ? { body } : {}),
      headers,
    });
    if (opts.hang)
      return new Promise((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    if (opts.fail) return json(opts.fail, { ok: false, error: "server unavailable" });
    if (state.refuse?.routes.includes(route)) return json(state.refuse.status, state.refuse.error);
    const id = decodeURIComponent(url.pathname.split("/")[4] ?? "");
    switch (route) {
      case "health":
        return json(200, state.health);
      case "me":
        return json(200, state.me);
      case "runs":
        return json(200, [...(agent?.runs() ?? []), ...state.runs]);
      case "run": {
        const d = agent?.detail(id, state.me) ?? state.details.get(id);
        return d ? json(200, d) : json(404, { ok: false, error: `no run ${id}` });
      }
      case "inbox":
        return json(200, [...(agent?.inbox(state.me) ?? []), ...state.inbox]);
      case "workItems": {
        if (!agent) return json(404, { ok: false, error: "no such route" });
        if (method === "GET") return json(200, agent.workItems());
        const req = body as { title?: unknown };
        if (typeof req?.title !== "string" || req.title.trim() === "")
          return json(400, { ok: false, error: "a work item needs a title" });
        return json(202, agent.createWorkItem(body as never, state.me));
      }
      case "estimate":
        if (!agent || method !== "POST") return json(404, { ok: false, error: "no such route" });
        return json(200, agent.estimate(body as never));
      case "workflows":
        return agent
          ? json(200, agent.workflows())
          : json(404, { ok: false, error: "no such route" });
      case "blob": {
        const blob = agent?.blob(id);
        if (!blob) return json(404, { ok: false, error: `no blob ${id}` });
        return new Response(blob.text, {
          status: 200,
          headers: { "content-type": `${blob.mediaType}; charset=utf-8` },
        });
      }
      case "ledger":
        return json(200, state.ledger);
      case "users":
        return state.team
          ? json(200, state.team.directory)
          : json(404, { ok: false, error: "no directory: solo mode" });
      case "nodes":
        return state.team
          ? json(200, { nodes: state.team.nodes })
          : json(404, { ok: false, error: "no nodes: solo mode" });
      case "runActions": {
        if (method !== "POST") return json(405, { ok: false, error: "POST only" });
        const req = body as RunActionRequest;
        if (typeof req?.kind !== "string") return json(400, { ok: false, error: "unknown action" });
        if (agent?.has(id)) {
          actions.push({ runId: id, body: req });
          const r = agent.act(id, req, state.me, headers["idempotency-key"]);
          if (drops > 0) {
            drops--;
            throw new TypeError("Failed to fetch");
          }
          return r.ok
            ? json(202, { ok: true })
            : json(r.status, { ok: false, error: r.error, ...(r.code ? { code: r.code } : {}) });
        }
        if (!state.details.has(id)) return json(404, { ok: false, error: `no run ${id}` });
        // A verify-only server handles `rerun_gate` and nothing else
        if (req.kind !== "rerun_gate")
          return json(501, { ok: false, error: `no handler for ${req.kind}` });
        actions.push({ runId: id, body: req });
        return json(200, { ok: true });
      }
      default:
        return json(404, { ok: false, error: "no such route" });
    }
  };
  return { fetch, hits, actions };
}

/** An EventSource the test drives: open it, push events, drop it the two ways a browser does. */
export class FakeEventSource implements EventSourceLike {
  static instances: FakeEventSource[] = [];
  static reset() {
    FakeEventSource.instances = [];
  }
  readonly url: string;
  readyState = CONNECTING;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: string; lastEventId: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  closed = false;

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }
  static latest(): FakeEventSource {
    const es = FakeEventSource.instances.at(-1);
    if (!es) throw new Error("no EventSource yet");
    return es;
  }
  open() {
    this.readyState = OPEN;
    this.onopen?.({});
  }
  send(event: FactoryEvent) {
    this.onmessage?.({ data: JSON.stringify(event), lastEventId: event.id });
  }
  /** The browser lost the connection and will retry by itself (it keeps Last-Event-ID) */
  dropAndRetry() {
    this.readyState = CONNECTING;
    this.onerror?.({});
  }
  /** The browser gave up (e.g. the server answered 502): a new EventSource is needed */
  dropForGood() {
    this.readyState = CLOSED;
    this.onerror?.({});
  }
  close() {
    this.closed = true;
    this.readyState = CLOSED;
  }
  /** The resume position in the URL, if any */
  get lastEventIdParam(): string | null {
    return new URL(this.url, "http://127.0.0.1:7400").searchParams.get("lastEventId");
  }
}

/** Timers the test advances by hand. */
export function manualTimers() {
  let now = 0;
  let next = 1;
  const pending = new Map<number, { at: number; fn: () => void }>();
  const timers: Timers = {
    setTimeout(fn, ms) {
      const id = next++;
      pending.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout(h) {
      pending.delete(h as number);
    },
  };
  return {
    timers,
    /** Moves time forward, running every timer that comes due, in order */
    advance(ms: number) {
      const until = now + ms;
      for (;;) {
        const due = [...pending.entries()]
          .filter(([, t]) => t.at <= until)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        pending.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = until;
    },
    pendingDelays: () => [...pending.values()].map((t) => t.at - now),
  };
}
