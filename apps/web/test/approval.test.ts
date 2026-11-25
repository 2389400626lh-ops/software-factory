import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type ApprovalInput,
  bindingOf,
  carriesOver,
  checkApproval,
  exclusionFor,
  explainBinding,
  frictionFor,
  hardBlockers,
  latestDecisions,
  mandatoryGatesPass,
  nextArtifact,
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

describe("approval binding (§5.5 Rebases and approvals: the server's rule)", () => {
  const v1 = artifact({ hash: HASH, patchId: "p1", version: 1 });
  const rebased = (clean: boolean, patchId = "p1") =>
    nextArtifact(
      v1,
      artifact({ hash: HASH2, patchId, version: 2, rebase: { fromHash: HASH, clean } }),
    );

  it("is current for the same hash", () => {
    expect(bindingOf(approval(), artifact())).toBe("current");
  });

  it("carries over a rebase that applied cleanly and kept the patch-id", () => {
    const v2 = rebased(true);
    expect(v2.carriedFrom).toEqual([HASH]);
    expect(bindingOf(approval(), v2)).toBe("carried_over");
    expect(explainBinding(approval(), v2)).toMatch(/applied cleanly/);
  });

  it("goes stale when the rebase needed conflict resolution, even with the same patch-id", () => {
    const v2 = rebased(false, "p1");
    expect(v2.carriedFrom).toBeUndefined();
    expect(bindingOf(approval(), v2)).toBe("stale");
    expect(explainBinding(approval(), v2)).toMatch(/didn't apply cleanly/);
  });

  it("goes stale when a clean rebase changed the patch-id", () => {
    const v2 = rebased(true, "p2");
    expect(bindingOf(approval(), v2)).toBe("stale");
    expect(explainBinding(approval(), v2)).toMatch(/patch-id changed/);
  });

  it("goes stale on a matching patch-id that isn't a rebase (the old UI rule carried it over)", () => {
    const v2 = nextArtifact(v1, artifact({ hash: HASH2, patchId: "p1", version: 2 }));
    expect(bindingOf(approval(), v2)).toBe("stale");
  });

  it("goes stale without a patch-id to compare", () => {
    const v2 = nextArtifact(
      artifact({ patchId: undefined }),
      artifact({
        hash: HASH2,
        patchId: undefined,
        version: 2,
        rebase: { fromHash: HASH, clean: true },
      }),
    );
    expect(bindingOf(approval(), v2)).toBe("stale");
  });

  it("chains through several clean rebases, and a dirty one breaks the chain", () => {
    const HASH3 = `sha256:${"c".repeat(64)}`;
    const v2 = rebased(true);
    const v3 = nextArtifact(
      v2,
      artifact({
        hash: HASH3,
        patchId: "p1",
        version: 3,
        rebase: { fromHash: HASH2, clean: true },
      }),
    );
    expect(v3.carriedFrom).toEqual([HASH, HASH2]);
    expect(bindingOf(approval(), v3)).toBe("carried_over");
    const v3dirty = nextArtifact(
      v2,
      artifact({
        hash: HASH3,
        patchId: "p1",
        version: 3,
        rebase: { fromHash: HASH2, clean: false },
      }),
    );
    expect(bindingOf(approval(), v3dirty)).toBe("stale");
  });

  it("property: carry-over needs a clean rebase of the previous hash with the same patch-id", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1 }),
        fc.string({ minLength: 1 }),
        fc.option(fc.string({ minLength: 1 }), { nil: undefined }),
        fc.option(fc.string({ minLength: 1 }), { nil: undefined }),
        fc.option(fc.boolean(), { nil: undefined }),
        (h1, h2, p1, p2, clean) => {
          fc.pre(h1 !== h2);
          const prev = { type: "git/pull_request", hash: h1, patchId: p1, version: 1 };
          const next = nextArtifact(prev, {
            type: "git/pull_request",
            hash: h2,
            patchId: p2,
            version: 2,
            ...(clean === undefined ? {} : { rebase: { fromHash: h1, clean } }),
          });
          const expected =
            clean === true && p1 !== undefined && p1 === p2 ? "carried_over" : "stale";
          expect(bindingOf({ artifactHash: h1 }, next)).toBe(expected);
          expect(carriesOver(prev, next)).toBe(expected === "carried_over");
          expect(bindingOf({ artifactHash: h2 }, next)).toBe("current");
        },
      ),
    );
  });

  it("lists people whose approval went stale", () => {
    const approvals = [
      approval({ approverId: "u_a" }),
      approval({ id: "ap2", approverId: "u_b", artifactHash: HASH2 }),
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
      approval({ id: "ap2", approverId: "u_req", artifactHash: HASH2 }), // requester
      approval({ id: "ap3", approverId: "u_z", artifactHash: HASH2 }), // not eligible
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
