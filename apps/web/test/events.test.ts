import { describe, expect, it } from "vitest";
import { bindingOf, quorumStatus } from "../src/model/approval.ts";
import { applyRunEvent, type RunEvent, short, summarizeGates } from "../src/model/events.ts";
import { boardColumnOf, semanticOfGate, semanticOfRun } from "../src/model/states.ts";
import { approval, artifact, gatesFor, HASH, HASH2, NOW, people, policy, run } from "./helpers.ts";

const ctx = { people };
const fold = (events: RunEvent[], start = run()) =>
  events.reduce((r, e) => applyRunEvent(r, e, ctx), start);

describe("run event reducer", () => {
  it("a new artifact version strikes out approvals and re-runs every gate", () => {
    const start = run({ approvals: [approval()] });
    const next = fold(
      [
        {
          type: "artifact.version_created",
          runId: "r_1",
          at: NOW + 1,
          by: "agent",
          artifact: artifact({ hash: HASH2, patchId: "p2", version: 2 }),
        },
      ],
      start,
    );
    expect(next.state).toBe("verifying");
    expect(next.artifactHash).toBe(HASH2);
    expect(bindingOf(next.approvals[0] as never, next.artifact as never)).toBe("stale");
    expect(next.gates).toMatchObject({ passed: 0, total: 3 });
    // The old results are kept for the record, but don't count
    expect(next.evidence.filter((e) => e.artifactHash === HASH)).toHaveLength(3);
  });

  it("gates finishing on the new version bring the run back to awaiting approval", () => {
    const v2 = artifact({ hash: HASH2, patchId: "p2", version: 2 });
    const events: RunEvent[] = [
      { type: "artifact.version_created", runId: "r_1", at: NOW + 1, by: "agent", artifact: v2 },
      ...gatesFor(HASH2).map((card, i) => ({
        type: "gate.result" as const,
        runId: "r_1",
        at: NOW + 2 + i,
        card,
      })),
    ];
    const next = fold(events);
    expect(next.state).toBe("awaiting_approval");
    expect(next.gates).toEqual({ passed: 3, total: 3, advisoryFindings: 0, failing: 0 });
  });

  it("a failing mandatory gate sends the run back to the agent", () => {
    const v2 = artifact({ hash: HASH2, patchId: "p2", version: 2 });
    const next = fold([
      { type: "artifact.version_created", runId: "r_1", at: NOW + 1, by: "agent", artifact: v2 },
      ...gatesFor(HASH2, "fail").map((card, i) => ({
        type: "gate.result" as const,
        runId: "r_1",
        at: NOW + 2 + i,
        card,
      })),
    ]);
    expect(next.state).toBe("running");
    expect(next.gates.failing).toBe(1);
  });

  it("approval to quorum moves the run to approved; request_changes and reject don't", () => {
    const approved = fold([
      { type: "approval.recorded", runId: "r_1", at: NOW, approval: approval() },
    ]);
    expect(approved.state).toBe("approved");
    const changes = fold([
      {
        type: "approval.recorded",
        runId: "r_1",
        at: NOW,
        approval: approval({ decision: "request_changes" }),
      },
    ]);
    expect(changes.state).toBe("running");
    const rejected = fold([
      {
        type: "approval.recorded",
        runId: "r_1",
        at: NOW,
        approval: approval({ decision: "reject" }),
      },
    ]);
    expect(rejected.state).toBe("rejected");
  });

  it("high risk stays awaiting approval after one approval", () => {
    const high = run({ risk: "high", policy: policy({ required: 2 }) });
    const next = fold(
      [{ type: "approval.recorded", runId: "r_1", at: NOW, approval: approval() }],
      high,
    );
    expect(next.state).toBe("awaiting_approval");
    expect(
      quorumStatus(next, next.policy as never, next.approvals, next.artifact as never, people).have,
    ).toBe(1);
  });

  it("ignores events for other runs", () => {
    const start = run();
    expect(
      applyRunEvent(
        start,
        { type: "run.state_changed", runId: "other", at: NOW, state: "failed" },
        ctx,
      ),
    ).toBe(start);
  });

  it("answering a question resumes the run and clears the question", () => {
    const asked = run({
      state: "awaiting_input",
      question: { text: "?", askedAt: NOW, askedBy: "agent" },
    });
    const next = fold(
      [{ type: "question.answered", runId: "r_1", at: NOW, by: "u_a", answer: "Yes" }],
      asked,
    );
    expect(next.state).toBe("running");
    expect(next.question).toBeUndefined();
    expect(next.timeline.at(-1)?.detail).toBe("Yes");
  });
});

describe("gate summary and semantic states", () => {
  it("counts advisory findings apart from failures", () => {
    const evidence = gatesFor(HASH).map((e) =>
      e.gate === "ai_review" ? { ...e, findings: [{ severity: "low" as const, message: "x" }] } : e,
    );
    expect(summarizeGates(evidence, HASH)).toEqual({
      passed: 3,
      total: 3,
      advisoryFindings: 1,
      failing: 0,
    });
  });

  it("an advisory failure warns, a mandatory one fails", () => {
    expect(semanticOfGate("fail", "advisory")).toBe("waiting");
    expect(semanticOfGate("fail", "hard_mandatory")).toBe("fail");
    expect(semanticOfGate("error", "soft_mandatory")).toBe("fail");
    expect(semanticOfGate("waived", "soft_mandatory")).toBe("pass");
  });

  it("maps every run state onto a semantic state and a board column", () => {
    expect(semanticOfRun("awaiting_approval")).toBe("waiting");
    expect(semanticOfRun("blocked")).toBe("blocked");
    expect(semanticOfRun("succeeded")).toBe("pass");
    expect(boardColumnOf("awaiting_input")).toBe("needs_human");
    expect(boardColumnOf("rolled_back")).toBe("done");
  });

  it("shortens hashes the way the mockups do", () => {
    expect(short(`sha256:a3f9${"0".repeat(56)}0e1c`)).toBe("sha256:a3f9…0e1c");
  });
});
