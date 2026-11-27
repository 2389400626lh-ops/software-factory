/**
 * Properties of fanout (P2-37): the selection rules on their own, and whole fanouts through the
 * real engine with random branch scripts, on the fixture's fake clock.
 */
import type { FactoryEvent, SelectPolicy } from "@agentrail/contracts";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type AgentScript,
  type Candidate,
  type GateScript,
  parseObjective,
  rankCandidates,
} from "../src/index.ts";
import { compileWith, setup } from "./fixture.ts";

const KEYS = ["g.a", "g.b", "g.c"];

const candidates = fc
  .array(
    fc.record({
      metrics: fc.dictionary(fc.constantFrom(...KEYS), fc.integer({ min: -5, max: 5 }), {
        maxKeys: 3,
      }),
      judge: fc.option(
        fc.record({
          result: fc.constantFrom("pass", "fail", "inconclusive"),
          confidence: fc.option(
            fc.integer({ min: 0, max: 10 }).map((n) => n / 10),
            {
              nil: undefined,
            },
          ),
        }),
        { nil: undefined },
      ),
    }),
    { minLength: 1, maxLength: 8 },
  )
  .map((list) =>
    list.map(
      (c, i): Candidate => ({
        branch: `b${i + 1}`,
        artifactHash: `sha256:${String(i + 1).padStart(64, "0")}`,
        metrics: c.metrics,
        ...(c.judge
          ? {
              judge: {
                result: c.judge.result,
                ...(c.judge.confidence === undefined ? {} : { confidence: c.judge.confidence }),
              },
            }
          : {}),
      }),
    ),
  );

const objective = fc
  .tuple(fc.boolean(), fc.constantFrom(...KEYS))
  .map(([lower, k]) => (lower ? `-${k}` : k));

const policy: fc.Arbitrary<SelectPolicy> = fc.oneof(
  fc.record({
    strategy: fc.constant("best_by" as const),
    by: objective,
    keep: fc.integer({ min: 1, max: 4 }),
  }),
  fc.record({
    strategy: fc.constant("pareto" as const),
    objectives: fc.uniqueArray(objective, {
      minLength: 2,
      maxLength: 3,
      selector: (o) => o.replace(/^-/, ""),
    }),
    keep: fc.integer({ min: 1, max: 4 }),
  }),
  fc.record({
    strategy: fc.constant("judge" as const),
    judge: fc.constant("judge"),
    keep: fc.integer({ min: 1, max: 4 }),
  }),
  fc.record({ strategy: fc.constant("human" as const), keep: fc.integer({ min: 1, max: 4 }) }),
);

const value = (c: Candidate, o: string) => {
  const { key, sign } = parseObjective(o);
  const v = c.metrics[key];
  return v === undefined ? -Infinity : v * sign;
};

describe("selection rules", () => {
  it("keep and drop every candidate exactly once, the same whatever order they come in", () => {
    fc.assert(
      fc.property(candidates, policy, fc.integer(), (list, select, seed) => {
        const ranked = rankCandidates(select, list);
        const kept = ranked.kept.map((c) => c.branch);
        const dropped = ranked.dropped.map((d) => d.branch);
        expect([...kept, ...dropped].sort()).toEqual(list.map((c) => c.branch).sort());
        expect(kept.length).toBeGreaterThanOrEqual(1);
        expect(kept.length).toBeLessThanOrEqual(select.keep ?? 1);
        // Shuffled input, same ranking: nothing depends on the order branches finished in.
        const shuffled = [...list].sort(
          (a, b) =>
            ((Number(a.branch.slice(1)) * 7919 + seed) % 13) -
            ((Number(b.branch.slice(1)) * 7919 + seed) % 13),
        );
        expect(rankCandidates(select, shuffled)).toEqual(ranked);
      }),
    );
  });

  it("best_by keeps the best value first, ties to the lower branch", () => {
    fc.assert(
      fc.property(candidates, objective, (list, by) => {
        const ranked = rankCandidates({ strategy: "best_by", by, keep: list.length }, list);
        const values = ranked.kept.map((c) => value(c, by));
        for (let i = 1; i < values.length; i++)
          expect(values[i - 1] as number).toBeGreaterThanOrEqual(values[i] as number);
        const best = ranked.kept[0] as Candidate;
        for (const c of list)
          if (value(c, by) === value(best, by))
            expect(Number(best.branch.slice(1))).toBeLessThanOrEqual(Number(c.branch.slice(1)));
      }),
    );
  });

  it("pareto keeps no dominated candidate, and drops as dominated only what something dominates", () => {
    fc.assert(
      fc.property(
        candidates,
        fc.uniqueArray(objective, {
          minLength: 2,
          maxLength: 3,
          selector: (o) => o.replace(/^-/, ""),
        }),
        (list, objectives) => {
          const dominates = (a: Candidate, b: Candidate) =>
            objectives.every((o) => value(a, o) >= value(b, o)) &&
            objectives.some((o) => value(a, o) > value(b, o));
          const ranked = rankCandidates(
            { strategy: "pareto", objectives, keep: list.length },
            list,
          );
          for (const k of ranked.kept) expect(list.some((d) => dominates(d, k))).toBe(false);
          for (const d of ranked.dropped)
            if (d.reason === "dominated")
              expect(
                list.some((x) =>
                  dominates(x, list.find((c) => c.branch === d.branch) as Candidate),
                ),
              ).toBe(true);
            else expect(d.reason).toBe("not_selected");
        },
      ),
    );
  });
});

const ofType = <T extends FactoryEvent["type"]>(events: FactoryEvent[], type: T) =>
  events.filter((e): e is Extract<FactoryEvent, { type: T }> => e.type === type);

/** One branch's script: its attempts, and its gate pass (satisfied with a speedup, or failed). */
const branchScript = fc.record({
  agent: fc.constantFrom<AgentScript[]>(
    [],
    [{ fail: "sandbox died", retryable: true }],
    [
      { fail: "sandbox died", retryable: true },
      { fail: "again", retryable: true },
    ],
    [{ fail: "bad input", retryable: false }],
    [{ no_op: "nothing to do" }],
  ),
  pass: fc.oneof(
    fc.integer({ min: 1, max: 30 }).map(
      (n): GateScript => ({
        outcome: "satisfied",
        metrics: { quick_bench: { speedup: n / 10 } },
      }),
    ),
    fc.constant<GateScript>({ outcome: "failed", gate: "tests" }),
  ),
});

describe("whole fanouts", () => {
  it("every branch ends once, the best candidate is kept or the run blocks, and replay matches", async () => {
    const factory = await compileWith([
      {
        file: ".factory/workflows/fanout.yaml",
        data: {
          apiVersion: "factory/v1beta1",
          kind: "WorkflowTemplate",
          metadata: { name: "acme.fanout", version: 1 },
          spec: {
            artifacts: { change: { type: "git/change" } },
            stages: [
              {
                id: "generate",
                kind: "fanout",
                width: 4,
                stage: {
                  kind: "agent",
                  agent: "implementer",
                  permissions: "workspace_write",
                  outputs: ["change"],
                },
                gates: ["tests", "quick_bench"],
                select: { strategy: "best_by", by: "quick_bench.speedup" },
              },
            ],
            gates: {
              tests: { kind: "command", run: "bun test", enforcement: "hard_mandatory" },
              quick_bench: { kind: "command", run: "bun bench", enforcement: "advisory" },
            },
          },
        },
      },
    ]);
    await fc.assert(
      fc.asyncProperty(fc.array(branchScript, { minLength: 4, maxLength: 4 }), async (scripts) => {
        const agents: Record<string, AgentScript[]> = {};
        const gates: Record<string, GateScript[]> = {};
        scripts.forEach((s, i) => {
          agents[`generate.b${i + 1}`] = s.agent;
          gates[`generate.b${i + 1}`] = [s.pass];
        });
        const t = await setup({ factory, specsFrom: "acme.fanout", agents, gatesByStage: gates });
        const runId = await t.submit({ workflow: "acme.fanout" });
        await t.drain();
        const events = await t.events(runId);
        const completed = ofType(events, "fanout.branch_completed").map((e) => e.payload);
        expect(completed.map((c) => c.branch).sort()).toEqual(["b1", "b2", "b3", "b4"]);
        // What each branch should have become: a branch submits on its first attempt, or on
        // its one retry after a retryable failure; its pass makes it a candidate or not.
        const expected = scripts.map((s, i) => {
          const first = s.agent[0];
          const retried =
            s.agent.length === 1 &&
            !!first &&
            "fail" in (first as object) &&
            (first as { retryable?: boolean }).retryable === true;
          const submits = s.agent.length === 0 || retried;
          const pass = s.pass as Exclude<GateScript, string>;
          const outcome = !submits
            ? "failed"
            : pass.outcome === "satisfied"
              ? "candidate"
              : "disqualified";
          return { branch: `b${i + 1}`, outcome, speedup: pass.metrics?.quick_bench?.speedup ?? 0 };
        });
        for (const e of expected)
          expect(completed.find((c) => c.branch === e.branch)?.outcome).toBe(e.outcome);
        const selected = ofType(events, "fanout.selected");
        const best = expected
          .filter((e) => e.outcome === "candidate")
          .sort(
            (a, b) =>
              b.speedup - a.speedup || Number(a.branch.slice(1)) - Number(b.branch.slice(1)),
          )[0];
        const v = await t.view(runId);
        if (best) {
          expect(selected).toHaveLength(1);
          expect(selected[0]?.payload.kept[0]?.branch).toBe(best.branch);
          expect(v.status).toBe("succeeded");
          expect(v.artifacts.change?.git?.branch).toBe(`factory/${runId}/${best.branch}`);
        } else {
          expect(selected).toHaveLength(0);
          expect(v.status).toBe("blocked");
        }
        // Each lease is one branch's attempt, never two.
        const leases = ofType(events, "lease.granted").map((e) => e.payload.leaseId);
        expect(new Set(leases).size).toBe(leases.length);
        // Every attempt's spend is the run's.
        const spent = ofType(events, "stage.completed").filter((e) => e.payload.usage).length;
        expect(v.usage).toHaveLength(spent);
        const replay = await t.checkLog();
        expect(replay.matches).toBe(true);
      }),
      { numRuns: 25 },
    );
  });
});
