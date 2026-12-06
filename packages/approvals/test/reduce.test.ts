import type { Actor, ApprovalPolicySpec } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { type ApprovalEvent, reduceApproval } from "../src/index.ts";
import {
  bindsTo,
  bot,
  decideAll,
  decision,
  hash,
  NOW,
  parties,
  policies,
  user,
} from "./fixture.ts";

const sys: Actor = { kind: "system", component: "coordinator" };
const iso = (ms: number) => new Date(ms).toISOString();
let seq = 0;
function ev<T extends ApprovalEvent["type"]>(
  type: T,
  payload: Extract<ApprovalEvent, { type: T }>["payload"],
  actor: Actor = sys,
  at = NOW + ++seq * 1_000,
) {
  return { type, payload, actor, occurredAt: iso(at) } as ApprovalEvent;
}
const base = { runId: "run_1", approvalId: "apr_1" };
const requested = (over: object = {}) =>
  ev("approval.requested", {
    ...base,
    stage: { id: "review", attempt: 1 },
    policy: "review",
    bindsTo,
    quorum: [{ group: "approvers", required: 2, eligible: [user("bob"), user("carol")] }],
    excluded: [user("alice"), bot],
    ...over,
  });
const decided = (
  id: string,
  decision: "approve" | "reject" | "request_changes",
  comment?: string,
) =>
  ev(
    "approval.decided",
    {
      ...base,
      decision,
      bindsTo,
      channel: "web",
      group: "approvers",
      ...(comment ? { comment } : {}),
    },
    { kind: "user", id },
  );

describe("reduceApproval", () => {
  it("returns null before the approval is requested and skips other events", () => {
    expect(reduceApproval([])).toBeNull();
    expect(reduceApproval([decided("bob", "approve")])).toBeNull();
    expect(
      reduceApproval([{ type: "run.created", payload: {}, actor: sys, occurredAt: iso(NOW) }]),
    ).toBeNull();
  });

  it("folds requested, decided and satisfied", () => {
    const s = reduceApproval([
      requested({ expiresAt: iso(NOW + 60_000) }),
      decided("bob", "approve"),
      decided("carol", "approve"),
      ev("approval.satisfied", { ...base, bindsTo }),
    ]);
    expect(s?.status).toBe("satisfied");
    expect(s?.opened.expiresAt).toBe(NOW + 60_000);
    expect(s?.decisions.map((d) => [d.actor.id, d.decision, d.group])).toEqual([
      ["bob", "approve", "approvers"],
      ["carol", "approve", "approvers"],
    ]);
  });

  it("closes on request_changes and reject, and stops counting after", () => {
    const changes = reduceApproval([
      requested(),
      decided("bob", "request_changes", "fix"),
      decided("carol", "approve"),
    ]);
    expect(changes?.status).toBe("changes_requested");
    expect(changes?.decisions).toHaveLength(1);
    expect(reduceApproval([requested(), decided("bob", "reject", "no")])?.status).toBe("rejected");
  });

  it("folds auto-approval, invalidation, expiry, carry-over, escalation and reminders", () => {
    const auto = ev("approval.auto_approved", {
      ...base,
      stage: { id: "review", attempt: 1 },
      policy: "review",
      bindsTo,
      sampledForAudit: false,
    });
    expect(
      reduceApproval([requested(), auto, ev("approval.satisfied", { ...base, bindsTo })])?.status,
    ).toBe("open");
    const stale = { name: "change", hash: hash("a") };
    const invalidated = ev("approval.invalidated", {
      ...base,
      cause: "new_artifact_version",
      stale,
      currentHash: hash("c"),
    });
    expect(reduceApproval([requested(), invalidated])?.status).toBe("invalidated");
    expect(
      reduceApproval([requested(), ev("approval.expired", { ...base, outcome: "expired" })])
        ?.status,
    ).toBe("expired");
    expect(
      reduceApproval([requested(), ev("approval.expired", { ...base, outcome: "rejected" })])
        ?.status,
    ).toBe("rejected");
    const to = { name: "change", hash: hash("d") };
    const carried = reduceApproval([
      requested(),
      decided("bob", "approve"),
      ev("approval.carried_over", { ...base, from: stale, to, patchId: "f".repeat(40) }),
      ev("approval.reminder_sent", { ...base, to: [user("carol")] }),
      ev("approval.escalated", { ...base, to: [user("erin"), user("alice")] }),
    ]);
    expect(carried?.status).toBe("open");
    expect(carried?.bindsTo).toEqual([to, bindsTo[1]]);
    expect(carried?.decisions).toHaveLength(1);
    // Escalation adds erin, never the excluded requester.
    expect(carried?.opened.quorum[0]?.eligible).toEqual([user("bob"), user("carol"), user("erin")]);
  });

  it("ignores events for other approvals", () => {
    const other = ev("approval.satisfied", { ...base, approvalId: "apr_2", bindsTo });
    expect(reduceApproval([requested(), other])?.status).toBe("open");
  });

  it("restores the policy's rules, so a replayed state decides like a fresh one", () => {
    const policy: ApprovalPolicySpec = {
      binds_to: ["change", "evidence"],
      approvers: { static: ["user:bob", "user:carol"] },
      count: 2,
      channels: ["web"],
      timeout: { expire_after: "1h" },
    };
    const open = policies.open({
      runId: "run_1",
      stage: { id: "review", attempt: 1 },
      approvalId: "apr_1",
      policyName: "review",
      policy,
      bindsTo,
      parties,
      resolverInputs: { owner: user("owner") },
      now: NOW,
    });
    if (!open.ok) throw Error(open.error.message);
    const { quorum, excluded, expiresAt } = open.value;
    const at = NOW;
    const replayed = reduceApproval(
      [requested({ quorum, excluded, expiresAt: iso(expiresAt ?? 0) })].map((e) => ({
        ...e,
        occurredAt: iso(at),
      })),
      { policy },
    );
    if (!replayed) throw Error("no state");
    expect(replayed.opened).toEqual({ ...open.value, notes: undefined, autoApprove: undefined });
    const fresh = decideAll(replayed, [decision("bob")]);
    expect(policies.decide(fresh, decision("carol", { channel: "slack" }), parties)).toMatchObject({
      accepted: false,
      code: "not_eligible",
    });
  });

  it("restores a required reason from the policy", () => {
    const policy: ApprovalPolicySpec = {
      binds_to: ["change", "evidence"],
      approvers: { static: ["user:bob", "user:carol"] },
      require: { reason: true },
    };
    const replayed = reduceApproval([requested()], { policy });
    if (!replayed) throw Error("no state");
    expect(policies.decide(replayed, decision("bob"), parties)).toMatchObject({
      accepted: false,
      code: "comment_required",
    });
  });
});

describe("escalation", () => {
  it("resolves escalate_to without the excluded parties or the factory's own account", () => {
    const r = policies.escalation({
      runId: "run_1",
      stage: { id: "review", attempt: 1 },
      approvalId: "apr_1",
      policyName: "review",
      policy: {
        binds_to: "change",
        approvers: { static: ["user:bob"] },
        timeout: {
          escalate_after: "1h",
          escalate_to: { static: ["user:alice", "user:dana", "user:factory-bot"] },
        },
      },
      bindsTo,
      parties,
      resolverInputs: { owner: user("owner") },
      now: NOW,
    });
    expect(r).toEqual({ ok: true, value: [user("dana")] });
  });
});
