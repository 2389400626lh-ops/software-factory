import type { ReviewAssignment } from "@agentrail/workflow";
import { expect, it } from "vitest";
import { type ReviewSandbox, runReviewPreview } from "../src/review-preview.ts";

const sha = "a".repeat(40);
const assignment: ReviewAssignment = {
  reviewId: "rv_test",
  runId: "run_test",
  stage: { id: "edit", attempt: 1 },
  claimId: "one",
  lease: {
    leaseId: "run_test:edit:1:g1e1",
    fence: { stream: "review:rv_test", holder: "worker", epoch: 1, generation: 1 },
    expiresAt: 500,
    ttlMs: 500,
    heartbeatMs: 100,
    remainingMs: 500,
  },
  target: { artifactHash: `sha256:${"0".repeat(64)}`, headSha: sha },
  repo: "team/test",
  runner: {
    environment: { image: "test-image" },
    preview: { port: 8080, command: "test-app", ready_path: "/ready" },
  },
  fetch: { id: "test-session", remoteUrl: "https://proxy.example.test/review", expiresAt: 500 },
};
it("verifies the detached head, mounts only the checkout and scratch, and withdraws ingress before destruction", async () => {
  const seen: string[] = [];
  const stop = new AbortController();
  const box: ReviewSandbox = {
    fetchDetached: async (remote, headSha) => {
      expect(remote).toBe(assignment.fetch.remoteUrl);
      return { checkout: "private", headSha };
    },
    mount: async (opts) => {
      expect(opts).toMatchObject({
        checkout: "private",
        readOnly: true,
        scratch: ["build", "cache", "tmp"],
      });
      seen.push("mount");
    },
    setup: async () => {
      seen.push("setup");
    },
    start: async () => {
      seen.push("start");
    },
    ready: async (port, path) => {
      expect([port, path]).toEqual([8080, "/ready"]);
      seen.push("ready");
    },
    publish: async () => {
      seen.push("publish");
      stop.abort();
    },
    withdraw: async () => {
      seen.push("withdraw");
    },
    destroy: async () => {
      seen.push("destroy");
    },
  };
  await runReviewPreview(assignment, box, stop.signal);
  expect(seen).toEqual(["mount", "setup", "start", "ready", "publish", "withdraw", "destroy"]);
  seen.length = 0;
  await expect(
    runReviewPreview(
      assignment,
      { ...box, fetchDetached: async () => ({ checkout: "private", headSha: "b".repeat(40) }) },
      new AbortController().signal,
    ),
  ).rejects.toThrow("head");
  expect(seen).toEqual(["withdraw", "destroy"]);
});
