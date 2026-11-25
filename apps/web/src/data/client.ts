/**
 * The data seam between the UI and the factory.
 *
 * Two implementations: createFixtureClient() over seeded demo data, and createHttpClient() over
 * HTTP API v0 (`factory up`), with subscribe() and subscribeRun() fed by server-sent events.
 * Screens only ever talk to this interface, and ask `capabilities` before offering a control the
 * current client can't carry out.
 */
import type { LedgerEntry } from "@agentrail/contracts";
import type { ApprovalBlocker, Channel } from "../model/approval.ts";
import type { RunEvent } from "../model/events.ts";
import type { Decision, InboxItem, Principal, RunDetail, RunSummary } from "../model/types.ts";

export type Result<T = undefined> =
  | { ok: true; value: T }
  | { ok: false; error: string; blockers?: ApprovalBlocker[] };

export type Unsubscribe = () => void;

export type DecideInput = {
  runId: string;
  decision: Decision;
  /** The artifact hash the person saw; the server refuses if it is no longer current */
  artifactHash: string;
  reason?: string;
  channel?: Channel;
};

/** Actions on blocked runs and questions (§5.5 "Retries used up"). */
export type RunAction =
  | { kind: "answer"; text: string }
  | { kind: "guide"; text: string }
  | { kind: "take_over" }
  | { kind: "rerun_gate"; gate?: string }
  | { kind: "reroute"; pool: string }
  | { kind: "connect"; connection: string }
  | { kind: "waive"; gate: string; reason: string }
  | { kind: "pause" }
  | { kind: "resume" }
  | { kind: "cancel" }
  | { kind: "retry" };

/** Where the data comes from: the demo fixtures or a running `factory up`. */
export type DataSource = "fixtures" | "api";

/** What this client can do. API v0 is read-mostly; v1 (Milestone 1b) adds decisions. */
export type Capabilities = {
  /** Approve, request changes, reject */
  decide: boolean;
  bulkApprove: boolean;
  /** Run actions this client accepts */
  actions: ReadonlySet<RunAction["kind"]>;
  /** Everyone in the factory, for names and the approver lists */
  people: boolean;
  /** The run ledger, for Insights (API v0: GET ledger) */
  ledger: boolean;
  /** Screens that have no read model yet: work items, workflows, review queue, runners, connections */
  catalog: boolean;
};

export const ALL_ACTIONS: ReadonlySet<RunAction["kind"]> = new Set<RunAction["kind"]>([
  "answer",
  "guide",
  "take_over",
  "rerun_gate",
  "reroute",
  "connect",
  "waive",
  "pause",
  "resume",
  "cancel",
  "retry",
]);

export const FULL_CAPABILITIES: Capabilities = {
  decide: true,
  bulkApprove: true,
  actions: ALL_ACTIONS,
  people: true,
  ledger: true,
  catalog: true,
};

/** The live stream's health, for the "live · synced" footer and the shell. */
export type ConnectionState = "connecting" | "live" | "reconnecting" | "offline";

/** The error text of every method API v0 doesn't have. */
export const NOT_AVAILABLE = "Not available yet: API v0 is verify-only (decisions arrive in v1)";

export interface FactoryClient {
  readonly source: DataSource;
  readonly capabilities: Capabilities;
  /** The live stream's health; fixtures are always live */
  connection(): ConnectionState;
  subscribeConnection(listener: (state: ConnectionState) => void): Unsubscribe;
  /** The signed-in person */
  me(): Principal;
  listPeople(): Promise<Principal[]>;
  listInbox(): Promise<InboxItem[]>;
  listRuns(): Promise<RunSummary[]>;
  getRun(id: string): Promise<RunDetail | null>;
  /** Run ledger entries, sorted by id, as GET /api/v0/ledger serves them */
  listLedger(): Promise<LedgerEntry[]>;
  /** Every run event, for the Inbox, the board and the running-now pill */
  subscribe(listener: (event: RunEvent) => void): Unsubscribe;
  /** Events of one run, for the run detail screen */
  subscribeRun(runId: string, listener: (event: RunEvent) => void): Unsubscribe;
  /** Records that this person opened the diff of this exact artifact version (medium/high friction) */
  recordDiffViewed(runId: string, artifactHash: string): Promise<void>;
  diffViewed(runId: string): Promise<string[]>;
  decide(input: DecideInput): Promise<Result>;
  /** Guarded bulk approve; the server re-checks the same rules as the UI */
  bulkApprove(
    items: { runId: string; artifactHash: string }[],
  ): Promise<Result<{ approved: string[] }>>;
  act(runId: string, action: RunAction): Promise<Result>;
}
