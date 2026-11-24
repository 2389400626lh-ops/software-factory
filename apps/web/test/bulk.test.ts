import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { allGatesPass, type BulkRow, checkBulkApprove } from "../src/model/bulk.ts";
import type { RiskTier, RunState } from "../src/model/types.ts";

const me = { id: "u_a", kind: "user" as const };

const row = (over: Partial<BulkRow> = {}): BulkRow => ({
  id: "r_1",
  template: { name: "dev.issue-to-pr", version: 7 },
  risk: "low",
  state: "awaiting_approval",
  gates: { passed: 7, total: 7, advisoryFindings: 0, failing: 0 },
  requesterId: "u_req",
  startedById: "u_req",
  lastPusherId: "agent",
  eligibleApproverIds: ["u_a", "u_b"],
  ...over,
});

describe("bulk approve guard", () => {
  it("allows rows from one template, low tier, all gates passing", () => {
    expect(checkBulkApprove([row(), row({ id: "r_2" })], me)).toEqual({
      ok: true,
      ids: ["r_1", "r_2"],
    });
  });

  it("refuses an empty selection", () => {
    expect(checkBulkApprove([], me).ok).toBe(false);
  });

  it("refuses mixed templates, including another version of the same template", () => {
    const r = checkBulkApprove(
      [row(), row({ id: "r_2", template: { name: "dev.issue-to-pr", version: 6 } })],
      me,
    );
    expect(r.ok).toBe(false);
  });

  it("refuses medium and high tiers", () => {
    const r = checkBulkApprove([row(), row({ id: "r_2", risk: "medium" })], me);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.rowProblems.r_2?.[0]).toMatch(/medium/);
  });

  it("refuses rows with a failing, pending or advisory-flagged gate", () => {
    for (const gates of [
      { passed: 6, total: 7, advisoryFindings: 0, failing: 1 },
      { passed: 5, total: 7, advisoryFindings: 0, failing: 0 },
      { passed: 7, total: 7, advisoryFindings: 1, failing: 0 },
      { passed: 0, total: 0, advisoryFindings: 0, failing: 0 },
    ]) {
      expect(checkBulkApprove([row({ gates })], me).ok).toBe(false);
    }
  });

  it("refuses the requester's own runs and runs the person can't approve", () => {
    expect(checkBulkApprove([row({ requesterId: "u_a" })], me).ok).toBe(false);
    expect(checkBulkApprove([row({ eligibleApproverIds: ["u_b"] })], me).ok).toBe(false);
  });

  it("property: when it allows, every row is low, same template, all gates passing and awaiting approval", () => {
    const arbRow = fc.record({
      id: fc.uuid(),
      template: fc.record({
        name: fc.constantFrom("dev.issue-to-pr", "pm.spec"),
        version: fc.constantFrom(6, 7),
      }),
      risk: fc.constantFrom<RiskTier>("low", "medium", "high"),
      state: fc.constantFrom<RunState>("awaiting_approval", "running", "blocked"),
      gates: fc
        .record({
          total: fc.integer({ min: 0, max: 8 }),
          failing: fc.integer({ min: 0, max: 2 }),
          advisoryFindings: fc.integer({ min: 0, max: 1 }),
        })
        .chain((g) => fc.integer({ min: 0, max: g.total }).map((passed) => ({ ...g, passed }))),
      requesterId: fc.constantFrom("u_req", "u_a"),
      startedById: fc.constantFrom("u_req", "u_a"),
      lastPusherId: fc.constant("agent"),
      eligibleApproverIds: fc.constantFrom(["u_a"], ["u_b"]),
    });
    fc.assert(
      fc.property(fc.array(arbRow, { minLength: 1, maxLength: 5 }), (rows) => {
        const r = checkBulkApprove(rows, me);
        if (!r.ok) return;
        const first = rows[0];
        for (const x of rows) {
          expect(x.risk).toBe("low");
          expect(x.state).toBe("awaiting_approval");
          expect(allGatesPass(x.gates)).toBe(true);
          expect(`${x.template.name}@${x.template.version}`).toBe(
            `${first?.template.name}@${first?.template.version}`,
          );
          expect(x.requesterId).not.toBe("u_a");
        }
      }),
    );
  });
});
