/**
 * The run-action parser (`parseAction`): the wire shape of `RunActionRequest` as `api.ts` defines
 * it. Wave 4 (P2-40b): `guide` takes `live` (ADR-0020), and `retry` takes `overBudget` (ADR-0019).
 * The coordinator decides everything else: who may act, and what a message or a reason must say.
 */
import { describe, expect, it } from "vitest";
import { parseAction } from "../src/requests.ts";

describe("guide", () => {
  it("accepts live guidance as interrupt or next_turn, and guidance without live as before", () => {
    for (const body of [
      { kind: "guide", message: "Keep the public API." },
      { kind: "guide", message: "Keep the public API.", live: "interrupt" },
      { kind: "guide", message: "Keep the public API.", live: "next_turn" },
    ])
      expect(parseAction(body)).toEqual(body);
  });

  it("refuses any other live value, and a live guidance without a message", () => {
    for (const live of ["now", "", true, 1, null, ["interrupt"], { mode: "interrupt" }])
      expect(parseAction({ kind: "guide", message: "Keep the public API.", live })).toBe(
        "invalid field: live",
      );
    expect(parseAction({ kind: "guide", live: "interrupt" })).toBe("invalid field: message");
    expect(parseAction({ kind: "guide", message: "   ", live: "interrupt" })).toBe(
      "invalid field: message",
    );
    // `live` belongs to `guide` alone.
    expect(parseAction({ kind: "cancel", live: "interrupt" })).toBe("unexpected field: live");
    expect(parseAction({ kind: "guide", message: "Go on.", stage: "implement" })).toBe(
      "unexpected field: stage",
    );
  });
});

describe("retry", () => {
  it("accepts an over-budget retry with its reason, alone or beside the fields it had", () => {
    for (const body of [
      { kind: "retry" },
      { kind: "retry", effect: "r_1:open_pr:1:github.open_pull_request" },
      { kind: "retry", overBudget: { reason: "Release week: approved by finance." } },
    ])
      expect(parseAction(body)).toEqual(body);
  });

  it("refuses an over-budget retry without a reason, or with anything else in it", () => {
    for (const overBudget of [
      {},
      { reason: "" },
      { reason: "   " },
      { reason: 7 },
      { reason: "Release week.", scope: "team" },
      { reason: "Release week.", window: "monthly" },
      "Release week.",
      true,
      null,
      [{ reason: "Release week." }],
    ])
      expect(parseAction({ kind: "retry", overBudget })).toBe("invalid field: overBudget");
    // `overBudget` belongs to `retry` alone.
    expect(parseAction({ kind: "cancel", overBudget: { reason: "Release week." } })).toBe(
      "unexpected field: overBudget",
    );
  });
});

describe("every other action keeps its shape", () => {
  it("accepts each kind as api.ts defines it and refuses an unknown one", () => {
    const hash = `sha256:${"a".repeat(64)}`;
    for (const body of [
      { kind: "rerun_gate" },
      { kind: "rerun_gate", gate: "tests" },
      { kind: "answer", questionId: "implement:1:q1", text: "Yes." },
      { kind: "cancel" },
      { kind: "cancel", reason: "Not needed any more." },
      { kind: "waive_gate", gate: "tests", artifactHash: hash, reason: "Flaky on CI today." },
      { kind: "resolve_gate", gate: "tests", artifactHash: hash, pass: true, reason: "Checked." },
      { kind: "revert", reason: "It broke the build." },
      {
        kind: "decide",
        approvalId: "r_1:review:1",
        decision: "approve",
        bindsTo: [{ name: "change", hash }],
      },
    ])
      expect(parseAction(body)).toEqual(body);
    expect(parseAction({ kind: "take_control" })).toBe('unknown action kind: "take_control"');
    expect(parseAction(["guide"])).toBe("request body must be a JSON object");
    expect(parseAction({ message: "Keep the public API.", live: "interrupt" })).toBe(
      "unknown action kind: undefined",
    );
  });
});

it("passes bounded review anchors through to the coordinator", () => {
  const decision = (path: unknown, quote: unknown) => ({
    kind: "decide",
    approvalId: "review",
    decision: "request_changes",
    bindsTo: [{ name: "change", hash: `sha256:${"a".repeat(64)}` }],
    comments: [{ text: "Please revise.", path, quote }],
  });
  const body = decision("a".repeat(512), "q".repeat(500));
  expect(parseAction(body)).toEqual(body);
  for (const [path, quote] of [
    ["", "q"],
    ["a".repeat(513), "q"],
    ["p", ""],
    ["p", "q".repeat(501)],
  ])
    expect(parseAction(decision(path, quote))).toBe("invalid field: comments");
});
