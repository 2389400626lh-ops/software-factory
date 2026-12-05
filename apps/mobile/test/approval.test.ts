import { describe, expect, it } from "vitest";
import {
  createDiffViewTracker,
  evaluateMobileApproval,
  type MobileApprovalInput,
} from "../src/model/approval.ts";

const firstHash = "a".repeat(64);
const secondHash = "b".repeat(64);

function input(
  riskTier?: MobileApprovalInput["run"]["riskTier"],
  viewArtifact = false,
  hash = firstHash,
): MobileApprovalInput {
  return {
    run: { id: "r_demo", ...(riskTier === undefined ? {} : { riskTier }) },
    ask: {
      approvalId: "a_review",
      policy: "review",
      approving: [{ name: "change", type: "git/change", hash }],
      quorum: { required: 1, received: 0 },
      friction: { channels: ["web", "mobile_push"], viewArtifact, reason: false },
    },
    approval: {
      approvalId: "a_review",
      stage: { id: "review", attempt: 1 },
      policy: "review",
      bindsTo: [{ name: "change", hash }],
      status: "open",
      quorum: [{ group: "reviewers", required: 1, approvals: 0, eligible: [] }],
      excluded: [],
      decisions: [],
      viewer: { canDecide: true },
    },
    serverOrigin: "https://factory.example",
    workspaceId: "ws-team",
    deviceSessionId: "session-1",
    diffViews: createDiffViewTracker(),
  };
}

describe("mobile approval", () => {
  it("offers one-tap approval when the low-risk read model permits it", () => {
    expect(evaluateMobileApproval(input("low"))).toMatchObject({
      mode: "approve_ready",
      canApprove: true,
      canReject: true,
      canRequestChanges: true,
    });
  });

  it("requires viewing the exact approval and artifact pair before approving", () => {
    const review = input("medium", true);
    expect(evaluateMobileApproval(review)).toMatchObject({
      mode: "require_diff",
      canApprove: false,
      canReject: true,
      canRequestChanges: true,
    });
    review.diffViews.markViewed("another-approval", firstHash);
    review.diffViews.markViewed("a_review", secondHash);
    expect(evaluateMobileApproval(review).canApprove).toBe(false);
    review.diffViews.markViewed("a_review", firstHash);
    expect(evaluateMobileApproval(review).canApprove).toBe(true);
  });

  it("uses the server's view requirement even on a low-risk run", () => {
    expect(evaluateMobileApproval(input("low", true)).mode).toBe("require_diff");
  });

  it("clears prior views when a revision changes, even if the old hash returns", () => {
    const first = input("medium", true);
    evaluateMobileApproval(first);
    first.diffViews.markViewed("a_review", firstHash);
    const revised = { ...input("medium", true, secondHash), diffViews: first.diffViews };
    expect(evaluateMobileApproval(revised).mode).toBe("require_diff");
    expect(first.diffViews.hasViewed("a_review", firstHash)).toBe(false);
    expect(evaluateMobileApproval(first).mode).toBe("require_diff");
  });

  it("clears views and marks the decision stale after a stale-binding response", () => {
    const review = input("medium", true);
    evaluateMobileApproval(review);
    review.diffViews.markViewed("a_review", firstHash);
    expect(evaluateMobileApproval({ ...review, refusal: "stale_binding" })).toMatchObject({
      mode: "stale",
      canApprove: false,
      canReject: false,
      canRequestChanges: false,
    });
    expect(evaluateMobileApproval(review).mode).toBe("require_diff");
  });

  it("marks a mismatch between the inbox and current approval bindings stale", () => {
    const review = input("low");
    const revised = input("low", false, secondHash);
    expect(evaluateMobileApproval({ ...review, approval: revised.approval }).mode).toBe("stale");
  });

  it("clears views when the workspace or device session changes", () => {
    const review = input("medium", true);
    evaluateMobileApproval(review);
    review.diffViews.markViewed("a_review", firstHash);
    const otherWorkspace = { ...review, workspaceId: "ws-other" };
    expect(evaluateMobileApproval(otherWorkspace).mode).toBe("require_diff");
    review.diffViews.markViewed("a_review", firstHash);
    expect(evaluateMobileApproval({ ...otherWorkspace, deviceSessionId: "session-2" }).mode).toBe(
      "require_diff",
    );
  });

  for (const tier of ["high", undefined] as const) {
    it(`forces ${tier ?? "unclassified"} reviews to the unclaimed web route`, () => {
      expect(evaluateMobileApproval(input(tier))).toMatchObject({
        mode: "web_only",
        canApprove: false,
        canReject: false,
        canRequestChanges: false,
        webHandoffUrl: "https://factory.example/web/workspaces/ws-team/runs/r_demo",
      });
    });
  }

  it("forces web handoff when the policy excludes mobile_push", () => {
    const review = input("low");
    review.ask.friction.channels = ["web", "github_review"];
    expect(evaluateMobileApproval(review)).toMatchObject({
      mode: "web_only",
      canApprove: false,
      canReject: false,
      canRequestChanges: false,
      webHandoffUrl: "https://factory.example/web/workspaces/ws-team/runs/r_demo",
    });
  });

  it("respects the server's separation-of-duties refusal", () => {
    const review = input("low");
    review.approval.viewer = { canDecide: false, refusal: "separation_of_duties" };
    expect(evaluateMobileApproval(review)).toMatchObject({
      mode: "not_eligible",
      canApprove: false,
      canReject: false,
      canRequestChanges: false,
      reason: expect.stringMatching(/separation of duties/i),
    });
  });

  it("only enables the decisions offered by the current policy", () => {
    const review = input("low");
    review.approval.rules = { decisions: ["reject"] };
    expect(evaluateMobileApproval(review)).toMatchObject({
      canApprove: false,
      canReject: true,
      canRequestChanges: false,
    });
  });
});
