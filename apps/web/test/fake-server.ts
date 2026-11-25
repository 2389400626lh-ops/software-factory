/**
 * A tiny API v0 server, shaped by packages/contracts/src/api.ts and nothing else: an injected
 * fetch for the JSON routes and a fake EventSource for the two SSE routes. It doesn't depend on
 * packages/server (P1-05 builds that in parallel). Not a test file.
 */
import type {
  FactoryEvent,
  HealthResponse,
  InboxResponse,
  LedgerResponse,
  MeResponse,
  RunActionRequest,
  RunDetailResponse,
  RunsResponse,
} from "@agentrail/contracts";
import { API_ROUTES } from "@agentrail/contracts";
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
};

export type Hit = {
  method: string;
  path: string;
  route: keyof typeof API_ROUTES | "unknown";
  body?: unknown;
};

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const routeOf = (path: string): keyof typeof API_ROUTES | "unknown" => {
  for (const [name, template] of Object.entries(API_ROUTES)) {
    const re = new RegExp(`^${template.replace(":id", "[^/]+")}$`);
    if (re.test(path)) return name as keyof typeof API_ROUTES;
  }
  return "unknown";
};

/** fetch for the JSON routes. `fail` makes every request answer that status. */
export function fakeFetch(state: FakeState, opts: { fail?: number; hang?: boolean } = {}) {
  const hits: Hit[] = [];
  const actions: { runId: string; body: RunActionRequest }[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input, "http://127.0.0.1:7400");
    const method = init?.method ?? "GET";
    const route = routeOf(url.pathname);
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    hits.push({ method, path: url.pathname, route, ...(body !== undefined ? { body } : {}) });
    if (opts.hang)
      return new Promise((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    if (opts.fail) return json(opts.fail, { ok: false, error: "server unavailable" });
    const id = decodeURIComponent(url.pathname.split("/")[4] ?? "");
    switch (route) {
      case "health":
        return json(200, state.health);
      case "me":
        return json(200, state.me);
      case "runs":
        return json(200, state.runs);
      case "run": {
        const d = state.details.get(id);
        return d ? json(200, d) : json(404, { ok: false, error: `no run ${id}` });
      }
      case "inbox":
        return json(200, state.inbox);
      case "ledger":
        return json(200, state.ledger);
      case "runActions": {
        if (method !== "POST") return json(405, { ok: false, error: "POST only" });
        const req = body as RunActionRequest;
        if (req?.kind !== "rerun_gate") return json(400, { ok: false, error: "unknown action" });
        if (!state.details.has(id)) return json(404, { ok: false, error: `no run ${id}` });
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
