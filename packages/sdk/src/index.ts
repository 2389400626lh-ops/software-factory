import type * as Api from "@agentrail/contracts";
import { API_ROUTES as routes } from "@agentrail/contracts";
import { envelopes } from "./sse.ts";

export interface ClientOptions {
  baseUrl?: string;
  bearer?: string;
  /** Full Cookie header for a factory login session. */
  cookie?: string;
  headers?: RequestInit["headers"];
  /** May route requests through the owner's Unix socket. */
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
}
export interface ClientError {
  message: string;
  status?: number;
  code?: string;
  details?: unknown;
}
export type Result<T> = { ok: true; value: T } | { ok: false; error: ClientError };
export interface PolicyPreview {
  dryRun: true;
  impacts: {
    repo: string;
    workflow: string;
    status: "ok" | "raised" | "refused";
    raised?: string[];
    reasons?: string[];
  }[];
  summary: { ok: number; raised: number; refused: number };
}
export interface StreamOptions {
  runId?: string;
  lastEventId?: string;
  signal?: AbortSignal;
}
export type LedgerQuery = { from?: string; to?: string; group?: string | readonly string[] };
type Decision = Extract<Api.RunActionRequest, { kind: "decide" }>;
export type RunAction =
  | Api.RunActionRequest
  | (Omit<Decision, "kind" | "decision"> & { kind: Decision["decision"] });
const failed = (
  message: string,
  code: string,
  status?: number,
): Extract<Result<never>, { ok: false }> => ({
  ok: false,
  error: { message, code, ...(status === undefined ? {} : { status }) },
});
const record = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object";
export class FactoryClient {
  private readonly origin: string;
  private readonly options: ClientOptions;
  constructor(options: ClientOptions = {}) {
    this.origin = new URL(options.baseUrl ?? "http://127.0.0.1:7347").origin;
    this.options = options;
  }
  private async request(path: string, init: RequestInit = {}): Promise<Result<Response>> {
    try {
      const headers = new Headers(this.options.headers);
      if (this.options.bearer) headers.set("authorization", `Bearer ${this.options.bearer}`);
      if (this.options.cookie) headers.set("cookie", this.options.cookie);
      if (init.body !== undefined) {
        headers.set("origin", this.origin);
        headers.set("content-type", "application/json");
      }
      for (const [key, value] of new Headers(init.headers)) headers.set(key, value);
      const response = await (this.options.fetch ?? fetch)(this.origin + path, {
        ...init,
        redirect: "error",
        headers,
      });
      if (response.ok) return { ok: true, value: response };
      const details: unknown = await response.json().catch(() => undefined);
      return {
        ok: false,
        error: {
          status: response.status,
          message:
            record(details) && typeof details.error === "string"
              ? details.error
              : `HTTP ${response.status}`,
          ...(record(details) && typeof details.code === "string" ? { code: details.code } : {}),
          details,
        },
      };
    } catch (error) {
      return failed(String(error), "transport_error");
    }
  }
  private async json<T>(path: string, body?: unknown, method = "POST"): Promise<Result<T>> {
    const result = await this.request(
      path,
      body === undefined ? {} : { method, body: JSON.stringify(body) },
    );
    return this.decode<T>(result);
  }
  private async decode<T>(response: Result<Response>): Promise<Result<T>> {
    if (!response.ok) return response;
    try {
      return { ok: true, value: (await response.value.json()) as T };
    } catch (error) {
      return failed(String(error), "invalid_response", response.value.status);
    }
  }
  health() {
    return this.json<Api.HealthResponse>(routes.health);
  }
  me() {
    return this.json<Api.MeResponse>(routes.me);
  }
  listRuns() {
    return this.json<Api.RunsResponse>(routes.runs);
  }
  getRun(id: string) {
    return this.json<Api.RunDetailResponse>(byId(routes.run, id));
  }
  async getRunEvents(id: string): Promise<Result<Api.FactoryEvent[]>> {
    const result = await this.getRun(id);
    return result.ok ? { ok: true, value: result.value.events } : result;
  }
  getRunPreviews(id: string) {
    return this.json<Api.RunPreviewsResponse>(byId(routes.runPreviews, id));
  }
  actOnRun(id: string, action: RunAction) {
    const body =
      action.kind === "approve" || action.kind === "reject" || action.kind === "request_changes"
        ? { ...action, kind: "decide", decision: action.kind }
        : action;
    return this.json<{ ok: true }>(byId(routes.runActions, id), body);
  }
  listWorkItems() {
    return this.json<Api.WorkItemsResponse>(routes.workItems);
  }
  createWorkItem(input: Api.WorkItemCreateRequest) {
    return this.json<Api.WorkItemCreated>(routes.workItems, input);
  }
  estimateWorkItem(input: Api.EstimateRequest) {
    return this.json<Api.EstimateResponse>(routes.estimate, input);
  }
  listInbox() {
    return this.json<Api.InboxResponse>(routes.inbox);
  }
  listWorkflows() {
    return this.json<Api.WorkflowsResponse>(routes.workflows);
  }
  listLedger(query: LedgerQuery = {}) {
    const params = new URLSearchParams();
    if (query.from) params.set("from", query.from);
    if (query.to) params.set("to", query.to);
    for (const group of typeof query.group === "string" ? [query.group] : (query.group ?? []))
      params.append("group", group);
    return this.json<Api.LedgerResponse>(routes.ledger + (params.size ? `?${params}` : ""));
  }
  /** Reports containing a finding linked to the run. The list route returns report references. */
  async getFindings(runId?: string): Promise<Result<Api.FindingsReportsResponse>> {
    const reports = await this.json<Api.FindingsReportsResponse>(routes.findingsReports);
    if (!runId || !reports.ok) return reports;
    const matching: Api.FindingsReportsResponse = [];
    for (const report of reports.value) {
      const blob = await this.getBlob(report.report.json);
      if (!blob.ok) return blob;
      try {
        const body: unknown = JSON.parse(new TextDecoder().decode(blob.value));
        if (!record(body) || !Array.isArray(body.findings)) throw new Error("Missing findings");
        if (
          body.findings.some(
            (f) =>
              Array.isArray(f.runs) && f.runs.some((r: unknown) => record(r) && r.runId === runId),
          )
        )
          matching.push(report);
      } catch (error) {
        return failed(String(error), "invalid_response");
      }
    }
    return { ok: true, value: matching };
  }
  listUsers() {
    return this.json<Api.DirectoryResponse>(routes.users);
  }
  sendDirectoryCommand(command: Api.DirectoryCommand | Api.TeamInitCommand) {
    return this.json<{ ok: true }>(routes.users, command);
  }
  listNodes() {
    return this.json<Api.NodesResponse>(routes.nodes);
  }
  getTeamPolicy() {
    return this.json<Api.TeamPolicyResponse>(routes.teamPolicy);
  }
  putTeamPolicy(
    policy: Api.TeamPolicyPut,
    options: { dryRun: true },
  ): Promise<Result<PolicyPreview>>;
  putTeamPolicy(
    policy: Api.TeamPolicyPut,
    options?: { dryRun?: false },
  ): Promise<Result<Api.TeamPolicyResponse>>;
  putTeamPolicy(
    policy: Api.TeamPolicyPut,
    options: { dryRun?: boolean },
  ): Promise<Result<PolicyPreview | Api.TeamPolicyResponse>>;
  async putTeamPolicy(
    policy: Api.TeamPolicyPut,
    options: { dryRun?: boolean } = {},
  ): Promise<Result<PolicyPreview | Api.TeamPolicyResponse>> {
    if (!options.dryRun) return this.json<Api.TeamPolicyResponse>(routes.teamPolicy, policy, "PUT");
    const capability = await this.request(routes.teamPolicy);
    if (!capability.ok) return capability;
    await capability.value.body?.cancel();
    const unsupported = failed(
      "Server does not support team policy previews",
      "dry_run_unsupported",
    );
    if (capability.value.headers.get("x-factory-dry-run") !== "1") return unsupported;
    const result = await this.decode<PolicyPreview>(
      await this.request(`${routes.teamPolicy}?dryRun=true`, {
        method: "PUT",
        headers: { "x-factory-dry-run": "1" },
        body: JSON.stringify(policy),
      }),
    );
    if (result.ok && result.value?.dryRun !== true) return unsupported;
    return result;
  }
  listContext() {
    return this.json<Api.ContextSearchResponse>(routes.context);
  }
  getContext(id: string) {
    return this.json<Api.ContextRecordResponse>(byId(routes.contextRecord, id));
  }
  recordContext(input: Api.ContextRecordCreate) {
    return this.json<Api.ContextWriteResponse>(routes.context, input);
  }
  listConnections() {
    return this.json<Api.ConnectionsResponse>(routes.connections);
  }
  async getBlob(hash: string): Promise<Result<Uint8Array>> {
    const result = await this.request(routes.blob.replace(":hash", encodeURIComponent(hash)));
    if (!result.ok) return result;
    try {
      return { ok: true, value: new Uint8Array(await result.value.arrayBuffer()) };
    } catch (error) {
      return failed(String(error), "transport_error");
    }
  }
  async *streamEvents(options: StreamOptions = {}): AsyncGenerator<Api.EventEnvelope> {
    const { signal, runId, lastEventId } = options;
    if (signal?.aborted) return;
    const result = await this.request(
      runId === undefined ? routes.events : byId(routes.runEvents, runId),
      {
        headers: {
          accept: "text/event-stream",
          ...(lastEventId ? { "last-event-id": lastEventId } : {}),
        },
        ...(signal ? { signal } : {}),
      },
    );
    if (signal?.aborted) {
      if (result.ok) await result.value.body?.cancel();
      return;
    }
    if (!result.ok) throw Object.assign(new Error(result.error.message), result.error);
    const response = result.value;
    if (
      !response.body ||
      response.headers.get("content-type")?.split(";")[0] !== "text/event-stream"
    ) {
      await response.body?.cancel();
      throw new Error("Expected an event stream");
    }
    try {
      yield* envelopes(response.body, signal);
    } catch (error) {
      if (!signal?.aborted) throw error;
    }
  }
}
function byId(route: string, id: string) {
  return route.replace(":id", encodeURIComponent(id));
}
export const createClient = (options?: ClientOptions) => new FactoryClient(options);
