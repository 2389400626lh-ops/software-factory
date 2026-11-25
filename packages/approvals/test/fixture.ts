import type { ApprovalPolicySpec, Binding, Principal } from "@agentrail/contracts";
import type { ApprovalDecisionInput, ApprovalParties, ApprovalState } from "@agentrail/workflow";
import {
  type ApprovalOpenRequest,
  approvalPolicies,
  type DetailedApprovalOpened,
  openedState,
} from "../src/index.ts";

export const hash = (c: string) => `sha256:${c.repeat(64)}`;
export const user = (id: string): Principal => ({ kind: "user", id });
export const bot: Principal = { kind: "bot", id: "factory-bot" };
export const bindsTo: Binding[] = [
  { name: "change", hash: hash("a") },
  { name: "evidence", hash: hash("b") },
];
export const parties: ApprovalParties = {
  requester: user("alice"),
  initiator: user("alice"),
  agent: bot,
  lastPusher: bot,
};
export const NOW = 1_800_000_000_000;

export function input(
  policy: Partial<ApprovalPolicySpec> = {},
  over: Partial<ApprovalOpenRequest> = {},
): ApprovalOpenRequest {
  return {
    runId: "run_1",
    stage: { id: "review", attempt: 1 },
    approvalId: "apr_1",
    policyName: "review",
    policy: {
      binds_to: ["change", "evidence"],
      ...(policy.quorum ? {} : { approvers: { static: ["user:bob", "user:carol"] } }),
      ...policy,
    },
    bindsTo,
    parties,
    resolverInputs: { owner: user("owner") },
    now: NOW,
    ...over,
  };
}

export const policies = approvalPolicies();

export function opened(
  policy: Partial<ApprovalPolicySpec> = {},
  over: Partial<ApprovalOpenRequest> = {},
): DetailedApprovalOpened {
  const result = policies.open(input(policy, over));
  if (!result.ok) throw Error(`open failed: ${result.error.message}`);
  return result.value;
}

export function state(
  policy: Partial<ApprovalPolicySpec> = {},
  over: Partial<ApprovalOpenRequest> = {},
): ApprovalState {
  return openedState("apr_1", bindsTo, opened(policy, over));
}

export function decision(
  actor: string | Principal,
  over: Partial<ApprovalDecisionInput> = {},
): ApprovalDecisionInput {
  return {
    approvalId: "apr_1",
    actor: typeof actor === "string" ? user(actor) : actor,
    decision: "approve",
    channel: "web",
    bindsTo,
    at: NOW + 1_000,
    ...over,
  };
}

/** Applies decisions in order, failing the test on a refusal. */
export function decideAll(
  start: ApprovalState,
  inputs: ApprovalDecisionInput[],
  p: ApprovalParties = parties,
): ApprovalState {
  let s = start;
  for (const d of inputs) {
    const verdict = policies.decide(s, d, p);
    if (!verdict.accepted) throw Error(`refused ${d.actor.id}: ${verdict.code} ${verdict.message}`);
    s = verdict.state;
  }
  return s;
}
