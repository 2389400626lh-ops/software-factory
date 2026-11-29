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
 *
 * Wave 3 (P2-38's routes, built in parallel): with `team.connections` it serves `connections` and
 * `connect` (an NDJSON stream; refusals as P2-38 sends them), with `team.pushKey` the
 * push routes, and with `team.context` the context routes (`stale_revision` with the current
 * digest). Writes are checked against `me.can` as the coordinator would.
 *
 * Solo mode with `soloConnections` (Wave 3b, P2-F47's routes): the owner on loopback, whose
 * `connections` lists the one grant (the team bot's) as both `own` and `team`, and whose `connect`
 * stores it whichever scope it names. Without it, solo answers both routes 404 (no MCP configured).
 *
 * Wave 4 (P2-47's routes, built in parallel): with `team.policy` it serves `teamPolicy` (GET, and
 * PUT by admins with `stale_policy` and `invalid_policy` as P2-47 answers); `team.budgets` serves
 * `budgets`; `team.findings` serves `findingsReports` and the report's blobs; `runPreviews` reads the
 * demo run's `previews`; `ledger` keeps the entries of its `group` parameters. `runSession` is SSE,
 * through `FakeEventSource` like the other streams. Live guidance (`guide` with `live`) and an
 * over-budget retry are checked against `me.can` as the coordinator would (ADR-0020 §5, ADR-0019 §6).
 */
import type {
  AccessError,
  BudgetsResponse,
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
import type { DemoConnections } from "../src/data/demo/connections.ts";
import type { DemoContext } from "../src/data/demo/context.ts";
import type { DemoFindings, DemoPolicy } from "../src/data/demo/wave4-team.ts";
import type { EventSourceLike } from "../src/data/sse.ts";
import { CLOSED, CONNECTING, OPEN, type Timers } from "../src/data/sse.ts";
import { scopeOwner } from "../src/model/budgets.ts";
import { kindAccess, parseContextQuery } from "../src/model/context.ts";
import { entriesInGroups } from "../src/model/insights.ts";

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
  team?: {
    directory: DirectoryResponse;
    nodes: NodeSummary[];
    /** Wave 3: the connections routes */
    connections?: DemoConnections;
    /** Raw lines `connect` streams instead of the demo's script */
    connectLines?: string[];
    /** `connect` sends its first line, then holds the stream open until the request aborts */
    connectHang?: boolean;
    /** Wave 3: the VAPID key; absent, web push is off (404) */
    pushKey?: string;
    /** Wave 3: the context routes */
    context?: DemoContext;
    /** Wave 4: the team policy */
    policy?: DemoPolicy;
    /** Wave 4: the spend windows */
    budgets?: BudgetsResponse;
    /** Wave 4: the findings reports and their blobs */
    findings?: DemoFindings;
  };
  /** Solo mode with MCP configured: the connections routes, one grant for both scopes */
  soloConnections?: DemoConnections;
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
  for (const [name, template] of Object.entries(TEAM_API_ROUTES)) {
    const re = new RegExp(`^${template.replace(/:[a-z]+/g, "[^/]+")}$`);
    if (re.test(path)) return name as keyof typeof TEAM_API_ROUTES;
  }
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
  /** Push registrations by id: who registered which endpoint */
  const pushes = new Map<string, { user: string; endpoint: string }>();
  let nextPush = 1;
  const can = (action: string) =>
    !Array.isArray(state.me.can) || (state.me.can as string[]).includes(action);
  const roleRequired = (needs: string[]) =>
    json(403, { ok: false, error: "role required", code: "role_required", needs });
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
        const blob = agent?.blob(id) ?? state.team?.findings?.blob(id);
        if (!blob) return json(404, { ok: false, error: `no blob ${id}` });
        return new Response(blob.text, {
          status: 200,
          headers: { "content-type": `${blob.mediaType}; charset=utf-8` },
        });
      }
      case "ledger":
        return json(200, entriesInGroups(state.ledger, url.searchParams.getAll("group")));
      case "teamPolicy": {
        const policy = state.team?.policy;
        if (!policy) return json(404, { ok: false, error: "no team policy: solo mode" });
        if (method === "GET") return json(200, policy.get());
        if (method !== "PUT") return json(405, { ok: false, error: "GET or PUT" });
        if (!can("team_policy.manage")) return roleRequired(["admin"]);
        const req = body as { policy?: unknown; expect?: unknown };
        if (typeof req?.expect !== "number" || typeof req.policy !== "object")
          return json(400, { ok: false, error: "a TeamPolicyPut needs policy and expect" });
        const r = policy.put(body as never, {
          kind: "user",
          id: state.me.id,
          ...(state.me.displayName ? { displayName: state.me.displayName } : {}),
        });
        return r.ok
          ? json(200, r.value)
          : json(r.status, {
              ok: false,
              error: r.error,
              code: r.code,
              ...(r.current ? { current: r.current } : {}),
              ...(r.problems ? { problems: r.problems } : {}),
            });
      }
      case "budgets":
        return state.team?.budgets
          ? json(200, state.team.budgets)
          : json(404, { ok: false, error: "no such route" });
      case "runPreviews": {
        const d = agent?.detail(id, state.me);
        if (!d) return json(404, { ok: false, error: `no run ${id}` });
        return json(200, { previews: d.run.previews ?? [] });
      }
      case "findingsReports":
        return state.team?.findings
          ? json(200, state.team.findings.reports)
          : json(404, { ok: false, error: "no such route" });
      case "users":
        return state.team
          ? json(200, state.team.directory)
          : json(404, { ok: false, error: "no directory: solo mode" });
      case "nodes":
        return state.team
          ? json(200, { nodes: state.team.nodes })
          : json(404, { ok: false, error: "no nodes: solo mode" });
      case "connections": {
        if (state.team?.connections) return json(200, state.team.connections.list(state.me.id));
        if (!state.soloConnections)
          return json(404, { ok: false, error: "no connections in this mode" });
        // As P2-F47's solo route: the bot's grant, reported as both scopes
        const list = state.soloConnections.list("solo");
        const bot = list.connections.filter((c) => c.scope === "team");
        return json(200, {
          ...list,
          connections: [...bot.map((c) => ({ ...c, scope: "own" })), ...bot],
        });
      }
      case "connect": {
        const solo = !state.team && state.soloConnections !== undefined;
        const connections = state.team?.connections ?? (solo ? state.soloConnections : undefined);
        if (!connections || method !== "POST")
          return json(404, { ok: false, error: "no connections in this mode" });
        const [, , , , server = "", scope = "", flow = ""] = url.pathname.split("/");
        // As P2-38 answers: the role as an AccessError, an unknown server as an ApiError
        if (!can(scope === "team" ? "connections.manage" : "work_items.create"))
          return roleRequired([scope === "team" ? "admin" : "requester"]);
        if (!connections.has(server)) return json(404, { ok: false, error: "unknown MCP server" });
        const request = {
          server,
          scope: scope as "own" | "team",
          flow: flow as "browser" | "device",
        };
        // Wave 3b: the browser flow only on the coordinator host (P2-F47's refusal)
        if (!connections.allows(request.flow))
          return json(403, {
            ok: false,
            error: "the browser sign-in works only on the factory's own machine; use device",
          });
        const lines =
          state.team?.connectLines ?? connections.script(request).map((e) => JSON.stringify(e));
        const encoder = new TextEncoder();
        const hang = state.team?.connectHang === true;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            if (hang) {
              controller.enqueue(encoder.encode(`${lines[0]}\n`));
              init?.signal?.addEventListener("abort", () =>
                controller.error(new DOMException("aborted", "AbortError")),
              );
              return;
            }
            for (const line of lines) controller.enqueue(encoder.encode(`${line}\n`));
            // Solo: one grant, the bot's, whichever scope was named
            if (!state.team?.connectLines)
              connections.grant(solo ? { ...request, scope: "team" } : request, state.me.id);
            controller.close();
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "application/x-ndjson" },
        });
      }
      case "pushKey":
        return state.team?.pushKey
          ? json(200, { publicKey: state.team.pushKey })
          : json(404, { ok: false, error: "web push is off" });
      case "pushSubscriptions": {
        if (!state.team?.pushKey || method !== "POST")
          return json(404, { ok: false, error: "no such route" });
        const req = body as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
        if (
          typeof req?.endpoint !== "string" ||
          !req.endpoint.startsWith("https:") ||
          typeof req.keys?.p256dh !== "string" ||
          typeof req.keys?.auth !== "string"
        )
          return json(400, { ok: false, error: "not a push subscription" });
        // As P2-38's store: one registration per endpoint; a new one replaces it
        for (const [id, p] of pushes) if (p.endpoint === req.endpoint) pushes.delete(id);
        const registrationId = `reg_${nextPush++}`;
        pushes.set(registrationId, { user: state.me.id, endpoint: req.endpoint });
        return json(201, { registrationId });
      }
      case "pushSubscription": {
        if (method !== "DELETE") return json(405, { ok: false, error: "DELETE only" });
        const reg = decodeURIComponent(url.pathname.split("/")[5] ?? "");
        const p = pushes.get(reg);
        if (!p || p.user !== state.me.id)
          return json(404, { ok: false, error: "no such registration" });
        pushes.delete(reg);
        return new Response(null, { status: 204 });
      }
      case "context": {
        const context = state.team?.context;
        if (!context) return json(404, { ok: false, error: "no such route" });
        if (method === "GET") return json(200, context.search(parseContextQuery(url.searchParams)));
        const req = body as { kind?: unknown; content?: unknown };
        if (typeof req?.kind !== "string" || typeof req.content !== "object")
          return json(400, { ok: false, error: "not a context record" });
        const need = kindAccess(req.kind as never);
        if (!can(need))
          return roleRequired(need === "work_items.create" ? ["requester"] : ["maintainer"]);
        const w = context.create(body as never, `user:${state.me.id}`);
        return w.ok
          ? json(201, w.value)
          : json(w.status, { ok: false, error: w.error, code: w.code });
      }
      case "contextRecord": {
        const context = state.team?.context;
        if (!context) return json(404, { ok: false, error: "no such route" });
        if (method === "GET") {
          const r = context.record(id);
          return r ? json(200, r) : json(404, { ok: false, error: `no record ${id}` });
        }
        const kind = context.kindOf(id);
        if (!kind) return json(404, { ok: false, error: `no record ${id}` });
        const need = kindAccess(kind);
        if (!can(need))
          return roleRequired(need === "work_items.create" ? ["requester"] : ["maintainer"]);
        const w = context.change(id, body as never, `user:${state.me.id}`);
        return w.ok
          ? json(200, w.value)
          : json(w.status, {
              ok: false,
              error: w.error,
              code: w.code,
              ...(w.current ? { current: w.current } : {}),
            });
      }
      case "runActions": {
        if (method !== "POST") return json(405, { ok: false, error: "POST only" });
        const req = body as RunActionRequest;
        if (typeof req?.kind !== "string") return json(400, { ok: false, error: "unknown action" });
        if (agent?.has(id)) {
          // Wave 4: who may steer a live attempt, and who may admit a run over budget
          const d = agent.detail(id, state.me);
          if (req.kind === "guide" && req.live) {
            const own = d?.run.requester?.id === state.me.id;
            if (!can("runs.act_any") && !(own && can("runs.act_own")))
              return can("runs.act_own")
                ? json(403, { ok: false, error: "not your run", code: "not_own_run" })
                : roleRequired(["requester", "maintainer"]);
          }
          const budget = d?.run.blocked?.budget;
          if (req.kind === "retry" && req.overBudget && budget) {
            const need = scopeOwner(budget.scope);
            if (!can(need))
              return roleRequired([need === "team_policy.manage" ? "admin" : "maintainer"]);
          }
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
  return { fetch, hits, actions, pushes };
}

/** An EventSource the test drives: open it, push events, drop it the two ways a browser does. */
export class FakeEventSource implements EventSourceLike {
  static instances: FakeEventSource[] = [];
  static reset() {
    FakeEventSource.instances = [];
  }
  readonly events = new EventTarget();
  addEventListener = this.events.addEventListener.bind(this.events);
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
