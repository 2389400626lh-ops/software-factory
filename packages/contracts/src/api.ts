/**
 * HTTP API v0 between `factory up` (@agentrail/server) and the web app (apps/web).
 * Owned by the lead (docs/phase-1/plan.md, "Shared contracts"). v0 covers Milestone 1a,
 * verify-only: read runs and their gate evidence, follow events live, re-run a gate.
 * Approvals, work items and decisions arrive in v1 with Milestone 1b.
 *
 * Rules every route follows:
 * - JSON bodies. Errors are `{ ok: false, error }` with a 4xx/5xx status.
 * - The server binds 127.0.0.1 by default and rejects requests whose Host header isn't
 *   `127.0.0.1:<port>` or `localhost:<port>` (DNS rebinding).
 * - Non-GET requests must carry an Origin header equal to the server's own origin (CSRF).
 * - SSE streams send `id: <event id>` and `data: <FactoryEvent JSON>`, and a `: keepalive`
 *   comment every 15 s. A stream resumes after the event named by the `Last-Event-ID` header
 *   or, for a browser's first connection (EventSource can't set headers), the `lastEventId`
 *   query parameter, with no gaps or duplicates. Without either it starts at the beginning of
 *   the log. A malformed id is a 400; an id the log doesn't hold is a 410 (reload, then
 *   reconnect).
 * - Snapshot, then stream: every GET response carries `x-factory-event-head` (EVENT_HEAD_HEADER),
 *   the id of the last event the snapshot includes. Subscribe with that id as `lastEventId` to
 *   continue from the snapshot without a race.
 */
import type {
  EvidenceCard,
  FactoryEvent,
  InboxItem,
  LedgerEntry,
  Principal,
  RunSummary,
} from "./generated/index.ts";

export const API_PREFIX = "/api/v0";

/** Route templates. `:id` is a RunId. */
export const API_ROUTES = {
  health: `${API_PREFIX}/health`,
  me: `${API_PREFIX}/me`,
  runs: `${API_PREFIX}/runs`,
  run: `${API_PREFIX}/runs/:id`,
  inbox: `${API_PREFIX}/inbox`,
  /** The run ledger, for Insights. */
  ledger: `${API_PREFIX}/ledger`,
  /** SSE: every event, in log order. */
  events: `${API_PREFIX}/events`,
  /** SSE: one run's events. */
  runEvents: `${API_PREFIX}/runs/:id/events`,
  runActions: `${API_PREFIX}/runs/:id/actions`,
} as const;

export type ApiError = { ok: false; error: string };

/** Response header on GET routes: the last event id the snapshot includes. */
export const EVENT_HEAD_HEADER = "x-factory-event-head";

/** GET health */
export type HealthResponse = { ok: true; version: string; mode: "local" };

/** GET me: the local owner in solo mode. */
export type MeResponse = Principal;

/** GET runs: newest first. */
export type RunsResponse = RunSummary[];

/** GET runs/:id (404 with ApiError when unknown). */
export type RunDetailResponse = {
  run: RunSummary;
  /** One card per artifact version, newest first. The first is the current one. */
  evidence: EvidenceCard[];
  /** The run's events in log order, for the Timeline tab. */
  events: FactoryEvent[];
};

/** GET inbox: in v0 only gate asks (inconclusive results, blocked runs). */
export type InboxResponse = InboxItem[];

/**
 * GET ledger: every ledger entry, sorted by id (the same order `@agentrail/ledger` exports).
 * Optional `from` and `to` query parameters (RFC 3339) keep entries whose run finished in that
 * window. Insights are computed from these entries with `@agentrail/ledger`'s pure functions.
 */
export type LedgerResponse = LedgerEntry[];

/**
 * POST runs/:id/actions. v0 has one action. Accepted actions answer 202 (they run
 * asynchronously; the result arrives as events). 501 means this server has no action handler.
 */
export type RunActionRequest = { kind: "rerun_gate"; gate?: string };
export type RunActionResponse = { ok: true } | ApiError;
