import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { diagram } from "../scripts/diagram.ts";
import { owners, type Recorded, reduce, runDomain } from "../src/index.ts";
import { artifact, driver, sys, user } from "./fixture.ts";

it("follows issue intake through spec approval, implementation, review, effect and live CI", () => {
  const d = driver();
  d.triage();
  d.send({ type: "ask", question: "Which release?" });
  d.send({ type: "respond", answer: "next" }, user("alice"));
  d.send({ type: "stage_completed", stage: "triage", risk: "high" });
  d.send({ type: "submit", artifact: artifact("spec") });
  d.send({ type: "approve", hash: "spec" }, user("bob"));
  expect(d.s.stage).toBe("implement");
  d.send({ type: "submit", artifact: artifact() });
  d.pass();
  expect(d.attempt({ type: "approve", hash: "a" }, user("alice"))).toBe(0);
  d.send({ type: "approve", hash: "a" }, user("bob"));
  expect(d.attempt({ type: "apply", hash: "a" })).toBe(0);
  d.effect();
  expect(d.attempt({ type: "cancel" })).toBe(0);
  d.send({ type: "effect_completed", hash: "a" });
  d.send({ type: "gate_result", hash: "a", gate: "ci", result: { kind: "pass" } });
  d.send({ type: "finish_verification", hash: "a" });
  expect(d.s.status).toBe("succeeded");
});
it("records an infrastructure retry separately from an agent fix and recovers", () => {
  const d = driver();
  d.verify();
  d.send({ type: "gate_result", hash: "a", gate: "tests", result: { kind: "error" } });
  expect(d.s.retries).toBe(0);
  expect(d.s.gates[0]?.result).toBe("retrying");
  d.send({
    type: "gate_result",
    hash: "a",
    gate: "tests",
    result: { kind: "fail", fingerprint: "one" },
  });
  expect(d.s.retries).toBe(1);
  expect(d.s.status).toBe("running");
  d.send({ type: "submit", artifact: artifact("b") });
  d.pass("b");
  expect(d.s.status).toBe("awaiting_approval");
});
it("blocks repeated failures, permits authorized soft waiver and resumes remaining gates", () => {
  const d = driver({
    gates: [
      { id: "tests", enforcement: "soft_mandatory" },
      { id: "review", enforcement: "hard_mandatory" },
    ],
  });
  d.verify();
  const result = { kind: "fail", fingerprint: "same" } as const;
  d.send({ type: "gate_result", hash: "a", gate: "tests", result });
  d.send({ type: "submit", artifact: artifact("b") });
  d.send({ type: "gate_result", hash: "b", gate: "tests", result });
  expect(d.s.retries).toBe(1);
  expect(d.s.reason).toBe("gate_failed");
  expect(d.s.wait?.owner).toBe("requester");
  const waiver = { type: "waive", gate: "tests", hash: "b", reason: "accepted variance" } as const;
  expect(d.attempt(waiver, user("alice"))).toBe(0);
  expect(d.attempt(waiver, user("bob"))).toBe(0);
  d.send(waiver, user("carol"));
  d.send({ type: "gate_result", gate: "review", hash: "b", result: { kind: "pass" } });
  d.send({ type: "finish_verification", hash: "b" });
  expect(d.s.status).toBe("awaiting_approval");
});
it("fails a missing required gate and retries a broken verifier once", () => {
  const d = driver({ max_gate_retries: 0 });
  d.verify();
  const err = { type: "gate_result", hash: "a", gate: "tests", result: { kind: "error" } } as const;
  d.send(err);
  d.send(err);
  expect(d.s.reason).toBe("gate_error");
  expect(d.s.wait?.owner).toBe("workflow_maintainer");
  expect(d.s.retries).toBe(0);
  d.send({ type: "retry" });
  d.send({ type: "finish_verification", hash: "a" });
  expect(d.s.reason).toBe("gate_failed");
  expect(
    d.attempt({ type: "waive", hash: "a", gate: "tests", reason: "override" }, user("carol")),
  ).toBe(0);
  expect(d.attempt({ type: "retry" })).toBe(0);
});
it("allows fanout selection only after all branches finish, and checks the winner", () => {
  const d = driver({ maxIterations: 2 });
  d.run();
  d.send({ type: "fanout", branches: ["x", "y"] });
  d.send({ type: "branch_completed", branch: "y", artifact: artifact("winner") });
  expect(d.attempt({ type: "select", branch: "y" })).toBe(0);
  d.send({ type: "branch_completed", branch: "x", artifact: artifact("other") });
  d.send({ type: "select", branch: "y" }, user("alice"));
  expect(d.s.artifact?.hash).toBe("winner");
  expect(d.s.status).toBe("verifying");
  expect(d.attempt({ type: "iterate" })).toBe(0);
  d.send({ type: "gate_result", gate: "tests", hash: "winner", result: { kind: "pass" } });
  d.send({ type: "iterate" });
  d.send({ type: "submit", artifact: artifact("final") });
  d.send({ type: "gate_result", gate: "tests", hash: "final", result: { kind: "pass" } });
  expect(d.attempt({ type: "iterate" })).toBe(0);
});
it("retains deadlines across pause/resume and assigns an owner to each block", () => {
  const d = driver();
  d.run();
  for (const reason of [
    "needs_connection",
    "budget_exceeded",
    "no_capacity",
    "waiting_on_dependency",
    "policy_denied",
    "conflict",
  ] as const) {
    d.send({ type: "block", reason });
    expect(d.s.wait?.owner).toBe(owners[reason]);
    d.send({ type: "retry" });
  }
  d.send({ type: "lease_expired" });
  expect(d.s.status).toBe("stalled");
  d.send({ type: "retry" });
  d.send({ type: "ask", question: "Which file?" });
  const deadline = d.s.wait?.deadline ?? 0;
  d.send({ type: "pause" });
  d.send({ type: "resume" });
  expect(d.s.wait?.deadline).toBe(deadline);
  expect(d.attempt({ type: "timer_fired" })).toBe(0);
  expect(d.attempt({ type: "timer_fired" }, sys, deadline)).toBe(1);
});
it("routes inconclusive findings to a person and advisory failures to review", () => {
  const d = driver({ autoApprove: true, gates: [{ id: "judge", enforcement: "advisory" }] });
  d.verify();
  d.send({ type: "gate_result", gate: "judge", hash: "a", result: { kind: "inconclusive" } });
  expect(d.s.status).toBe("awaiting_input");
  d.send(
    { type: "resolve_gate", gate: "judge", hash: "a", pass: false, reason: "needs review" },
    user("bob"),
  );
  d.send({ type: "finish_verification", hash: "a" });
  expect(d.s.status).toBe("awaiting_approval");
});
it("checks the generated diagram and rejects malformed or unrelated envelopes", () => {
  expect(readFileSync(new URL("../README.md", import.meta.url), "utf8")).toContain(diagram());
  const d = driver();
  const first = d.log[0] as Recorded;
  const e = {
    ...first,
    id: "local:1" as const,
    node: "local",
    seq: 1,
    hlc: "0",
    stream: "run:example",
    occurredAt: "2026-01-01T00:00:00Z",
  };
  expect(runDomain.accepts(e)).toBe(true);
  expect(runDomain.accepts({ ...e, payload: {} })).toBe(false);
  const views = runDomain.projections.runs.reduce(null, e);
  expect(views).toEqual(d.s);
  expect(
    runDomain.decide(
      { stream: e.stream, body: { revision: 1, command: { type: "start" } }, actor: sys },
      { runs: views },
      2,
    ),
  ).toHaveLength(1);
  expect(runDomain.projections.runs.reduce(views, { ...e, type: "effect.succeeded" })).toBe(views);
  expect(runDomain.accepts({ ...e, stream: "run:other" })).toBe(false);
});

it("enforces requester exclusion even when the requester is a resolved approver", () => {
  for (const excludeRequester of [true, false]) {
    const d = driver({ starter: "another", approvers: ["alice"], excludeRequester });
    d.verify();
    d.pass();
    expect(d.attempt({ type: "approve", hash: "a" }, user("alice"))).toBe(excludeRequester ? 0 : 1);
  }
});
it("waits for cheaper gates before recording the judge, then auto-approves passing work", () => {
  const d = driver({
    autoApprove: true,
    gates: [
      { id: "tests", enforcement: "hard_mandatory", tier: 0 },
      { id: "judge", enforcement: "advisory", tier: 3 },
    ],
  });
  d.verify();
  const judge = {
    type: "gate_result",
    hash: "a",
    gate: "judge",
    result: { kind: "pass" },
  } as const;
  expect(d.attempt(judge)).toBe(0);
  d.send({ type: "gate_result", hash: "a", gate: "tests", result: { kind: "pass" } });
  d.send(judge);
  d.send({ type: "finish_verification", hash: "a" });
  expect(d.s.status).toBe("approved");
});

it("guidance and takeover submit new versions to the same required gates", () => {
  for (const command of [
    { type: "guide", message: "fix the assertion" },
    { type: "take_over" },
  ] as const) {
    const d = driver({ max_gate_retries: 0 });
    d.verify();
    d.send({ type: "finish_verification", hash: "a" });
    d.send(command, user("alice"));
    expect(d.s.human).toBe(command.type === "take_over");
    d.send({ type: "submit", artifact: artifact("new") });
    expect(d.s.gates[0]?.result).toBe("pending");
    d.send({ type: "finish_verification", hash: "new" });
    expect(d.s.reason).toBe("gate_failed");
    expect(d.s.retries).toBe(0);
  }
});

it("preserves committed v1 outcomes while enforcing v2 live verification", () => {
  const d = driver();
  d.verify();
  d.pass();
  d.send({ type: "approve", hash: "a" }, user("bob"));
  d.effect();
  d.send({ type: "effect_completed", hash: "a" });
  const payload = { command: { type: "cancel" } as const, revision: d.s.revision, at: d.s.at + 1 };
  const event: Recorded = { type: "run.canceled", typeVersion: 1, payload, actor: user("alice") };
  expect(reduce(d.s, event)?.status).toBe("canceled");
  expect(reduce(d.s, { ...event, typeVersion: 2 })).toBe(d.s);
  expect(d.attempt(payload.command, event.actor)).toBe(0);
});
