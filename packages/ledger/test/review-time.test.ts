import { validate } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { insights, projectLedger } from "../src/index.ts";
import { hash, makeLog, startRun, status, userActor } from "./support.ts";

function reviewRun() {
  const { events, emit } = makeLog();
  const runId = "r_review";
  const { runStream } = startRun(emit, { run: runId });
  const bindsTo = [{ name: "plan", hash: hash(1) }];
  const request = (approvalId: string, at: number, stage = "review") =>
    emit(
      "approval.requested",
      runStream,
      {
        runId,
        approvalId,
        stage: { id: stage, attempt: 1 },
        policy: "code_owner",
        bindsTo,
        quorum: [{ group: "default", required: 1 }],
      },
      { at },
    );
  const decide = (approvalId: string, at: number, decision = "approve") =>
    emit(
      "approval.decided",
      runStream,
      {
        runId,
        approvalId,
        decision,
        bindsTo,
        channel: "web",
        comment: "Reviewed",
      },
      { at, actor: userActor },
    );
  function result() {
    status(emit, runStream, runId, "running", "succeeded");
    for (const event of events) expect(validate("Event", event).ok, event.type).toBe(true);
    const entries = projectLedger(events);
    expect(entries).toHaveLength(1);
    const entry = entries[0];
    expect(validate("LedgerEntry", entry).ok).toBe(true);
    expect(insights(entries).totals.time.humanReviewMs).toBe(entry?.time.humanReviewMs ?? null);
    return entry?.time.humanReviewMs;
  }
  return { request, decide, result, emit, runStream, runId, bindsTo };
}

describe("elapsed human approval time", () => {
  it("measures the request to the human vote", () => {
    const r = reviewRun();
    r.request("ap_one", 100);
    r.decide("ap_one", 275);
    expect(r.result()).toBe(175);
  });
  it("sums plan, revision and review windows and excludes time spent revising", () => {
    const r = reviewRun();
    r.request("ap_plan", 100, "plan");
    r.decide("ap_plan", 150, "request_changes");
    r.request("ap_plan", 300, "plan");
    r.decide("ap_plan", 400);
    r.request("ap_review", 700);
    r.decide("ap_review", 730);
    expect(r.result()).toBe(180);
  });
  it("counts time to the last quorum vote once and clamps backwards clocks", () => {
    const r = reviewRun();
    r.request("ap_plan", 100);
    r.decide("ap_plan", 50);
    expect(r.result()).toBe(0);
    const votes = reviewRun();
    votes.request("ap_plan", 100);
    votes.decide("ap_plan", 120);
    votes.decide("ap_plan", 150);
    expect(votes.result()).toBe(50);
  });
  it("excludes expired, automatic, unanswered and unmatched decisions", () => {
    const r = reviewRun();
    r.request("ap_auto", 100);
    r.emit("approval.auto_approved", r.runStream, {
      runId: r.runId,
      approvalId: "ap_auto",
      bindsTo: r.bindsTo,
      policy: "code_owner",
      stage: { id: "review", attempt: 1 },
      sampledForAudit: false,
    });
    r.request("ap_expired", 200);
    r.emit("approval.expired", r.runStream, {
      runId: r.runId,
      approvalId: "ap_expired",
      outcome: "expired",
    });
    r.request("ap_stale", 250);
    r.emit("approval.invalidated", r.runStream, {
      runId: r.runId,
      approvalId: "ap_stale",
      stale: r.bindsTo[0],
      cause: "new_artifact_version",
      currentHash: hash(2),
    });
    r.decide("ap_stale", 270);
    r.decide("ap_expired", 300);
    r.decide("ap_auto", 400);
    r.request("ap_open", 500);
    r.decide("ap_other", 600);
    expect(r.result()).toBeUndefined();
  });
});
