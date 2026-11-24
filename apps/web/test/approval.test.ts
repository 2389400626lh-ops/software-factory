import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type ApprovalInput,
  bindingOf,
  checkApproval,
  exclusionFor,
  frictionFor,
  hardBlockers,
  latestDecisions,
  mandatoryGatesPass,
  quorumStatus,
  staleApprovers,
} from "../src/model/approval.ts";
import { approval, artifact, gatesFor, HASH, HASH2, people, policy, run } from "./helpers.ts";

const input = (over: Partial<ApprovalInput> = {}): ApprovalInput => ({
  user: { id: "u_a", kind: "user" },
  run: run(),
  seenHash: HASH,
  diffOpenedHashes: [],
  channel: "web",
  ...over,
});

const codes = (i: ApprovalInput) => {
  const c = checkApproval(i);
  return c.ok ? [] : c.blockers.map((b) => b.code);
};

describe("approval binding", () => {
  it("is current for the same hash", () => {
    expect(bindingOf(approval(), artifact())).toBe("current");
  });

  it("goes stale when the hash changes and the patch changes", () => {
    expect(bindingOf(approval(), artifact({ hash: HASH2, patchId: "p2" }))).toBe("stale");
  });

  it("carries over a clean rebase with the same patch-id", () => {
    expect(bindingOf(approval(), artifact({ hash: HASH2, patchId: "p1" }))).toBe("carried_over");
  });

  it("goes stale without a patch-id to compare", () => {
    expect(
      bindingOf(approval({ patchId: undefined }), artifact({ hash: HASH2, patchId: undefined })),
    ).toBe("stale");
  });

  it("property: any new hash with a different patch-id strikes the approval out", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1 }),
        fc.string({ minLength: 1 }),
        fc.string(),
        fc.string(),
        (h1, h2, p1, p2) => {
          fc.pre(h1 !== h2 && p1 !== p2);
          expect(bindingOf({ artifactHash: h1, patchId: p1 }, { hash: h2, patchId: p2 })).toBe(
            "stale",
          );
          expect(bindingOf({ artifactHash: h1, patchId: p1 }, { hash: h1, patchId: p2 })).toBe(
            "current",
          );
        },
      ),
    );
  });

  it("lists people whose approval went stale", () => {
    const approvals = [
      approval({ approverId: "u_a" }),
      approval({ id: "ap2", approverId: "u_b", artifactHash: HASH2, patchId: "p2" }),
    ];
    expect(staleApprovers(approvals, artifact({ hash: HASH2, patchId: "p2" }))).toEqual(["u_a"]);
  });
});

describe("separation of duties", () => {
  const r = run();
  const p = policy();
  it("excludes the requester, the run starter, the agent and the last pusher", () => {
    expect(exclusionFor({ id: "u_req", kind: "user" }, r, p)).toBe("requester");
    expect(
      exclusionFor({ id: "u_s", kind: "user" }, { ...r, requesterId: "x", startedById: "u_s" }, p),
    ).toBe("run_starter");
    expect(exclusionFor({ id: "agent", kind: "agent" }, r, p)).toBe("agent");
    expect(exclusionFor({ id: "u_b", kind: "user" }, { ...r, lastPusherId: "u_b" }, p)).toBe(
      "last_pusher",
    );
    expect(exclusionFor({ id: "u_a", kind: "user" }, r, p)).toBeNull();
  });

  it("refuses the requester's approval of their own run even when eligible", () => {
    expect(codes(input({ user: { id: "u_req", kind: "user" } }))).toContain("excluded");
    expect(
      hardBlockers(checkApproval(input({ user: { id: "u_req", kind: "user" } }))),
    ).not.toHaveLength(0);
  });

  it("refuses people outside the approver group", () => {
    expect(codes(input({ user: { id: "u_z", kind: "user" } }))).toEqual(["not_eligible"]);
  });

  it("property: the requester can never approve, whatever else is true", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("low", "medium", "high" as const),
        fc.boolean(),
        fc.string(),
        (risk, opened, reason) => {
          const r2 = run({ risk });
          const check = checkApproval(
            input({
              user: { id: "u_req", kind: "user" },
              run: r2,
              diffOpenedHashes: opened ? [HASH] : [],
              reason,
            }),
          );
          expect(check.ok).toBe(false);
        },
      ),
    );
  });
});

describe("risk-tier friction", () => {
  it("low: one click", () => {
    expect(frictionFor("low").oneClick).toBe(true);
    expect(checkApproval(input()).ok).toBe(true);
  });

  it("medium: the diff of this exact version must have been opened", () => {
    const r = run({ risk: "medium" });
    expect(codes(input({ run: r }))).toEqual(["diff_not_opened"]);
    // Opening an older version's diff doesn't count
    expect(codes(input({ run: r, diffOpenedHashes: [HASH2] }))).toEqual(["diff_not_opened"]);
    expect(checkApproval(input({ run: r, diffOpenedHashes: [HASH] })).ok).toBe(true);
  });

  it("medium and high can't be approved from Slack", () => {
    expect(
      codes(input({ run: run({ risk: "medium" }), diffOpenedHashes: [HASH], channel: "slack" })),
    ).toEqual(["channel_not_allowed"]);
    expect(checkApproval(input({ channel: "slack" })).ok).toBe(true);
  });

  it("high: typed reason, diff opened, web only, and a second approver", () => {
    const r = run({ risk: "high" });
    expect(codes(input({ run: r, diffOpenedHashes: [HASH] }))).toEqual(["reason_required"]);
    expect(codes(input({ run: r, diffOpenedHashes: [HASH], reason: "too short" }))).toEqual([
      "reason_required",
    ]);
    expect(
      checkApproval(
        input({ run: r, diffOpenedHashes: [HASH], reason: "Checked the plan and the cost" }),
      ).ok,
    ).toBe(true);
    // One approval doesn't complete a high-risk quorum, even if the policy asks for one
    const q = quorumStatus(r, policy({ required: 1 }), [approval()], artifact(), people);
    expect(q).toMatchObject({ have: 1, need: 2, complete: false });
    const q2 = quorumStatus(
      r,
      policy({ required: 1 }),
      [approval(), approval({ id: "ap2", approverId: "u_b" })],
      artifact(),
      people,
    );
    expect(q2.complete).toBe(true);
  });

  it("refuses when the artifact changed under the person", () => {
    expect(codes(input({ seenHash: HASH2 }))).toContain("artifact_changed");
  });

  it("refuses when a mandatory gate hasn't passed on this version", () => {
    const r = run({ evidence: gatesFor(HASH, "fail") });
    expect(codes(input({ run: r }))).toContain("gates_not_passing");
    // Passing results for an older version don't count
    const r2 = run({ artifact: artifact({ hash: HASH2 }), evidence: gatesFor(HASH) });
    expect(mandatoryGatesPass(r2.evidence, HASH2)).toBe(false);
  });

  it("refuses a second approval of the same version by the same person", () => {
    expect(codes(input({ run: run({ approvals: [approval()] }) }))).toContain("already_approved");
    // ...but after a new version, approving again is the point
    const r = run({
      artifact: artifact({ hash: HASH2, patchId: "p2" }),
      evidence: gatesFor(HASH2),
      approvals: [approval()],
    });
    expect(checkApproval(input({ run: r, seenHash: HASH2 })).ok).toBe(true);
  });
});

describe("quorum", () => {
  it("doesn't count stale, excluded or ineligible approvals", () => {
    const a = artifact({ hash: HASH2, patchId: "p2" });
    const approvals = [
      approval({ approverId: "u_a" }), // stale: old hash and patch
      approval({ id: "ap2", approverId: "u_req", artifactHash: HASH2, patchId: "p2" }), // requester
      approval({ id: "ap3", approverId: "u_z", artifactHash: HASH2, patchId: "p2" }), // not eligible
    ];
    expect(quorumStatus(run({ artifact: a }), policy(), approvals, a, people).have).toBe(0);
  });

  it("uses each person's latest decision", () => {
    const approvals = [
      approval({ at: 1 }),
      approval({ id: "ap2", decision: "request_changes", at: 2 }),
    ];
    expect(latestDecisions(approvals)).toHaveLength(1);
    expect(quorumStatus(run(), policy(), approvals, artifact(), people).have).toBe(0);
  });
});
