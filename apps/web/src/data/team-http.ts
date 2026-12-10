/**
 * Phase 2 Wave 3 over HTTP: connections and the Connect flow, web push registrations, and context
 * records (`TEAM_API_ROUTES.connect` … `contextRecord`, served by P2-38). Team mode only, but for
 * connections: in solo mode push and context answer `NO_TEAM` without a request, while
 * `connections` and `connect` ask the server, which serves them to the owner on loopback when MCP
 * is configured (P2-F47) and answers 404 (`NO_MCP`) when it isn't.
 *
 * Failures are values with a sentence: an `AccessError` (a role, a replica) as `accessMessage`
 * says it, the API's `{ ok: false, error }`, or the broker's bare `{ error: code }`. A context
 * write refused as `stale_revision` carries the current digest.
 */

import type {
  BudgetsResponse,
  ConnectionsResponse,
  ContextRecordChange,
  ContextRecordCreate,
  ContextRecordResponse,
  ContextSearchResponse,
  ContextStaleRevision,
  ContextWriteResponse,
  DirectoryCommand,
  FindingsReportsResponse,
  NodeTokenRequest,
  NodeTokenResponse,
  PushKeyResponse,
  PushRegistrationResponse,
  PushSubscriptionRequest,
  RunPreviewsResponse,
  TeamPolicyDryRunResponse,
  TeamPolicyPut,
  TeamPolicyResponse,
} from "@agentrail/contracts";
import { TEAM_POLICY_DRY_RUN_HEADER } from "@agentrail/contracts/api";
import { accessMessage, isAccessError, type Viewer } from "../model/access.ts";
import { readConnectStream, SERVER_NAME } from "../model/connections.ts";
import { contextQueryString, staleText } from "../model/context.ts";
import {
  isMcpSaveResult,
  isMcpSetup,
  isMcpTestResult,
  MCP_SERVER_NAME,
  MCP_SETUP_ROUTES,
  type McpServerPut,
  type McpTestRequest,
} from "../model/mcp-setup.ts";
import { safePreviewUrl } from "../model/session.ts";
import type {
  ConnectPrompt,
  ConnectRequest,
  ContextQuery,
  ContextWrite,
  FactoryClient,
  PolicyWrite,
  Result,
} from "./client.ts";
import {
  BROWSER_FLOW_REFUSED,
  NO_MCP,
  NO_TEAM,
  NOT_FOUND,
  NOT_SERVED,
  PUSH_OFF,
} from "./client.ts";

/** The routes, used by the team client. */
type Routes = {
  connect: string;
  connections: string;
  pushKey: string;
  pushSubscriptions: string;
  pushSubscription: string;
  context: string;
  contextRecord: string;
  teamPolicy: string;
  users: string;
  nodeTokens: string;
  nodeForget: string;
  budgets: string;
  runPreviews: string;
  findingsReports: string;
};

export type TeamHttpOptions = {
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  url: (path: string) => string;
  routes: Routes;
  viewer: Viewer;
  newKey: () => string;
};

export type TeamHttp = Pick<
  FactoryClient,
  | "listConnections"
  | "connect"
  | "getMcpSetup"
  | "saveMcpServer"
  | "testMcpConnection"
  | "pushKey"
  | "registerPush"
  | "unregisterPush"
  | "searchContext"
  | "getContextRecord"
  | "createContextRecord"
  | "changeContextRecord"
  | "getTeamPolicy"
  | "putTeamPolicy"
  | "previewTeamPolicy"
  | "changeDirectory"
  | "mintNodeToken"
  | "forgetNode"
  | "listBudgets"
  | "listPreviews"
  | "listFindingsReports"
>;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

async function bodyOf(res: Response): Promise<unknown> {
  const text = await res.text().catch(() => "");
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** The broker's bare error codes (`{ error: "forbidden" }`), in a person's words. */
const BROKER: Record<string, string> = {
  forbidden: "Your role doesn't allow this connection",
  unknown_server: "This factory has no server by that name",
  not_found: "Not found",
};

/** A failed answer as a sentence. */
export function errorOf(status: number, body: unknown): string {
  if (isAccessError(body)) return accessMessage(body);
  if (isObject(body) && typeof body.error === "string")
    return BROKER[body.error] ?? (body.error || `HTTP ${status}`);
  return `HTTP ${status}`;
}

const failed = (e: unknown): { ok: false; error: string } => ({
  ok: false,
  error: e instanceof Error ? e.message : String(e),
});

/* ---------------------------------------------------------- shape checks at the edge */

const isStrings = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((s) => typeof s === "string");

const isConnections = (v: unknown): v is ConnectionsResponse =>
  isObject(v) &&
  Array.isArray(v.servers) &&
  v.servers.every((s) => isObject(s) && typeof s.name === "string" && isStrings(s.scopes)) &&
  Array.isArray(v.connections) &&
  v.connections.every(
    (c) =>
      isObject(c) &&
      typeof c.server === "string" &&
      (c.scope === "own" || c.scope === "team") &&
      isStrings(c.scopes),
  );

const FLOWS = ["browser", "device"] as const;

/**
 * The connections answer with Wave 3b's optional fields kept only when they check: `flows` the
 * known flows (absent stays absent: both, as before Wave 3b), each server's `grant` `team` or
 * `requester` (anything else dropped: the team's).
 */
function connectionsOf(v: ConnectionsResponse): ConnectionsResponse {
  const raw: unknown = (v as { flows?: unknown }).flows;
  const flows = Array.isArray(raw) ? FLOWS.filter((f) => raw.includes(f)) : undefined;
  return {
    servers: v.servers.map((s) => {
      const grant: unknown = (s as { grant?: unknown }).grant;
      return {
        name: s.name,
        resource: s.resource,
        scopes: s.scopes,
        ...(grant === "team" || grant === "requester" ? { grant } : {}),
      };
    }),
    connections: v.connections,
    ...(flows ? { flows } : {}),
  };
}

/** A 403 about the person (their role, a replica, not a person), not about where they are. */
const refusesPerson = (body: unknown): boolean =>
  isAccessError(body) &&
  (body.code === "role_required" ||
    body.code === "read_only_replica" ||
    body.code === "not_a_person" ||
    body.code === "unauthenticated");

const isWriteInfo = (v: unknown): boolean =>
  isObject(v) && typeof v.at === "string" && typeof v.by === "string";

const isHit = (v: unknown): boolean =>
  isObject(v) &&
  typeof v.id === "string" &&
  typeof v.kind === "string" &&
  typeof v.title === "string" &&
  typeof v.revision === "number" &&
  (v.status === "active" || v.status === "retired") &&
  isObject(v.scope) &&
  isWriteInfo(v.created) &&
  isWriteInfo(v.written) &&
  isStrings(v.supersededBy);

const isSearch = (v: unknown): v is ContextSearchResponse =>
  isObject(v) && Array.isArray(v.hits) && v.hits.every(isHit);

const isRecord = (v: unknown): v is ContextRecordResponse =>
  isObject(v) &&
  isObject(v.record) &&
  typeof v.record.id === "string" &&
  typeof v.record.digest === "string" &&
  isObject(v.record.content) &&
  typeof v.record.content.title === "string" &&
  typeof v.record.content.body === "string" &&
  isWriteInfo(v.record.created) &&
  isWriteInfo(v.record.written) &&
  isStrings(v.record.supersededBy) &&
  Array.isArray(v.revisions) &&
  v.revisions.every((r) => isObject(r) && typeof r.revision === "number" && isWriteInfo(r.written));

/** 409 `ContextStaleRevision`: the record changed since the writer read it. */
const isStale = (v: unknown): v is ContextStaleRevision =>
  isObject(v) && v.ok === false && v.code === "stale_revision";

const isWrite = (v: unknown): v is ContextWriteResponse =>
  isObject(v) &&
  typeof v.recordId === "string" &&
  typeof v.revision === "number" &&
  typeof v.digest === "string";

/* ---------------------------------------------------------- Wave 4 shape checks */

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isStage = (v: unknown): boolean =>
  isObject(v) && typeof v.id === "string" && typeof v.attempt === "number";

const isPolicyResponse = (v: unknown): v is TeamPolicyResponse =>
  isObject(v) &&
  Number.isSafeInteger(v.version) &&
  (v.version as number) >= 0 &&
  (v.policy === undefined ||
    (isObject(v.policy) && v.policy.kind === "TeamPolicy" && isObject(v.policy.spec)));

const isPolicyImpact = (v: unknown): v is TeamPolicyDryRunResponse =>
  isObject(v) &&
  v.dryRun === true &&
  Array.isArray(v.impacts) &&
  v.impacts.every(
    (i) =>
      isObject(i) &&
      typeof i.repo === "string" &&
      typeof i.workflow === "string" &&
      (i.status === "ok" ||
        (i.status === "raised" && isStrings(i.raised)) ||
        (i.status === "refused" && isStrings(i.reasons))),
  ) &&
  isObject(v.summary) &&
  [v.summary.ok, v.summary.raised, v.summary.refused].every(isNum);

const SCOPES = new Set(["workflow", "group", "factory", "team"]);
const isBudgets = (v: unknown): v is BudgetsResponse =>
  isObject(v) &&
  typeof v.at === "string" &&
  Array.isArray(v.windows) &&
  v.windows.every(
    (w) =>
      isObject(w) &&
      isObject(w.scope) &&
      SCOPES.has(String(w.scope.kind)) &&
      (w.window === "daily" || w.window === "monthly") &&
      typeof w.from === "string" &&
      typeof w.to === "string" &&
      isNum(w.limitUsd) &&
      isNum(w.spentUsd) &&
      isNum(w.reservedUsd) &&
      isNum(w.holders),
  );

const isPreviews = (v: unknown): v is RunPreviewsResponse =>
  isObject(v) &&
  Array.isArray(v.previews) &&
  v.previews.every(
    (p) =>
      isObject(p) &&
      typeof p.previewId === "string" &&
      isStage(p.stage) &&
      isNum(p.port) &&
      typeof p.url === "string" &&
      typeof p.openedAt === "string",
  );

const isFindings = (v: unknown): v is FindingsReportsResponse =>
  Array.isArray(v) &&
  v.every(
    (r) =>
      isObject(r) &&
      typeof r.id === "string" &&
      r.kind === "findings_report" &&
      typeof r.title === "string" &&
      typeof r.why === "string" &&
      typeof r.since === "string" &&
      isObject(r.report) &&
      typeof r.report.reportId === "string" &&
      isObject(r.report.window) &&
      typeof r.report.window.from === "string" &&
      typeof r.report.window.to === "string" &&
      typeof r.report.markdown === "string" &&
      typeof r.report.json === "string" &&
      isNum(r.report.findings),
  );

/** 409 `TeamPolicyRefusal` `stale_policy`, and 422 `invalid_policy` with its problems. */
const isPolicyRefusal = (
  v: unknown,
): v is { code: string; error?: string; current?: unknown; problems?: unknown } =>
  isObject(v) && v.ok === false && (v.code === "stale_policy" || v.code === "invalid_policy");

const problemsOf = (v: unknown): { pointer: string; message: string }[] =>
  Array.isArray(v)
    ? v
        .filter(
          (p): p is { pointer: string; message: string } =>
            isObject(p) && typeof p.pointer === "string" && typeof p.message === "string",
        )
        .slice(0, 50)
    : [];

export function createTeamHttp(o: TeamHttpOptions): TeamHttp {
  const team = o.viewer.mode === "team";
  const noTeam = { ok: false as const, error: NO_TEAM };

  async function get<T>(path: string, guard: (v: unknown) => v is T): Promise<Result<T>> {
    try {
      const res = await o.fetch(o.url(path), { headers: { accept: "application/json" } });
      const body = await bodyOf(res);
      if (!res.ok)
        return { ok: false, error: res.status === 404 ? NOT_FOUND : errorOf(res.status, body) };
      if (!guard(body)) return { ok: false, error: `Unexpected response from ${path}` };
      return { ok: true, value: body };
    } catch (e) {
      return failed(e);
    }
  }

  async function send(
    method: "POST" | "PUT" | "DELETE",
    path: string,
    body?: unknown,
  ): Promise<{ status: number; ok: boolean; body: unknown }> {
    const res = await o.fetch(o.url(path), {
      method,
      headers: {
        accept: "application/json",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(method === "POST" ? { "idempotency-key": o.newKey() } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, ok: res.ok, body: await bodyOf(res) };
  }

  async function write(path: string, body: unknown): Promise<ContextWrite> {
    try {
      const res = await send("POST", path, body);
      if (res.ok && isWrite(res.body)) return { ok: true, value: res.body };
      if (res.ok) return { ok: false, error: `Unexpected response from ${path}` };
      const b = res.body;
      if (res.status === 409 && isStale(b))
        return {
          ok: false,
          error: staleText(),
          // Without `current`, the screen reloads and the next save names what it shows
          stale: { current: typeof b.current === "string" ? b.current : "" },
        };
      return { ok: false, error: errorOf(res.status, b) };
    } catch (e) {
      return failed(e);
    }
  }

  async function adminPost<T>(
    path: string,
    body: unknown,
    guard: (value: unknown) => value is T,
  ): Promise<Result<T>> {
    if (!team) return noTeam;
    try {
      const res = await send("POST", path, body);
      if (!res.ok) return { ok: false, error: errorOf(res.status, res.body) };
      if (!guard(res.body)) return { ok: false, error: `Unexpected response from ${path}` };
      return { ok: true, value: res.body };
    } catch (e) {
      return failed(e);
    }
  }

  async function accepted(path: string, body?: unknown): Promise<Result> {
    const r = await adminPost(
      path,
      body,
      (value): value is { ok: true } => isObject(value) && value.ok === true,
    );
    return r.ok ? { ok: true, value: undefined } : r;
  }

  return {
    changeDirectory: (command: DirectoryCommand) => accepted(o.routes.users, command),

    mintNodeToken: (grant: NodeTokenRequest) =>
      adminPost(
        o.routes.nodeTokens,
        grant,
        (value): value is NodeTokenResponse => isObject(value) && typeof value.token === "string",
      ),

    forgetNode: (id: string) =>
      accepted(o.routes.nodeForget.replace(":id", encodeURIComponent(id))),
    getMcpSetup: async () => {
      // Solo and team mode alike; 404 when this server doesn't serve MCP setup
      const r = await get(MCP_SETUP_ROUTES.servers, isMcpSetup);
      return r.ok || r.error !== NOT_FOUND ? r : { ok: false, error: NOT_SERVED };
    },

    async saveMcpServer(server: string, body: McpServerPut) {
      if (!MCP_SERVER_NAME.test(server))
        return { ok: false as const, error: `"${server}" isn't a server name this factory takes` };
      const path = MCP_SETUP_ROUTES.server.replace(":server", encodeURIComponent(server));
      try {
        const res = await send("PUT", path, body);
        if (res.ok && isMcpSaveResult(res.body)) return { ok: true as const, value: res.body };
        if (res.ok) return { ok: false as const, error: `Unexpected response from ${path}` };
        const b = res.body;
        const problems =
          isObject(b) && Array.isArray(b.problems)
            ? b.problems.filter(
                (p): p is { field: string; message: string } =>
                  isObject(p) && typeof p.field === "string" && typeof p.message === "string",
              )
            : undefined;
        return {
          ok: false as const,
          error: errorOf(res.status, b),
          ...(problems?.length ? { problems } : {}),
        };
      } catch (e) {
        return failed(e);
      }
    },

    async testMcpConnection(server: string, request: McpTestRequest) {
      if (!MCP_SERVER_NAME.test(server))
        return { ok: false, error: `"${server}" isn't a server name this factory takes` };
      const path = MCP_SETUP_ROUTES.test.replace(":server", encodeURIComponent(server));
      try {
        const res = await send("POST", path, request);
        if (!res.ok) return { ok: false, error: errorOf(res.status, res.body) };
        if (!isMcpTestResult(res.body))
          return { ok: false, error: `Unexpected response from ${path}` };
        return { ok: true, value: res.body };
      } catch (e) {
        return failed(e);
      }
    },

    listConnections: async () => {
      // Solo mode too: the owner on loopback (P2-F47). 404: no MCP servers configured
      const r = await get(o.routes.connections, isConnections);
      if (!r.ok) return r.error === NOT_FOUND ? { ok: false, error: NO_MCP } : r;
      return { ok: true, value: connectionsOf(r.value) };
    },

    async connect(
      request: ConnectRequest,
      onPrompt: (p: ConnectPrompt) => void,
      signal?: AbortSignal,
    ): Promise<Result> {
      if (!SERVER_NAME.test(request.server))
        return { ok: false, error: `"${request.server}" isn't a server name this factory takes` };
      const path = o.routes.connect
        .replace(":server", encodeURIComponent(request.server))
        .replace(":scope", request.scope)
        .replace(":flow", request.flow);
      let res: Response;
      try {
        res = await o.fetch(o.url(path), {
          method: "POST",
          headers: { accept: "application/x-ndjson" },
          ...(signal ? { signal } : {}),
        });
      } catch (e) {
        if (signal?.aborted) return { ok: false, error: "Cancelled" };
        return failed(e);
      }
      if (!res.ok) {
        const body = await bodyOf(res);
        // Wave 3b: the browser flow only on the coordinator host. A 403 for anything else than
        // the caller's role or a replica is that refusal, and the device flow still works
        if (request.flow === "browser" && res.status === 403 && !refusesPerson(body))
          return { ok: false, error: BROWSER_FLOW_REFUSED };
        return { ok: false, error: errorOf(res.status, body) };
      }
      if (!res.body) return { ok: false, error: "The server sent no answer to read" };
      const out = await readConnectStream(res.body, onPrompt);
      if (!out.ok && signal?.aborted) return { ok: false, error: "Cancelled" };
      return out.ok ? { ok: true, value: undefined } : out;
    },

    async pushKey(): Promise<Result<PushKeyResponse>> {
      if (!team) return noTeam;
      const r = await get(
        o.routes.pushKey,
        (v): v is PushKeyResponse => isObject(v) && typeof v.publicKey === "string",
      );
      return !r.ok && r.error === NOT_FOUND ? { ok: false, error: PUSH_OFF } : r;
    },

    async registerPush(
      subscription: PushSubscriptionRequest,
    ): Promise<Result<PushRegistrationResponse>> {
      if (!team) return noTeam;
      try {
        const res = await send("POST", o.routes.pushSubscriptions, subscription);
        if (res.ok && isObject(res.body) && typeof res.body.registrationId === "string")
          return { ok: true, value: { registrationId: res.body.registrationId } };
        return {
          ok: false,
          error: res.ok
            ? `Unexpected response from ${o.routes.pushSubscriptions}`
            : errorOf(res.status, res.body),
        };
      } catch (e) {
        return failed(e);
      }
    },

    async unregisterPush(registrationId: string): Promise<Result> {
      if (!team) return noTeam;
      try {
        const res = await send(
          "DELETE",
          o.routes.pushSubscription.replace(":id", encodeURIComponent(registrationId)),
        );
        // 404: already gone (pruned by the push service, or removed in another tab)
        if (res.ok || res.status === 404) return { ok: true, value: undefined };
        return { ok: false, error: errorOf(res.status, res.body) };
      } catch (e) {
        return failed(e);
      }
    },

    searchContext: async (query: ContextQuery) =>
      team ? get(`${o.routes.context}${contextQueryString(query)}`, isSearch) : noTeam,

    getContextRecord: async (id: string) =>
      team ? get(o.routes.contextRecord.replace(":id", encodeURIComponent(id)), isRecord) : noTeam,

    createContextRecord: async (request: ContextRecordCreate) =>
      team ? write(o.routes.context, request) : noTeam,

    changeContextRecord: async (id: string, change: ContextRecordChange) =>
      team ? write(o.routes.contextRecord.replace(":id", encodeURIComponent(id)), change) : noTeam,

    // Wave 4. Solo mode has no team policy: the server answers 404, so no request is made
    async getTeamPolicy(): Promise<Result<TeamPolicyResponse>> {
      if (!team) return noTeam;
      const r = await get(o.routes.teamPolicy, isPolicyResponse);
      return !r.ok && r.error === NOT_FOUND ? noTeam : r;
    },

    async putTeamPolicy(put: TeamPolicyPut): Promise<PolicyWrite> {
      if (!team) return noTeam;
      try {
        const res = await send("PUT", o.routes.teamPolicy, put);
        if (res.ok && isPolicyResponse(res.body)) return { ok: true, value: res.body };
        if (res.ok) return { ok: false, error: `Unexpected response from ${o.routes.teamPolicy}` };
        const b = res.body;
        if (res.status === 409 && isPolicyRefusal(b) && b.code === "stale_policy")
          return {
            ok: false,
            error: "Someone set a newer version of the team policy since you read it",
            ...(isPolicyResponse(b.current) ? { stale: b.current } : {}),
          };
        if (res.status === 422 && isPolicyRefusal(b) && b.code === "invalid_policy")
          return {
            ok: false,
            error: "The policy isn't valid: nothing was saved",
            problems: problemsOf(b.problems),
          };
        if (res.status === 404) return noTeam;
        return { ok: false, error: errorOf(res.status, b) };
      } catch (e) {
        return failed(e);
      }
    },

    async previewTeamPolicy(put: TeamPolicyPut): Promise<Result<TeamPolicyDryRunResponse>> {
      if (!team) return noTeam;
      try {
        const path = o.routes.teamPolicy;
        const current = await o.fetch(o.url(path), { headers: { accept: "application/json" } });
        if (!current.ok)
          return { ok: false, error: errorOf(current.status, await bodyOf(current)) };
        const supported = current.headers.get(TEAM_POLICY_DRY_RUN_HEADER) === "1";
        await current.body?.cancel();
        if (!supported)
          return { ok: false, error: "This coordinator does not support policy previews" };
        const res = await send("PUT", `${path}?dryRun=true`, put);
        if (!res.ok) return { ok: false, error: errorOf(res.status, res.body) };
        if (!isPolicyImpact(res.body))
          return { ok: false, error: `Unexpected preview response from ${path}` };
        return { ok: true, value: res.body };
      } catch (e) {
        return failed(e);
      }
    },

    async listBudgets(): Promise<Result<BudgetsResponse>> {
      const r = await get(o.routes.budgets, isBudgets);
      return !r.ok && r.error === NOT_FOUND ? { ok: false, error: NOT_SERVED } : r;
    },

    async listPreviews(runId: string): Promise<Result<RunPreviewsResponse>> {
      const r = await get(
        o.routes.runPreviews.replace(":id", encodeURIComponent(runId)),
        isPreviews,
      );
      if (!r.ok) return r.error === NOT_FOUND ? { ok: true, value: { previews: [] } } : r;
      // A link people open: only http(s), never anything a browser would run
      return {
        ok: true,
        value: { previews: r.value.previews.filter((p) => safePreviewUrl(p.url) !== undefined) },
      };
    },

    async listFindingsReports(): Promise<Result<FindingsReportsResponse>> {
      const r = await get(o.routes.findingsReports, isFindings);
      return !r.ok && r.error === NOT_FOUND ? { ok: true, value: [] } : r;
    },
  };
}
