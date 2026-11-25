/**
 * The verify-a-pull-request contract (docs/phase-1/plan.md, Wave 2). Owned by the lead.
 *
 * One function verifies one pull request: it reads the PR, matches it against the factory's
 * intake sources, resolves the gates of the matched `verify.*` workflow, runs a gate pass,
 * publishes the evidence card as a check run, and appends the run's catalog events. Three
 * callers share it: `factory gate run --pr N` (P1-12), the GitHub Action (P1-12), and
 * `factory up`'s poller and its `rerun_gate` action (P1-13).
 *
 * Don't change this file in a task branch. If your task needs a change, say so in your report.
 */
import type { GatePassOutcome } from "@agentrail/gates";

/** A pull request to verify. */
export type VerifyTarget = {
  /** "owner/name". */
  repo: string;
  number: number;
  /** Verify only if the head is still this SHA (the poller passes what it saw). */
  headSha?: string;
};

export type VerifyOptions = {
  signal: AbortSignal;
  /**
   * Re-run these gates even when a cached result exists (the `rerun_gate` action). Omitted:
   * normal caching. An empty array means every gate.
   */
  rerun?: string[];
};

/**
 * What verifying produced. A verification that ran but whose gates failed is still
 * `verified`, with `outcome: "failed"`; only infrastructure trouble is an `{ ok: false }`.
 */
export type VerifyOutcome =
  | {
      status: "verified";
      runId: string;
      workItemId: string;
      passId: string;
      /** `sha256:<hex>` of the verified artifact version. */
      artifactHash: string;
      headSha: string;
      outcome: GatePassOutcome;
      /** The check run that carries the evidence card, when one was published. */
      checkRunId?: number;
      /** The workflow that matched, such as "verify.pull-request". */
      workflow: string;
    }
  | {
      status: "skipped";
      reason:
        | "no_matching_source"
        | "admission_rejected"
        | "draft"
        | "closed"
        | "head_moved"
        | "already_verified";
      detail: string;
    };

export type VerifyResult = { ok: true; value: VerifyOutcome } | { ok: false; error: string };

export type VerifyPullRequest = (
  target: VerifyTarget,
  options: VerifyOptions,
) => Promise<VerifyResult>;

/**
 * Identity rules every caller must share, so a laptop and a GitHub Action produce the same ids
 * for the same pull request and imported ledger entries merge instead of duplicating:
 *
 * - The work item is the pull request: `w_` + the first 32 hex digits of
 *   sha256("<host>/<owner>/<name>#<number>"), lowercased, host such as "github.com".
 * - A verify-only run is one per pull request: `r_` + the same 32 hex digits.
 * - Each head SHA is a new artifact version of that run, and each verification a new gate pass.
 */
export const IDENTITY_RULES = "see the comment above" as const;
