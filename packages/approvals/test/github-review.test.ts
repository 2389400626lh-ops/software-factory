import type { Binding } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { decisionFromGitHubReview, type GitHubReview, openedState } from "../src/index.ts";
import { bindsTo as both, decideAll, NOW, opened, parties, policies } from "./fixture.ts";

const head = "a".repeat(40);
/** A GitHub review stands for the change alone (BIND-01), so the approval binds only that. */
const bindsTo: Binding[] = [both[0] as Binding];
const state = () => openedState("apr_1", bindsTo, opened());
const context = { approvalId: "apr_1", bindsTo, change: { headSha: head }, receivedAt: NOW };
const review = (over: Partial<GitHubReview> = {}): GitHubReview => ({
  id: 1,
  user: { login: "bob", type: "User" },
  state: "APPROVED",
  commit_id: head,
  body: "",
  submitted_at: new Date(NOW + 5_000).toISOString(),
  html_url: "https://github.example/o/r/pull/1#pullrequestreview-1",
  ...over,
});

describe("decisionFromGitHubReview", () => {
  it("maps an approval on the bound head to a github_review decision", () => {
    const mapped = decisionFromGitHubReview(review({ commit_id: head.toUpperCase() }), context);
    expect(mapped).toEqual({
      kind: "decision",
      decision: {
        approvalId: "apr_1",
        actor: { kind: "user", id: "bob" },
        decision: "approve",
        channel: "github_review",
        bindsTo,
        at: NOW + 5_000,
      },
    });
    if (mapped.kind !== "decision") throw Error("expected a decision");
    expect(decideAll(state(), [mapped.decision]).status).toBe("satisfied");
  });

  it("maps a changes request, keeping the body or pointing at the review", () => {
    const withBody = decisionFromGitHubReview(
      review({ state: "CHANGES_REQUESTED", body: "Rename it" }),
      context,
    );
    expect(withBody.kind === "decision" && withBody.decision).toMatchObject({
      decision: "request_changes",
      comment: "Rename it",
    });
    const lineOnly = decisionFromGitHubReview(
      review({ state: "CHANGES_REQUESTED", body: null }),
      context,
    );
    if (lineOnly.kind !== "decision") throw Error("expected a decision");
    expect(lineOnly.decision.comment).toContain("pullrequestreview-1");
    const verdict = policies.decide(state(), lineOnly.decision, parties);
    expect(verdict.accepted && verdict.closed).toBe("changes_requested");
  });

  it("ignores a review on an older commit, with the reason", () => {
    const mapped = decisionFromGitHubReview(review({ commit_id: "b".repeat(40) }), context);
    expect(mapped).toMatchObject({ kind: "ignored", reason: "stale_commit" });
    expect(mapped.kind === "ignored" && mapped.message).toContain(head);
    expect(decisionFromGitHubReview(review({ commit_id: null }), context)).toMatchObject({
      reason: "stale_commit",
    });
  });

  it("ignores comment-only, dismissed, pending, bot and authorless reviews", () => {
    const reason = (over: Partial<GitHubReview>) => {
      const m = decisionFromGitHubReview(review(over), context);
      return m.kind === "ignored" ? m.reason : "decision";
    };
    expect(reason({ state: "COMMENTED", body: "LGTM" })).toBe("comment_only");
    expect(reason({ state: "DISMISSED" })).toBe("dismissed");
    expect(reason({ state: "PENDING" })).toBe("pending");
    expect(reason({ state: "SOMETHING" })).toBe("unknown_state");
    expect(reason({ user: { login: "factory[bot]", type: "Bot" } })).toBe("bot");
    expect(reason({ user: null })).toBe("no_user");
  });

  it("maps logins through identities and falls back to the receive time", () => {
    const mapped = decisionFromGitHubReview(
      review({ user: { login: "Bob-GH" }, submitted_at: null }),
      {
        ...context,
        identities: { "bob-gh": { kind: "user", id: "bob" } },
      },
    );
    expect(mapped.kind === "decision" && [mapped.decision.actor, mapped.decision.at]).toEqual([
      { kind: "user", id: "bob" },
      NOW,
    ]);
  });

  it("ignores a review when the approval also binds an artifact GitHub doesn't show", () => {
    const mapped = decisionFromGitHubReview(review(), { ...context, bindsTo: both });
    expect(mapped).toMatchObject({ kind: "ignored", reason: "compound_binding" });
  });

  it("still goes through separation of duties: the requester's GitHub approval is refused", () => {
    const mapped = decisionFromGitHubReview(review({ user: { login: "alice" } }), context);
    if (mapped.kind !== "decision") throw Error("expected a decision");
    expect(policies.decide(state(), mapped.decision, parties)).toMatchObject({ code: "excluded" });
  });
});
