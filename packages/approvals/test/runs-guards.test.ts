/**
 * The approval guards of Phase 0's run machine (packages/runs/src/machine.ts, `eligible` and the
 * `approve`, `reject` and `request_changes` cases), ported to approval policies. Phase 0's
 * fixture: requester and starter alice, agent bot, last pusher author, approvers bob and carol.
 */
import type { ApprovalPolicySpec } from "@agentrail/contracts";
import type { ApprovalParties } from "@agentrail/workflow";
import { describe, expect, it } from "vitest";
import { decideAll, decision, hash, policies, state, user } from "./fixture.ts";

const phase0: ApprovalParties = {
  requester: user("alice"),
  initiator: user("alice"),
  agent: user("bot"),
  lastPusher: user("author"),
};
const config = (over: Partial<ApprovalPolicySpec> = {}) =>
  state({ approvers: { static: ["user:bob", "user:carol"] }, ...over }, { parties: phase0 });
const verdict = (...args: Parameters<typeof policies.decide>) => {
  const v = policies.decide(...args);
  return v.accepted ? (v.closed ?? "accepted") : v.code;
};

describe("Phase 0 approval guards", () => {
  it("lets an approver approve and refuses the requester (runs.test: issue intake)", () => {
    expect(verdict(config(), decision("alice"), phase0)).toBe("excluded");
    expect(verdict(config(), decision("bob"), phase0)).toBe("satisfied");
  });

  it("refuses the agent, the last pusher and the run's starter even when listed", () => {
    const s = state(
      { approvers: { static: ["user:bot", "user:author", "user:starter", "user:bob"] } },
      { parties: { ...phase0, initiator: user("starter") } },
    );
    const p = { ...phase0, initiator: user("starter") };
    for (const id of ["bot", "author", "starter"])
      expect(verdict(s, decision(id), p)).toBe("excluded");
  });

  it("enforces requester exclusion even when the requester is a resolved approver", () => {
    for (const excludeRequester of [true, false]) {
      const p = { ...phase0, initiator: user("another") };
      const s = state(
        {
          approvers: { static: ["user:alice", "user:bob"] },
          exclude: excludeRequester
            ? ["requester", "run_initiator", "agent", "last_pusher"]
            : ["run_initiator", "agent", "last_pusher"],
        },
        { parties: p },
      );
      expect(verdict(s, decision("alice"), p)).toBe(excludeRequester ? "excluded" : "satisfied");
    }
  });

  it("refuses an actor not among the approvers", () => {
    expect(verdict(config(), decision("dee"), phase0)).toBe("not_eligible");
  });

  it("refuses an approval of another artifact hash", () => {
    const d = decision("bob", { bindsTo: [{ name: "change", hash: hash("f") }] });
    expect(verdict(config({ binds_to: "change" }), d, phase0)).toBe("stale_binding");
  });

  it("needs the quorum from distinct approvers and refuses a repeat", () => {
    const s = config({ count: 2 });
    const once = decideAll(s, [decision("bob")], phase0);
    expect(once.status).toBe("open");
    expect(verdict(once, decision("bob"), phase0)).toBe("already_decided");
    expect(verdict(once, decision("carol"), phase0)).toBe("satisfied");
  });

  it("lets the requester or an approver reject, and nobody else", () => {
    const reject = { decision: "reject" as const, comment: "not needed" };
    expect(verdict(config(), decision("alice", reject), phase0)).toBe("rejected");
    expect(verdict(config(), decision("carol", reject), phase0)).toBe("rejected");
    expect(verdict(config(), decision("dee", reject), phase0)).toBe("not_eligible");
    expect(verdict(config(), decision("bot", reject), phase0)).toBe("excluded");
  });

  it("lets only an approver request changes", () => {
    const changes = { decision: "request_changes" as const, comment: "rename it" };
    expect(verdict(config(), decision("bob", changes), phase0)).toBe("changes_requested");
    expect(verdict(config(), decision("alice", changes), phase0)).toBe("excluded");
    expect(verdict(config(), decision("dee", changes), phase0)).toBe("not_eligible");
  });
});
