/**
 * GitHub reviews as approval decisions: a PR review on the bound head reaches `Coordinator.act`
 * with channel `github_review` (architecture plan: review in the web app or as a GitHub review).
 *
 * Each `poll()` looks at the active runs waiting on an approval bound to a git change whose pull
 * request the factory opened. For each, it reads the PR's reviews with the intake's GitHub reader
 * (ETags, so a quiet PR costs one 304, and the connection's shared rate-limit backoff), maps every
 * new review with P1-22's `decisionFromGitHubReview` (only `APPROVED` or `CHANGES_REQUESTED`, by a
 * person, on the approval's exact head commit), and hands the decision to the coordinator, whose
 * decider checks eligibility, separation of duties and the bindings like any other decision.
 *
 * - The act key is `github-review:<repo>#<pr>:<review id>`, so a review seen again (after a
 *   restart) lands once.
 * - The channel is not a field of `RunActionRequest`, so a browser can't claim it: it travels as
 *   the fifth argument of `act` (`ActWithChannel`). Today's coordinator takes four and records
 *   `web`; see the P1-32 report for the one-line contract change that records `github_review`.
 * - A refused decision (not an approver, excluded, stale) is reported once and not retried; a
 *   transient failure is retried on the next poll.
 */

import { decisionFromGitHubReview, type GitHubReview } from "@agentrail/approvals";
import type { ApprovalChannel, Principal, RunActionRequest } from "@agentrail/contracts";
import type { reader as intakeReader } from "@agentrail/intake";
import { type Coordinator, gitChangeOf, type Result, type RunView } from "@agentrail/workflow";

/** `Coordinator.act` with the channel the decision arrived on, outside the browser's reach. */
export type ActWithChannel = (
  runId: string,
  action: RunActionRequest,
  actor: Principal,
  key: string,
  via: { channel: ApprovalChannel },
) => Promise<Result<void>>;

export type ReviewBridgeOptions = {
  get: ReturnType<typeof intakeReader>["get"];
  runs: { active(): Promise<string[]>; view(runId: string): Promise<RunView | null> };
  coordinator: Pick<Coordinator, "act">;
  /** GitHub login (lowercased) → factory principal. Default: `user:<login>`. */
  identities?: Record<string, Principal>;
  now?: () => number;
  onWarning(message: string): void;
};

/** The pull request the factory opened for a run, from its recorded effects. */
export function pullRequestOf(view: RunView): { number: number; url: string } | undefined {
  for (const effect of Object.values(view.effects)) {
    if (effect.effect !== "github.open_pull_request" || effect.status !== "succeeded") continue;
    const r = effect.result as { number?: unknown; url?: unknown } | undefined;
    if (typeof r?.number === "number" && typeof r.url === "string")
      return { number: r.number, url: r.url };
  }
  return undefined;
}

function parseReviews(data: unknown): GitHubReview[] {
  if (!Array.isArray(data)) throw Error("Invalid review list");
  return data.filter(
    (r): r is GitHubReview =>
      typeof r === "object" &&
      r !== null &&
      typeof r.id === "number" &&
      typeof r.state === "string",
  );
}

export function createReviewBridge(options: ReviewBridgeOptions) {
  const now = options.now ?? Date.now;
  const act: ActWithChannel = (...a) =>
    (options.coordinator as unknown as { act: ActWithChannel }).act(...a);
  /** Reviews decided or ignored, by act key. */
  const done = new Set<string>();
  /** ETag and reviews per first page, by PR. */
  const cache = new Map<string, { etag: string | null; reviews: GitHubReview[] }>();

  async function reviewsOf(slug: string, number: number): Promise<GitHubReview[]> {
    const first = `repos/${slug}/pulls/${number}/reviews?per_page=100`;
    const cached = cache.get(first);
    const response = await options.get(first, cached?.etag);
    let reviews: GitHubReview[];
    if (response.status === 304 && cached) reviews = cached.reviews;
    else {
      reviews = parseReviews(await response.json());
      let next = response.headers.get("link")?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
      for (let pages = 1; next && pages < 30; pages++) {
        const more = await options.get(next);
        reviews.push(...parseReviews(await more.json()));
        next = more.headers.get("link")?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
      }
      cache.set(first, { etag: response.headers.get("etag"), reviews });
    }
    return [...reviews].sort((a, b) => a.id - b.id);
  }

  async function pollRun(runId: string): Promise<number> {
    const view = await options.runs.view(runId);
    if (!view || view.current.kind !== "approval" || view.current.approvalId === undefined)
      return 0;
    const approval = view.approvals[view.current.approvalId];
    if (!approval || approval.status !== "open") return 0;
    const bound = approval.bindsTo.find((b) => view.artifacts[b.name]?.type === "git/change");
    const change = bound ? gitChangeOf(view, bound.hash) : undefined;
    const pull = pullRequestOf(view);
    if (!change || !pull) return 0;
    const slug = change.git.repo;
    let decided = 0;
    for (const review of await reviewsOf(slug, pull.number)) {
      const key = `github-review:${slug}#${pull.number}:${review.id}`;
      if (done.has(key)) continue;
      const mapped = decisionFromGitHubReview(review, {
        approvalId: approval.approvalId,
        bindsTo: approval.bindsTo,
        change: { headSha: change.git.headSha },
        ...(options.identities ? { identities: options.identities } : {}),
        receivedAt: now(),
      });
      if (mapped.kind === "ignored") {
        done.add(key);
        continue;
      }
      const d = mapped.decision;
      if (d.decision !== "approve" && d.decision !== "request_changes") {
        done.add(key);
        continue;
      }
      const result = await act(
        runId,
        {
          kind: "decide",
          approvalId: d.approvalId,
          decision: d.decision,
          bindsTo: d.bindsTo,
          ...(d.comment === undefined ? {} : { comment: d.comment }),
        },
        d.actor,
        key,
        { channel: "github_review" },
      );
      if (result.ok) {
        done.add(key);
        decided++;
        // The approval may be closed now; the next review belongs to a later poll.
        break;
      }
      if (result.error.code === "act_failed") continue;
      done.add(key);
      options.onWarning(
        `GitHub review ${review.id} by ${review.user?.login ?? "?"} on ${slug}#${pull.number} was not counted: ${result.error.message}`,
      );
    }
    return decided;
  }

  return {
    /** One pass over the active runs. Returns how many decisions were recorded. */
    async poll(): Promise<number> {
      let decided = 0;
      for (const runId of await options.runs.active()) {
        try {
          decided += await pollRun(runId);
        } catch (error) {
          options.onWarning(
            `Could not read GitHub reviews for run ${runId}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      return decided;
    },
  };
}
