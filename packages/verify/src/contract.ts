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
import type { BenchPlacement, DomainArtifactReader, GatePassOutcome } from "@agentrail/gates";

/** A pull request to verify. */
export type VerifyTarget = {
  /** "owner/name". */
  repo: string;
  number: number;
  /** Verify only if the head is still this SHA (the poller passes what it saw). */
  headSha?: string;
};

export type VerifyOptions = {
  artifacts?: DomainArtifactReader;
  fresh?: true;
  benchPlacement?: BenchPlacement;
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
 * - A verify-only run is one per *open period* of a pull request. The first period's run is
 *   `r_` + the same 32 hex digits. A close ends that run (`rejected`); when the PR is reopened, a
 *   new run starts, with `r_` + the first 32 hex digits of
 *   sha256("<host>/<owner>/<name>#<number>@<k>"), where k ≥ 1 is the number of `reopened`
 *   events on the PR's GitHub timeline when the run starts. Every observer can count those, so a
 *   laptop and an Action still agree. (Wave 3 decision, for the R1 findings VER-05 and INR-03.)
 * - Each artifact version of a run is a (head SHA, base SHA) pair: a new head *or* a new base
 *   (a retargeted or rebased base branch) is a new version, verified again (R1 finding INR-01).
 *   Each verification is a new gate pass.
 * - Two PRs that share a head commit both publish a "Factory gates" check run on that commit;
 *   the check run's `external_id` names the run, and the most recent verification wins the
 *   commit's display. A known limitation.
 */
export const IDENTITY_RULES = "see the comment above" as const;
