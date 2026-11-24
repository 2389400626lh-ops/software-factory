import type { Actor } from "@agentrail/contracts";
import fc from "fast-check";
import { expect, it } from "vitest";
import {
  type Command,
  decide,
  type Recorded,
  type Run,
  reduce,
  type Status,
  terminals,
  transitions,
} from "../src/index.ts";
import { artifact, config, driver, sys, user } from "./fixture.ts";

// Reach every status by replaying real decisions. No constructed snapshots.
function reach(status: Status) {
  const d = driver();
  if (status === "queued") return d;
  d.send({ type: "start" });
  if (status === "provisioning") return d;
  d.send({ type: "provisioned" });
  if (status === "no_op") {
    d.send({ type: "no_op", reason: "duplicate" });
    return d;
  }
  if (status === "failed") {
    d.send({ type: "fail", reason: "worker failed" });
    return d;
  }
  if (status === "canceled") {
    d.send({ type: "cancel" });
    return d;
  }
  if (status === "stalled") {
    d.send({ type: "lease_expired" });
    return d;
  }
  if (status === "blocked") {
    d.send({ type: "block", reason: "needs_connection" });
    return d;
  }
  if (["awaiting_input", "paused", "expired"].includes(status)) {
    d.send({ type: "ask", question: "details?" });
    if (status === "paused") d.send({ type: "pause" });
    if (status === "expired") d.attempt({ type: "timer_fired" }, sys, d.s.wait?.deadline);
    return d;
  }
  d.send({ type: "stage_completed", stage: "triage", risk: "low" });
  if (status === "running") return d;
  d.send({ type: "submit", artifact: artifact() });
  if (status === "verifying") return d;
  d.pass();
  if (status === "awaiting_approval") return d;
  if (status === "rejected") {
    d.send({ type: "reject", reason: "duplicate" }, user("bob"));
    return d;
  }
  d.send({ type: "approve", hash: "a" }, user("bob"));
  if (status === "approved") return d;
  d.effect();
  if (status === "applying") return d;
  d.send({ type: "effect_completed", hash: "a" });
  if (status === "verifying_live") return d;
  if (status === "succeeded") {
    d.send({ type: "gate_result", hash: "a", gate: "ci", result: { kind: "pass" } });
    d.send({ type: "finish_verification", hash: "a" });
  } else {
    d.send({
      type: "gate_result",
      hash: "a",
      gate: "ci",
      result: { kind: "fail", fingerprint: "regression" },
    });
    if (status === "rolled_back") d.send({ type: "rollback_completed" });
  }
  return d;
}
const statuses: Status[] = [
  "queued",
  "provisioning",
  "running",
  "verifying",
  "awaiting_approval",
  "approved",
  "applying",
  "verifying_live",
  "awaiting_input",
  "paused",
  "stalled",
  "blocked",
  "rolling_back",
  ...terminals,
];
const actions = [
  { type: "start" },
  { type: "provisioned" },
  { type: "stage_completed", stage: "triage", risk: "low" },
  { type: "submit", artifact: artifact() },
  { type: "ask", question: "details?" },
  { type: "respond", answer: "yes" },
  { type: "pause" },
  { type: "resume" },
  { type: "approve", hash: "a" },
  { type: "cancel" },
  { type: "retry" },
  { type: "lease_expired" },
  { type: "finish_verification", hash: "a" },
  { type: "block", reason: "no_capacity" },
  { type: "no_op", reason: "duplicate" },
  { type: "timer_fired" },
  { type: "apply", hash: "a" },
  { type: "reject", reason: "done" },
  { type: "gate_result", hash: "a", gate: "tests", result: { kind: "pass" } },
  { type: "request_changes", reason: "update" },
  { type: "effect_completed", hash: "a" },
  { type: "rollback_completed" },
  { type: "create", config },
  { type: "fail", reason: "fault" },
  { type: "rebase", artifact: artifact("b"), clean: true },
  { type: "waive", gate: "tests", hash: "a", reason: "justification" },
  { type: "resolve_gate", gate: "tests", hash: "a", pass: true, reason: "reviewed" },
  { type: "guide", message: "fix" },
  { type: "take_over" },
  { type: "fanout", branches: ["x", "y"] },
  { type: "branch_completed", branch: "x", artifact: artifact() },
  { type: "select", branch: "x" },
  { type: "iterate" },
] as const satisfies readonly Command[];
// Explore from real decisions, merging paths with the same remaining choices.
// Artifact names vary per property case. Revisions and deadlines come from the
// reached state, so even deep live-gate and rollback transitions get exercised.
function* candidates(s: Run, prefix: string): Generator<[Command, Actor]> {
  const hash = s.artifact?.hash ?? prefix;
  const fresh = artifact(prefix + s.revision);
  for (const template of actions) {
    if (!transitions[template.type][s.status]) continue;
    switch (template.type) {
      case "submit":
      case "rebase":
        yield [{ ...template, artifact: fresh }, sys];
        break;
      case "approve":
        for (const id of s.config.approvers) yield [{ ...template, hash }, user(id)];
        break;
      case "apply":
        yield [
          { ...template, hash },
          { kind: "effector", name: "merge", approvalId: s.approvalId ?? "" },
        ];
        break;
      case "effect_completed":
      case "finish_verification":
        yield [{ ...template, hash }, sys];
        break;
      case "gate_result":
        for (const gate of s.gates)
          for (const result of [
            { kind: "pass" },
            { kind: "fail", fingerprint: "f" },
            { kind: "error" },
            { kind: "inconclusive" },
          ] as const)
            yield [{ type: "gate_result", gate: gate.id, hash, result }, sys];
        break;
      case "resolve_gate":
        for (const gate of s.gates)
          for (const pass of [true, false])
            yield [{ ...template, gate: gate.id, hash, pass }, user("bob")];
        break;
      case "waive":
        for (const gate of s.gates) yield [{ ...template, gate: gate.id, hash }, user("carol")];
        break;
      case "guide":
      case "take_over":
      case "respond":
      case "reject":
      case "request_changes":
        yield [template, user(template.type === "request_changes" ? "bob" : "alice")];
        break;
      case "branch_completed":
        for (const branch of s.branches)
          yield [{ ...template, branch: branch.id, artifact: fresh }, sys];
        break;
      case "stage_completed":
        for (const risk of ["high", "low"] as const) yield [{ ...template, risk }, sys];
        break;
      default:
        yield [template, sys];
    }
  }
}
function choices(s: Run) {
  return JSON.stringify([
    s.status,
    s.stage,
    s.reason,
    s.resume,
    s.pausedFrom,
    s.input,
    s.approvals.map((a) => a.actor),
    s.gates.map((g) => g.result),
    s.retries,
    s.human,
    s.branches.map((b) => !!b.artifact),
    s.iteration,
  ]);
}
it("reaches every declared command edge and preserves quorum, gates and applied outcomes", () => {
  const required = new Set<string>();
  for (const [command, from] of Object.entries(transitions))
    for (const [source, destinations] of Object.entries(from))
      for (const dest of destinations) required.add([source, command, dest].join("/"));
  fc.assert(
    fc.property(
      fc.string({ minLength: 1, maxLength: 10 }),
      fc.integer({ min: 1, max: 3 }),
      fc.integer({ min: 2, max: 3 }),
      fc.boolean(),
      (prefix, retries, quorum, extraGate) => {
        const missing = new Set(required);
        const start = driver({
          approvalCount: quorum,
          approvers: ["bob", "carol", "dee"],
          max_gate_retries: retries,
          maxIterations: 2,
          gates: extraGate
            ? [
                { id: "check", enforcement: "hard_mandatory" },
                { id: "gate", enforcement: "soft_mandatory" },
              ]
            : [{ id: "gate", enforcement: "soft_mandatory" }],
          liveGates: [{ id: "live", enforcement: "soft_mandatory" }],
        });
        const queue = [{ state: start.s, applied: false }];
        missing.delete(["initial", start.log[0]?.payload.command.type, start.s.status].join("/"));
        const seen = new Set<string>();
        for (const { state, applied } of queue) {
          const key = choices(state);
          if (seen.has(key)) continue;
          seen.add(key);
          for (const [command, actor] of candidates(state, prefix)) {
            const at =
              command.type === "timer_fired" && state.wait ? state.wait.deadline : state.at + 1;
            const [event] = decide({ command, revision: state.revision }, state, actor, at);
            if (!event) continue;
            const next = reduce(state, { ...event, actor });
            if (!next || next === state) throw Error("emitted fact was inert");
            expect(
              next.gates.some((g) => g.enforcement === "hard_mandatory" && g.result === "waived"),
            ).toBe(false);
            const live = applied || command.type === "effect_completed";
            if (live && terminals.some((t) => t === next.status))
              expect(["succeeded", "rolled_back", "failed"]).toContain(next.status);
            if (next.status === "approved" || next.status === "applying") {
              expect(new Set(next.approvals.map((a) => a.actor)).size).toBe(quorum);
              expect(next.approvals.every((a) => a.hash === next.artifact?.hash)).toBe(true);
              expect(next.gates.every((g) => g.result === "pass" || g.result === "waived")).toBe(
                true,
              );
            }
            missing.delete([state.status, command.type, next.status].join("/"));
            if (!seen.has(choices(next))) queue.push({ state: next, applied: live });
          }
          if (!missing.size) break;
        }
        expect([...missing]).toEqual([]);
      },
    ),
    { numRuns: 8 },
  );
}, 30000);
it("all reachable statuses admit only legal edges, and serialized histories replay", () => {
  const steps = fc.array(
    fc.tuple(
      fc.integer({ min: 0, max: actions.length - 1 }),
      fc.constantFrom(sys, user("alice"), user("bob")),
      fc.boolean(),
    ),
    { minLength: 1, maxLength: 35 },
  );
  fc.assert(
    fc.property(steps, (operations) => {
      for (const status of statuses) {
        const d = reach(status);
        expect(d.s.status).toBe(status);
        for (const [index, actor, late] of operations) {
          const before = d.s;
          const cmd = actions[index];
          if (!cmd) throw Error("invalid index");
          const emitted = d.attempt(
            cmd,
            actor,
            late && before.wait ? before.wait.deadline : before.at + 1,
          );
          if (emitted) {
            expect(transitions[cmd.type][before.status]).toContain(d.s.status);
            expect(d.s.revision).toBe(before.revision + 1);
          } else expect(d.s).toBe(before);
        }
        expect(
          (JSON.parse(JSON.stringify(d.log)) as Recorded[]).reduce<Run | null>(reduce, null),
        ).toEqual(d.s);
      }
    }),
    { numRuns: 30 },
  );
});
it("every command is inert after each terminal outcome", () => {
  fc.assert(
    fc.property(
      fc.constantFrom<Actor>(sys, user("alice"), user("bob"), {
        kind: "effector",
        name: "test",
        approvalId: "old",
      }),
      fc.nat(),
      (actor, elapsed) => {
        for (const terminal of terminals) {
          const d = reach(terminal);
          for (const command of actions)
            expect(
              decide({ command, revision: d.s.revision }, d.s, actor, d.s.at + elapsed),
            ).toHaveLength(0);
        }
      },
    ),
    { numRuns: 10 },
  );
});
it("an approval survives only a clean, unchanged-patch rebase and always needs fresh gates", () => {
  fc.assert(
    fc.property(
      fc.boolean(),
      fc.boolean(),
      fc.boolean(),
      fc.boolean(),
      fc.boolean(),
      (rebase, clean, same, known, pusher) => {
        const d = driver({ approvalCount: 2 });
        d.run();
        d.send({ type: "submit", artifact: artifact("a", known ? "patch" : null) });
        d.pass();
        d.send({ type: "approve", hash: "a" }, user("bob"));
        d.send({ type: "approve", hash: "a" }, user("carol"));
        const oldId = d.s.approvalId ?? "";
        const next = {
          ...artifact("b", same ? (known ? "patch" : null) : "new"),
          lastPusher: pusher ? "bob" : "author",
        };
        d.send(
          rebase ? { type: "rebase", artifact: next, clean } : { type: "submit", artifact: next },
        );
        expect(d.s.status).toBe("verifying");
        const survives = rebase && clean && same && known;
        expect(d.s.approvals.map((a) => a.hash)).toEqual(
          survives ? (pusher ? ["b"] : ["b", "b"]) : [],
        );
        const oldEffector: Actor = { kind: "effector", name: "merge", approvalId: oldId };
        expect(d.attempt({ type: "apply", hash: "b" }, oldEffector)).toBe(0);
        expect(
          d.attempt({ type: "gate_result", hash: "a", gate: "tests", result: { kind: "pass" } }),
        ).toBe(0);
        d.pass("b");
        expect(d.s.status).toBe(survives && !pusher ? "approved" : "awaiting_approval");
        expect(d.attempt({ type: "apply", hash: "b" }, oldEffector)).toBe(0);
        if (d.s.status === "approved") d.effect("b");
      },
    ),
  );
});
it("fix rounds stop on the first repeated fingerprint or exhausted budget", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 0, max: 6 }),
      fc.array(fc.integer({ min: 0, max: 5 }), { minLength: 8, maxLength: 12 }),
      (limit, failures) => {
        const d = driver({ max_gate_retries: limit });
        d.run();
        let previous: number | undefined;
        for (const [round, fingerprint] of failures.entries()) {
          const hash = String(round);
          d.send({ type: "submit", artifact: artifact(hash) });
          d.send({ type: "gate_result", gate: "tests", hash, result: { kind: "error" } });
          expect(d.s.retries).toBe(round);
          d.send({
            type: "gate_result",
            gate: "tests",
            hash,
            result: { kind: "fail", fingerprint: String(fingerprint) },
          });
          if (round === limit || fingerprint === previous) {
            expect(d.s.status).toBe("blocked");
            expect(d.s.reason).toBe("gate_failed");
            expect(d.s.retries).toBe(round);
            return;
          }
          previous = fingerprint;
          expect(d.s.status).toBe("running");
          expect(d.s.retries).toBeLessThanOrEqual(limit);
        }
        throw Error("exceeded automatic retry budget");
      },
    ),
  );
});
