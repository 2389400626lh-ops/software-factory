import type { ApprovalOpenInput } from "@agentrail/workflow";
import { expect, it } from "vitest";
import { approvalPolicies, openedState } from "../../src/index.ts";

const change = { name: "change", hash: `sha256:${"1".repeat(64)}` };
const person = (id: string) => ({ kind: "user" as const, id });
const request: ApprovalOpenInput = {
  runId: "r_policy",
  stage: { id: "review", attempt: 1 },
  approvalId: "review-one",
  policyName: "review",
  policy: {
    binds_to: "change",
    approvers: { static: ["user:service-account", "user:reviewer"] },
    exclude: ["agent", "last_pusher"],
    require: { reason: true },
  },
  bindsTo: [change],
  resolverInputs: { owner: person("owner") },
  now: 1000,
  parties: {
    requester: person("requester"),
    initiator: person("requester"),
    agent: { kind: "bot", id: "service-account" },
    lastPusher: { kind: "bot", id: "service-account" },
  },
};

// ID-01: inspect the eligible roster for the identities produced by up's user-token mode.
it.skip("keeps the credential holder acting as the factory out of the human review roster", () => {
  const result = approvalPolicies().open(request);
  if (!result.ok) throw Error(result.error.message);
  expect(result.value.quorum.flatMap((q) => q.eligible).map((p) => p.id)).toEqual(["reviewer"]);
});

// APR-04: a reason required by policy must survive even a fresh open/decide cycle.
it.skip("requires the configured written reason from an eligible reviewer", () => {
  const policies = approvalPolicies();
  const opened = policies.open(request);
  if (!opened.ok) throw Error(opened.error.message);
  const verdict = policies.decide(
    openedState(request.approvalId, request.bindsTo, opened.value),
    {
      approvalId: request.approvalId,
      bindsTo: request.bindsTo,
      actor: person("reviewer"),
      channel: "web",
      decision: "approve",
      at: 1001,
    },
    request.parties,
  );
  expect(verdict).toMatchObject({ accepted: false, code: "comment_required" });
});
