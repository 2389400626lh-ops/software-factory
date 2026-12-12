/**
 * P1-R2b review proofs for @agentrail/effectors (docs/reviews/p1-r2b-codex-gemini-code.md).
 *
 * The forge here is a small model of GitHub's rules, not a list of expected calls, so a fix may
 * make different requests. Two rules matter: GitHub refuses to merge a draft pull request, and it
 * answers 405 for every "can't merge right now" reason, lasting or not.
 */
import { createGitHubClient } from "@agentrail/github";
import type { EffectRequest } from "@agentrail/workflow";
import { describe, expect, it } from "vitest";
import { createEffectors } from "../../src/index.ts";

const slug = "example/widget";
const runId = "r_review";
const headSha = "a".repeat(40);
const mergeSha = "c".repeat(40);
const ref = `factory/${runId}/implement`;
const url = `https://github.example/${slug}/pull/8`;
const change = {
  name: "change",
  type: "git/change",
  hash: `sha256:${"d".repeat(64)}`,
  git: { repo: slug, ref: `refs/heads/${ref}`, baseRef: "main", baseSha: "b".repeat(40), headSha },
};
const approval = { approvalId: "ap_review", bindsTo: [{ name: change.name, hash: change.hash }] };
const workItem: EffectRequest["workItem"] = {
  id: "wi_review",
  title: "Fix the widget",
  source: { type: "github.issue_labeled", externalId: "#5" },
  requester: { kind: "user", id: "requester" },
  domain: "software",
  repo: slug,
  createdAt: "2026-11-25T12:00:00Z",
};

/** GitHub, as far as these effectors go. `mergeRefusal` is the 405 the next merge gets. */
function forge(options: { mergeRefusal?: string; moveBaseOnReady?: boolean } = {}) {
  let pull: { draft: boolean; merged: boolean; body: string } | undefined;
  let refusal = options.mergeRefusal;
  const json = (value: unknown, status = 200) => Response.json(value, { status });
  const client = createGitHubClient({
    baseUrl: "https://forge.example",
    tokenProvider: { getToken: async () => ({ ok: true, value: "test-token-review" }) },
    maxRetries: 0,
    fetch: async (target, init) => {
      const method = init.method ?? "GET";
      const body = init.body === undefined ? undefined : JSON.parse(String(init.body));
      const rest = pull && {
        number: 8,
        html_url: url,
        state: pull.merged ? "closed" : "open",
        draft: pull.draft,
        body: pull.body,
        base: { ref: "main" },
        user: { login: "factory[bot]" },
        head: { sha: headSha, ref, label: `example:${ref}`, repo: { full_name: slug } },
      };
      if (target.pathname === `/repos/${slug}/pulls` && method === "GET")
        return json(rest ? [rest] : []);
      if (target.pathname === `/repos/${slug}/pulls` && method === "POST") {
        pull = { draft: body.draft === true, merged: false, body: body.body };
        return json({ ...rest, number: 8, html_url: url, head: { sha: headSha, ref } }, 201);
      }
      if (target.pathname === `/repos/${slug}/pulls/8/merge` && method === "PUT") {
        if (!pull) return json({ message: "Not Found" }, 404);
        if (pull.draft) return json({ message: "Pull Request is still a draft" }, 405);
        if (refusal) {
          const message = refusal;
          refusal = undefined;
          return json({ message }, 405);
        }
        pull.merged = true;
        return json({ merged: true, sha: mergeSha, message: "Pull Request successfully merged" });
      }
      if (target.pathname === "/graphql" && pull) {
        const graph = {
          id: "PR_review",
          number: 8,
          url,
          headRefOid: headSha,
          baseRefName: "main",
          baseRefOid: options.moveBaseOnReady && !pull.draft ? "e".repeat(40) : change.git.baseSha,
          isDraft: pull.draft,
          merged: pull.merged,
          mergeCommit: pull.merged ? { oid: mergeSha } : null,
          mergeQueue: null,
          mergeQueueEntry: null,
          autoMergeRequest: null,
          state: pull.merged ? "MERGED" : "OPEN",
          mergeStateStatus: "CLEAN",
          reviewDecision: null,
          statusCheckRollup: null,
          potentialMergeCommit: null,
        };
        if (String(body.query).includes("markPullRequestReadyForReview")) {
          pull.draft = false;
          return json({
            data: { markPullRequestReadyForReview: { pullRequest: { ...graph, isDraft: false } } },
          });
        }
        return json({ data: { repository: { pullRequest: graph } } });
      }
      return json({ message: "Not Found" }, 404);
    },
  });
  const effectors = createEffectors({
    client,
    owner: "example",
    botLogin: "factory[bot]",
    runBaseUrl: "https://factory.example",
  });
  return (effect: string, stage: string, fields: Partial<EffectRequest> = {}) => {
    const effector = effectors.find((candidate) => candidate.name === effect);
    if (!effector) throw Error("Missing effector");
    return effector.apply(
      {
        runId,
        stage: { id: stage, attempt: 1 },
        effect,
        idempotencyKey: `${runId}:${stage}:1:${effect}`,
        change,
        workItem,
        params: {},
        ...fields,
      },
      new AbortController().signal,
    );
  };
}

describe("P1-R2b effectors", () => {
  it("EFF-01: the pull request the factory opens can be merged after its approval", async () => {
    const apply = forge();
    // A workflow can call merge directly after approval, without a separate ready stage.
    const opened = await apply("github.open_pull_request", "open_pr", { params: { draft: true } });
    expect(opened.ok).toBe(true);
    const merged = await apply("github.merge_pull_request", "merge", { approval });
    expect(merged).toMatchObject({ ok: true, result: { status: "merged", mergeSha } });
  });

  it("refuses a base change during the draft transition", async () => {
    const apply = forge({ moveBaseOnReady: true });
    await apply("github.open_pull_request", "open_pr", { params: { draft: true } });
    expect(await apply("github.merge_pull_request", "merge", { approval })).toMatchObject({
      ok: false,
      error: { code: "base_moved" },
    });
  });

  it("EFF-02: a merge GitHub refuses because the base branch just moved is retried", async () => {
    const apply = forge({
      mergeRefusal: "Base branch was modified. Review and try the merge again.",
    });
    await apply("github.open_pull_request", "open_pr");
    await apply("github.mark_ready", "ready");
    const first = await apply("github.merge_pull_request", "merge", { approval });
    // Got retryable: false. GitHub answers 405 with this message when another merge landed on the
    // base while it prepared this one; the same request succeeds a moment later.
    expect(first).toMatchObject({ ok: false, retryable: true });
    const second = await apply("github.merge_pull_request", "merge", { approval });
    expect(second).toMatchObject({ ok: true, result: { status: "merged" } });
  });
});
