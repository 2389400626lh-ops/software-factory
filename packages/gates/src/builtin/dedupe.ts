/**
 * builtin.dedupe: no other open run or pull request exists for the same work item (§5.5).
 *
 * The gate doesn't know where runs and pull requests live. It asks a lookup the caller
 * injects, which reads the run store and the forge.
 */
import type { CacheAwareEvaluator } from "../cache.ts";
import type { Change, GateFinding } from "../contract.ts";
import { failureFingerprint } from "../fingerprint.ts";
import { plural } from "../text.ts";

/** Another open run or pull request for the same work item. */
export type OpenWork = {
  kind: "run" | "pull_request";
  /** A run id such as "r_8f2c", or a pull request number such as "913". */
  id: string;
  title?: string;
  url?: string;
};

/**
 * Finds the open runs and pull requests for a work item. It must leave out the run this pass
 * belongs to: the gate context doesn't carry the run id, so the evaluator can't. (It does
 * leave out the change's own pull request.) Throwing makes the gate an `error`.
 */
export type DedupeLookup = (
  query: { workItemId: string; change: Change },
  signal: AbortSignal,
) => Promise<OpenWork[]>;

const label = (work: OpenWork) =>
  work.kind === "pull_request" ? `PR #${work.id.replace(/^#/, "")}` : `run ${work.id}`;

function isOwnPullRequest(work: OpenWork, change: Change): boolean {
  const own = change.pullRequest;
  if (!own || work.kind !== "pull_request") return false;
  return work.id.replace(/^#/, "") === String(own.number) || work.url === own.url;
}

export function createDedupeEvaluator(options: { lookup: DedupeLookup }): CacheAwareEvaluator {
  return {
    kinds: ["builtin.dedupe"],
    tier: "static",
    // The answer depends on what else is open right now, not on the change.
    cache: "never",
    async evaluate(ctx) {
      const workItem = ctx.change.workItem;
      if (!workItem) {
        return {
          result: "pass",
          summary: "No work item is linked, so there is nothing to compare",
        };
      }
      const found = await options.lookup(
        { workItemId: workItem.id, change: ctx.change },
        ctx.signal,
      );
      const seen = new Set<string>();
      const others = found.filter((work) => {
        if (isOwnPullRequest(work, ctx.change)) return false;
        const key = `${work.kind}:${work.id}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      if (others.length === 0) {
        return {
          result: "pass",
          summary: `No other open run or pull request for ${workItem.id}`,
          metrics: { duplicates: 0 },
        };
      }
      const findings: GateFinding[] = others.map((work) => ({
        severity: "medium",
        message: [`${label(work)} is open for the same work item`, work.title, work.url]
          .filter((part) => part !== undefined && part !== "")
          .join(" · "),
      }));
      return {
        result: "fail",
        summary: `${plural(others.length, "other open item")} for ${workItem.id}: ${others
          .map(label)
          .join(", ")}`,
        detail: findings.map((f) => f.message).join("\n"),
        findings,
        metrics: { duplicates: others.length },
        fingerprint: await failureFingerprint(
          ctx.gate.name,
          others.map((work) => `${work.kind}:${work.id}`),
        ),
      };
    },
  };
}
