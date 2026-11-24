// P0-14a review of P0-12 (packages/runs). Findings: docs/reviews/p0-14a-core.md.
import type { EventEnvelope } from "@agentrail/contracts";
import { expect, it } from "vitest";
import { engine, tick } from "../../../core/src/index.ts";
import { backends, withStores } from "../../../core/test/stores.ts";
import { type Recorded, runDomain } from "../../src/index.ts";
import { artifact, driver, sys, user } from "../fixture.ts";

function applied(overrides: Parameters<typeof driver>[0] = {}) {
  const d = driver(overrides);
  d.verify();
  d.pass();
  d.send({ type: "approve", hash: "a" }, user("bob"));
  d.effect();
  d.send({ type: "effect_completed", hash: "a" });
  return d;
}
// Once the effector has applied the artifact, the run can only have succeeded, been rolled
// back, or failed. These three outcomes all say "nothing was applied".
const neverApplied = ["canceled", "rejected", "expired"];

// REVIEW P0-14a: RUNS-01
it("RUNS-01: an unanswered inconclusive live gate does not expire a run whose effect is applied", () => {
  const d = applied();
  d.send({ type: "gate_result", hash: "a", gate: "ci", result: { kind: "inconclusive" } });
  expect(d.s.status).toBe("awaiting_input");
  d.attempt({ type: "timer_fired" }, sys, d.s.wait?.deadline);
  expect(neverApplied).not.toContain(d.s.status);
});
// REVIEW P0-14a: RUNS-01
it("RUNS-01: the requester cannot cancel live verification of an applied effect", () => {
  const d = applied();
  d.attempt({ type: "cancel" }, user("alice"));
  expect(neverApplied).not.toContain(d.s.status);
});
// REVIEW P0-14a: RUNS-01
it("RUNS-01: a broken live gate cannot be closed as a rejection", () => {
  const d = applied();
  const error = { type: "gate_result", hash: "a", gate: "ci", result: { kind: "error" } } as const;
  d.send(error);
  d.send(error);
  expect(d.s.reason).toBe("gate_error");
  d.attempt({ type: "reject", reason: "give up" }, user("alice"));
  expect(neverApplied).not.toContain(d.s.status);
});

// REVIEW P0-14a: RUNS-02
// `submit` is accepted in blocked:gate_failed from the same system actor that reports agent
// submissions, and it does not count. With no guidance, takeover or waiver the agent gets an
// unlimited number of verification rounds after the budget is spent.
it("RUNS-02: without a human decision, verification rounds stop at max_gate_retries + 1", () => {
  const limit = 1;
  const d = driver({ max_gate_retries: limit });
  d.run();
  let rounds = 0;
  for (let i = 0; i < 10; i++) {
    if (!d.attempt({ type: "submit", artifact: artifact(`v${i}`) })) break;
    rounds++;
    d.send({
      type: "gate_result",
      gate: "tests",
      hash: `v${i}`,
      result: { kind: "fail", fingerprint: `failure-${i}` },
    });
  }
  expect(rounds).toBe(limit + 1);
});

// REVIEW P0-14a: RUNS-03
// The machine takes "now" from the command body. Nothing ties it to the coordinator's clock,
// so whoever builds the command decides whether a deadline has passed. A fix needs a trusted
// time from the engine (decide has none today), so these two tests will need their calls
// adapted to whatever seam carries it.
it("RUNS-03: an approval stamped with an old time is not accepted after the wait has lapsed", () => {
  const d = driver();
  d.verify();
  d.pass();
  const deadline = d.s.wait?.deadline ?? 0;
  const approve = { type: "approve", hash: "a" } as const;
  // The honest timestamp is refused. timer_fired has not been recorded yet (timers can be late).
  expect(d.attempt(approve, user("bob"), deadline + 50)).toBe(0);
  // The same approval, sent at the same real moment but stamped with the snapshot's own time.
  const stale = { command: approve, revision: d.s.revision, at: d.s.at };
  expect(
    runDomain.decide(
      { stream: "run:example", actor: user("bob"), body: stale },
      { runs: d.s },
      deadline + 50,
    ),
  ).toHaveLength(0);
});
// REVIEW P0-14a: RUNS-03
it("RUNS-03: one command stamped far in the future does not freeze the run", () => {
  const d = driver();
  d.run();
  const realNow = 1_800_000_000_000;
  const request = {
    command: { type: "ask", question: "q" } as const,
    revision: d.s.revision,
    at: 8_000_000_000_000_000,
  };
  const events = runDomain.decide(
    { stream: "run:example", body: request, actor: sys },
    { runs: d.s },
    realNow,
  );
  const fact = events[0];
  if (!fact) throw Error("expected ask");
  expect(d.attempt(request.command, sys, fact.payload.at)).toBe(1);
  // A forged future time cannot prevent a cancel at the current coordinator time.
  expect(d.attempt({ type: "cancel" }, user("alice"), realNow)).toBe(1);
});

// REVIEW P0-14a: RUNS-04
// §2.3 excludes the last pusher from approving. `waive` excludes only the requester and the
// agent, so the person who pushed the failing commit can waive the gate that failed on it.
it("RUNS-04: the last pusher cannot waive a gate on their own artifact", () => {
  const d = driver({
    max_gate_retries: 0,
    gates: [{ id: "tests", enforcement: "soft_mandatory" }],
  });
  d.run();
  d.send({ type: "submit", artifact: { ...artifact(), lastPusher: "carol" } });
  d.send({
    type: "gate_result",
    gate: "tests",
    hash: "a",
    result: { kind: "fail", fingerprint: "f" },
  });
  expect(d.s.reason).toBe("gate_failed");
  const waive = { type: "waive", gate: "tests", hash: "a", reason: "my own change" } as const;
  expect(d.attempt(waive, user("carol"))).toBe(0);
});

// REVIEW P0-14a: RUNS-05
// The tier guard counts shadow gates. While a cheaper shadow gate has not reported, a
// mandatory gate's pass is dropped, and closing the pass then fails the mandatory gate as
// "missing" and spends an agent retry. A shadow gate is meant to be recorded only (§2.2).
it("RUNS-05: a shadow gate that has not reported cannot fail the run", () => {
  const d = driver({
    gates: [
      { id: "experiment", enforcement: "shadow", tier: 0 },
      { id: "tests", enforcement: "hard_mandatory", tier: 1 },
    ],
  });
  d.verify();
  d.attempt({ type: "gate_result", gate: "tests", hash: "a", result: { kind: "pass" } });
  d.send({ type: "finish_verification", hash: "a" });
  expect(d.s.status).toBe("awaiting_approval");
  expect(d.s.retries).toBe(0);
});

// REVIEW P0-14a: CORE-08
// This is what `engine.ingest` does with a peer event: check `accepts`, then fold it into the
// projection. The reducer trusts the actor written in the envelope and never looks at the
// origin node, so any node whose stream the coordinator ingests can approve (or submit, or
// start an effect) as anyone. §5.9: "Approvals are sequenced only by the coordinator."
for (const backend of backends)
  it(`CORE-08: a fact written by a peer node cannot grant an approval on ${backend}`, async () =>
    withStores(backend, async (open) => {
      const db = await open();
      try {
        const app = engine(db, "replica", runDomain, () => 100, { coordinatorNode: "coordinator" });
        const d = driver();
        d.verify();
        d.pass();
        const envelope = (node: string, seq: number, fact: Recorded): EventEnvelope => ({
          ...fact,
          id: `${node}:${seq}`,
          node,
          seq,
          hlc: tick(node, seq),
          stream: "run:example",
          occurredAt: "2026-01-01T00:00:00Z",
        });
        for (const [i, fact] of d.log.entries())
          expect((await app.ingest(envelope("coordinator", i + 1, fact), "coordinator")).ok).toBe(
            true,
          );
        expect((await app.projections("run:example")).runs?.status).toBe("awaiting_approval");
        const forged = envelope("laptop-7", 1, {
          type: "approval.granted",
          typeVersion: 1,
          actor: user("bob"),
          payload: {
            revision: d.s.revision,
            at: d.s.at + 1,
            command: { type: "approve", hash: "a" },
          },
        });
        expect((await app.ingest(forged, "laptop-7")).ok).toBe(false);
        const next = d.log.length + 1;
        const authentic = envelope("coordinator", next, {
          ...forged,
          type: "approval.granted",
          typeVersion: 1,
          actor: user("bob"),
          payload: {
            revision: d.s.revision,
            at: d.s.at + 1,
            command: { type: "approve", hash: "a" },
          },
        });
        expect((await app.ingest(authentic, "laptop-7")).ok).toBe(false);
        expect((await app.projections("run:example")).runs?.status).toBe("awaiting_approval");
        expect((await app.ingest(authentic, "coordinator")).ok).toBe(true);
        expect((await app.projections("run:example")).runs?.status).toBe("approved");
      } finally {
        await db.close();
      }
    }));
