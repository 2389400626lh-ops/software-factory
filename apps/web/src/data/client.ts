/**
 * The data seam between the UI and the factory.
 *
 * The prototype uses createFixtureClient(); Phase 1 implements the same interface over the
 * coordinator's HTTP API, with subscribe() and subscribeRun() fed by server-sent events.
 * Screens only ever talk to this interface.
 */
import type { ApprovalBlocker, Channel } from "../model/approval.ts";
import type { RunEvent } from "../model/events.ts";
import type { LedgerOutcome } from "../model/insights.ts";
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

export interface FactoryClient {
  /** The signed-in person */
  me(): Principal;
  listPeople(): Promise<Principal[]>;
  listInbox(): Promise<InboxItem[]>;
  listRuns(): Promise<RunSummary[]>;
  getRun(id: string): Promise<RunDetail | null>;
  listLedger(): Promise<LedgerOutcome[]>;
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
