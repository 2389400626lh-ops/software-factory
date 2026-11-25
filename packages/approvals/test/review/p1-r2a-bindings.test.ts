import { expect, it } from "vitest";
import { decisionFromGitHubReview } from "../../src/github-review.ts";

// BIND-01: a forge review supplies provenance for the head only. It has no spec digest.
it.skip("leaves an approval that also binds a separate spec to a channel showing both artifacts", () => {
  const headSha = "c".repeat(40);
  const result = decisionFromGitHubReview(
    { id: 1, user: { login: "reviewer", type: "User" }, state: "APPROVED", commit_id: headSha },
    {
      approvalId: "compound-review",
      change: { headSha },
      receivedAt: 1000,
      bindsTo: [
        { name: "change", hash: `sha256:${"1".repeat(64)}` },
        { name: "spec", hash: `sha256:${"2".repeat(64)}` },
      ],
    },
  );
  expect(result.kind).toBe("ignored");
});
