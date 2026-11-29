/**
 * The ledger projection's state: facts gathered from catalog events, kept as plain JSON so the
 * coordinator's projection store can persist it and `factory replay` can rebuild it.
 *
 * Entries are not stored here. They are derived from these facts on read (`entriesOf`), so the
 * state depends only on which events were folded in, not on how events from different streams
 * interleaved.
 */

import type { EventId, LedgerEntry, Principal } from "@agentrail/contracts";

/** What the ledger keeps about a work item. */
export type WorkItemFacts = {
  title?: string;
  externalId?: string;
  url?: string;
  repo?: string;
  labels: string[];
  class?: string;
  requester?: Principal;
  /** Work item events folded in. Part of every entry's version for this work item. */
  events: number;
  /** Latest event time, epoch milliseconds. */
  updatedMs: number;
};

export type GateFacts = {
  kind: string;
  enforcement: string;
  result: string;
  executions: number;
  failures: number;
  /** [fingerprint, count] pairs in first-seen order. Arrays, so any string is a safe key. */
  fingerprints: [string, number][];
  flaky: boolean;
  flakyTests: string[];
};

/** The artifact versions one stage's gate passes saw. */
export type StageVersions = {
  /** Distinct artifact hashes, in the order passes first saw them. */
  hashes: string[];
  /** The first hash whose pass was satisfied. */
  passed?: string;
};

export type Marker = { ms: number; eventId: EventId };

/** One branch of a fanout (P2-37), as the ledger keeps it: what it cost and how it ended. */
export type BranchFacts = {
  branch: string;
  partition?: string;
  /** Its agent attempts started. */
  attempts: number;
  costUsd: number;
  activeMs?: number;
  outcome?: "candidate" | "disqualified" | "failed" | "canceled";
  artifactHash?: string;
  disqualifiedBy?: string;
  metrics?: Record<string, number>;
  /** What selection did with it: `kept`, or the reason it was dropped. */
  selection?: string;
};

/** One execution of a fanout stage. */
export type FanoutFacts = {
  stage: string;
  attempt: number;
  partitioned: boolean;
  strategy?: string;
  integrated?: "merged" | "conflict";
  branches: Record<string, BranchFacts>;
};

export type RunFacts = {
  runId: string;
  workItemId: string;
  workflow: { name: string; version: number; digest: string };
  /**
   * The directory groups owning the repository when the run was created (`run.created.groups`,
   * team mode). Optional: absent in solo mode and in state folded before Wave 4.
   */
  groups?: string[];
  node: string;
  createdMs: number;
  updatedMs: number;
  /** Run events folded in. */
  events: number;
  final?: Marker & { status: string; reason?: string };
  /**
   * Harness and model of agent stages, for joining usage: by stage instance key, and by the key
   * without the attempt (a resumed attempt may complete without its own stage.started).
   */
  stages: Record<string, { harness?: string; model?: string }>;
  /** Agent stage executions seen, started or completed, by stage instance key. */
  agentInstances: string[];
  harnesses: string[];
  models: string[];
  retries: number;
  gatePasses: number;
  costUsd: number;
  inputTokens?: number;
  outputTokens?: number;
  byModel: Record<string, { usd: number; inputTokens?: number; outputTokens?: number }>;
  /**
   * Spend and active time per stage id, summed over its attempts. Optional: state folded before
   * the ledger kept it has none.
   */
  byStage?: Record<string, { usd: number; activeMs?: number }>;
  activeMs?: number;
  verifyOnly: boolean;
  versions: Record<string, StageVersions>;
  /** Clean rebases: new hash → the hash its approval carried over from. */
  aliases: Record<string, string>;
  firstSatisfiedMs?: number;
  lastPassCompletedMs?: number;
  gates: Record<string, GateFacts>;
  approval: {
    /** Request time, advanced through the latest human vote for each still-open approval. */
    windows?: Record<string, number>;
    humanReviewMs?: number;
    requestedMs?: number;
    decidedMs?: number;
    human: boolean;
    auto: boolean;
    edits: number;
    rejected?: Marker;
  };
  /** effect.requested artifact hashes for effector effects, by idempotency key. */
  effectHashes: Record<string, string>;
  applied?: Marker & { hash?: string };
  resolution?: Marker & {
    kind: "merged" | "closed";
    hash?: string;
    /** The change's head commit when it was merged or closed. */
    headSha?: string;
    by?: Principal;
  };
  /**
   * The run's fanouts (P2-37), by `<stage id>#<attempt>`. Optional: absent until a fanout starts,
   * so state folded from logs without one is unchanged.
   */
  fanouts?: Record<string, FanoutFacts>;
  /**
   * The git commit of each of this run's git artifacts (`artifact.recorded`), by artifact hash.
   * Optional: state folded before the ledger read `artifact.recorded` has none.
   */
  commits?: Record<string, string>;
  revert?: Marker;
};

export type LedgerState = {
  workItems: Record<string, WorkItemFacts>;
  runs: Record<string, RunFacts>;
  /** Entries from `ledger.entry_imported`, already merged by id. */
  imported: Record<string, LedgerEntry>;
};

export const initialLedgerState = (): LedgerState => ({ workItems: {}, runs: {}, imported: {} });

/** Own-property lookup, so keys like 'constructor' never reach Object.prototype. */
export function own<T>(record: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}
