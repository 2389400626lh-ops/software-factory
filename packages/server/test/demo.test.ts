/**
 * The demo matches the real gate engine (§5.5, packages/gates `runGatePass`) and the verify-only
 * lifecycle (docs/phase-1/plan.md, Wave 2 decisions). These checks read the demo's events, not
 * the code that made them, so a hand-written demo pass that breaks a rule fails here.
 */
import type { FactoryEvent } from "@agentrail/contracts";
import { projectLedger } from "@agentrail/ledger";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { DEMO_GATES, DEMO_TIERS, type DemoGate, simulatePass } from "../src/index.ts";
import { demoEvents, demoLive } from "./helpers.ts";

type Tier = (typeof DEMO_TIERS)[number];
const TIER_RANK = new Map<string, number>(DEMO_TIERS.map((t, i) => [t, i]));
const MANDATORY = new Set(["soft_mandatory", "hard_mandatory"]);
const all = () => [...demoEvents(), ...demoLive()];

type Pass = {
  runId: string;
  passId: string;
  plan: { gate: string; kind: string; enforcement: string; tier: string }[];
  results: { gate: string; result: string; execution?: number; fingerprint?: string }[];
  completed?: { outcome: string; stoppedAt?: string };
};

function passesOf(events: readonly FactoryEvent[]): Pass[] {
  const passes = new Map<string, Pass>();
  for (const e of events) {
    if (e.type === "gate.pass_started") {
      passes.set(e.payload.passId, {
        runId: e.payload.runId,
        passId: e.payload.passId,
        plan: e.payload.plan ?? [],
        results: [],
      });
    } else if (e.type === "gate.result_recorded") {
      passes.get(e.payload.passId)?.results.push(e.payload);
    } else if (e.type === "gate.pass_completed") {
      const p = passes.get(e.payload.passId);
      if (p) p.completed = e.payload;
    }
  }
  return [...passes.values()];
}

/** The first tier with a mandatory gate that did not pass, as the engine decides it. */
function stopTier(pass: Pass): number | undefined {
  let stop: number | undefined;
  for (const r of pass.results) {
    const planned = pass.plan.find((g) => g.gate === r.gate);
    if (!planned || !MANDATORY.has(planned.enforcement) || r.result === "pass") continue;
    const rank = TIER_RANK.get(planned.tier) ?? 0;
    stop = stop === undefined ? rank : Math.min(stop, rank);
  }
  return stop;
}

describe("demo passes follow the engine", () => {
  const passes = passesOf(all());

  it("has passes of every outcome", () => {
    expect(passes.length).toBeGreaterThan(30);
    expect(new Set(passes.map((p) => p.completed?.outcome))).toEqual(
      new Set(["satisfied", "failed", "error", "inconclusive"]),
    );
  });

  it("every gate.pass_started carries a plan naming every gate in tier order", () => {
    for (const p of passes) {
      expect(p.plan.length, p.passId).toBeGreaterThan(0);
      const ranks = p.plan.map((g) => TIER_RANK.get(g.tier) ?? -1);
      expect(ranks, p.passId).toEqual([...ranks].sort((a, b) => a - b));
    }
  });

  it("no gate in a later tier has a result after a mandatory failure in an earlier tier", () => {
    for (const p of passes) {
      const stop = stopTier(p);
      if (stop === undefined) continue;
      const later = p.results.filter((r) => {
        const tier = p.plan.find((g) => g.gate === r.gate)?.tier ?? "static";
        return (TIER_RANK.get(tier) ?? 0) > stop;
      });
      expect(later, p.passId).toEqual([]);
    }
  });

  it("a tier that started finishes: every gate up to the stopping tier has a result", () => {
    for (const p of passes) {
      if (!p.completed) continue;
      const stop = stopTier(p) ?? DEMO_TIERS.length;
      const expected = p.plan
        .filter((g) => (TIER_RANK.get(g.tier) ?? 0) <= stop)
        .map((g) => g.gate)
        .sort();
      expect(p.results.map((r) => r.gate).sort(), p.passId).toEqual(expected);
    }
  });

  it("the outcome and stoppedAt are what the engine decides", () => {
    for (const p of passes) {
      if (!p.completed) continue;
      const blocking = p.plan.flatMap((g) => {
        const r = p.results.find((x) => x.gate === g.gate);
        return r && MANDATORY.has(g.enforcement) && r.result !== "pass" ? [r] : [];
      });
      const first = (["fail", "error", "inconclusive"] as const)
        .map((result) => blocking.find((b) => b.result === result))
        .find((b) => b !== undefined);
      const outcome = first
        ? { fail: "failed", error: "error", inconclusive: "inconclusive" }[
            first.result as "fail" | "error" | "inconclusive"
          ]
        : "satisfied";
      expect(p.completed, p.passId).toEqual(
        first ? { ...p.completed, outcome, stoppedAt: first.gate } : { ...p.completed, outcome },
      );
    }
  });

  it("results that did not pass carry a fingerprint; errors were retried once", () => {
    for (const p of passes)
      for (const r of p.results) {
        if (r.result !== "pass") expect(r.fingerprint, `${p.passId} ${r.gate}`).toBeTruthy();
        expect(r.execution, `${p.passId} ${r.gate}`).toBe(r.result === "error" ? 2 : 1);
      }
  });
});

describe("simulatePass (property)", () => {
  const results = fc.constantFrom("pass", "fail", "error", "inconclusive");
  const enforcement = fc.constantFrom("shadow", "advisory", "soft_mandatory", "hard_mandatory");

  it("stops after the first tier with a mandatory gate that did not pass, as §5.5 says", () => {
    fc.assert(
      fc.property(
        fc.array(results, { minLength: DEMO_GATES.length, maxLength: DEMO_GATES.length }),
        fc.array(enforcement, { minLength: DEMO_GATES.length, maxLength: DEMO_GATES.length }),
        (rs, es) => {
          const gates: DemoGate[] = DEMO_GATES.map((g, i) => ({
            ...g,
            enforcement: es[i] as DemoGate["enforcement"],
          }));
          const given = Object.fromEntries(
            gates.map((g, i) => [
              g.gate,
              {
                result: rs[i] as "pass" | "fail" | "error" | "inconclusive",
                summary: "s",
                durationMs: 10 * (i + 1),
              },
            ]),
          );
          const sim = simulatePass(gates, given);
          // Rules restated: tiers in order; the pass stops after the first tier with a
          // mandatory non-pass; fail before error before inconclusive; first gate in order.
          let stop: Tier | undefined;
          for (const tier of DEMO_TIERS) {
            const bad = gates.filter(
              (g) =>
                g.tier === tier && MANDATORY.has(g.enforcement) && given[g.gate]?.result !== "pass",
            );
            if (bad.length > 0) {
              stop = tier;
              break;
            }
          }
          const stopRank = stop === undefined ? DEMO_TIERS.length : (TIER_RANK.get(stop) ?? 0);
          const ran = gates.filter((g) => (TIER_RANK.get(g.tier) ?? 0) <= stopRank);
          expect(sim.ran.map((r) => r.gate.gate).sort()).toEqual(ran.map((g) => g.gate).sort());
          expect(sim.notRun.map((g) => g.gate).sort()).toEqual(
            gates
              .filter((g) => !ran.includes(g))
              .map((g) => g.gate)
              .sort(),
          );
          // Results arrive tier by tier: a later tier never reports before an earlier one ends.
          const ranks = sim.ran.map((r) => TIER_RANK.get(r.gate.tier) ?? 0);
          expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
          if (stop === undefined) {
            expect(sim).toMatchObject({ outcome: "satisfied" });
            expect(sim.stoppedAt).toBeUndefined();
            return;
          }
          const blocking = gates.filter(
            (g) =>
              g.tier === stop && MANDATORY.has(g.enforcement) && given[g.gate]?.result !== "pass",
          );
          const decided = (["fail", "error", "inconclusive"] as const)
            .map((r) => blocking.find((g) => given[g.gate]?.result === r))
            .find((g) => g !== undefined);
          expect(sim.stoppedAt).toBe(decided?.gate);
          expect(sim.outcome).toBe(
            { fail: "failed", error: "error", inconclusive: "inconclusive" }[
              given[decided?.gate ?? ""]?.result as "fail" | "error" | "inconclusive"
            ],
          );
        },
      ),
    );
  });
});

/** The verify-only lifecycle (plan, Wave 2 decisions), as allowed (from → to) pairs. */
const OPEN = ["verifying", "awaiting_approval", "blocked", "awaiting_input"];
const ALLOWED = new Set([
  "queued→verifying",
  "verifying→awaiting_approval",
  "verifying→blocked",
  "verifying→awaiting_input",
  // A new head SHA is a new artifact version and goes back to verifying.
  "awaiting_approval→verifying",
  "blocked→verifying",
  "awaiting_input→verifying",
  // change.resolved ends the run.
  ...OPEN.flatMap((from) => [`${from}→succeeded`, `${from}→rejected`]),
]);

describe("demo runs follow the verify-only lifecycle", () => {
  const verifyRuns = new Set(
    projectLedger(all())
      .filter((e) => e.verifyOnly)
      .map((e) => e.runId),
  );
  const events = all().filter((e) => verifyRuns.has((e.payload as { runId?: string }).runId ?? ""));
  const runs = new Map<string, FactoryEvent[]>();
  for (const e of events) {
    const runId = (e.payload as { runId?: string }).runId;
    if (typeof runId === "string") runs.set(runId, [...(runs.get(runId) ?? []), e]);
  }

  it("covers merged, closed, reverted and every open state", () => {
    const resolutions = events.flatMap((e) =>
      e.type === "change.resolved" ? [e.payload.resolution] : [],
    );
    expect(new Set(resolutions)).toEqual(new Set(["merged", "closed"]));
    expect(events.filter((e) => e.type === "change.reverted").length).toBeGreaterThan(0);
    const last = [...runs.values()].map(
      (list) => list.filter((e) => e.type === "run.status_changed").at(-1)?.payload,
    );
    // With the live tail, the verifying run (#925) has finished too.
    expect(new Set(last.map((p) => (p as { to: string }).to))).toEqual(
      new Set(["awaiting_approval", "blocked", "awaiting_input", "succeeded", "rejected"]),
    );
  });

  it("every transition is allowed and starts where the last one ended", () => {
    for (const [runId, list] of runs) {
      let status = "queued";
      for (const e of list) {
        if (e.type !== "run.status_changed") continue;
        expect(e.payload.from, `${runId} ${e.id}`).toBe(status);
        expect(ALLOWED.has(`${e.payload.from}→${e.payload.to}`), `${runId} ${e.id}`).toBe(true);
        status = e.payload.to;
      }
    }
  });

  it("each finished pass leads to the status its outcome calls for", () => {
    const expected: Record<string, [string, string]> = {
      satisfied: ["awaiting_approval", "gates_satisfied"],
      failed: ["blocked", "gate_failed"],
      error: ["blocked", "gate_error"],
      inconclusive: ["awaiting_input", "gate_inconclusive"],
    };
    for (const [runId, list] of runs) {
      list.forEach((e, i) => {
        if (e.type !== "gate.pass_completed") return;
        const next = list.slice(i + 1).find((x) => x.type === "run.status_changed");
        expect(next, `${runId} after ${e.id}`).toBeDefined();
        if (next?.type !== "run.status_changed") return;
        expect([next.payload.to, next.payload.reason], `${runId} ${e.id}`).toEqual(
          expected[e.payload.outcome],
        );
        if (next.payload.to === "awaiting_approval")
          expect(next.payload.detail, runId).toMatch(/merge it on GitHub/);
      });
    }
  });

  it("a new artifact version goes back to verifying before its pass", () => {
    for (const [runId, list] of runs) {
      let status = "queued";
      for (const e of list) {
        if (e.type === "run.status_changed") status = e.payload.to;
        if (e.type === "gate.pass_started") expect(status, `${runId} ${e.id}`).toBe("verifying");
      }
    }
  });

  it("change.resolved ends the run: merged → succeeded, closed → rejected", () => {
    for (const [runId, list] of runs) {
      const i = list.findIndex((e) => e.type === "change.resolved");
      if (i === -1) continue;
      const resolved = list[i] as Extract<FactoryEvent, { type: "change.resolved" }>;
      const after = list.slice(i + 1).filter((e) => e.type === "run.status_changed");
      expect(
        after.map((e) => (e.payload as { to: string }).to),
        runId,
      ).toEqual([resolved.payload.resolution === "merged" ? "succeeded" : "rejected"]);
      expect(
        list.slice(i + 1).some((e) => e.type.startsWith("gate.")),
        runId,
      ).toBe(false);
    }
  });

  it("gives the ledger every outcome but abandoned, several task kinds, and pending open runs", () => {
    const entries = projectLedger(demoEvents()).filter((entry) => entry.verifyOnly);
    const outcomes = new Set(entries.map((e) => e.outcome.value));
    expect(outcomes).toEqual(
      new Set(["accepted_untouched", "accepted_after_edits", "rejected", "reverted", "pending"]),
    );
    expect(new Set(entries.map((e) => e.taskKind.value)).size).toBeGreaterThanOrEqual(5);
    expect(entries.some((e) => e.gates.some((g) => g.flaky))).toBe(true);
    const fingerprints = entries.flatMap((e) => e.gates.flatMap((g) => g.fingerprints));
    const counts = new Map<string, number>();
    for (const f of fingerprints) counts.set(f.fingerprint, (counts.get(f.fingerprint) ?? 0) + 1);
    expect(Math.max(...counts.values())).toBeGreaterThanOrEqual(3);
    const first = Date.parse(demoEvents()[0]?.occurredAt ?? "");
    const last = Date.parse(demoEvents().at(-1)?.occurredAt ?? "");
    expect(last - first).toBeGreaterThan(21 * 24 * 3600_000);
  });
});
