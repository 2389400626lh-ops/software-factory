// P1-F5: engine behaviour behind the Milestone 1b review findings that the review tests in
// test/review don't pin down on their own (docs/reviews/p1-r2a-claude-code.md, p1-r2b, p1-r2c).
import { approvalPolicies } from "@agentrail/approvals";
import type { FactoryEvent, Principal } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { budgetPolicy } from "../../budgets/src/index.ts";
import { type FactoryDocument, gitChangeOf, questionOptions } from "../src/index.ts";
import { agent, requester, reviewer, setup } from "./fixture.ts";

function overlay(spec: Record<string, unknown>): FactoryDocument {
  return {
    file: ".factory/workflows/fixes.yaml",
    data: {
      apiVersion: "factory/v1beta1",
      kind: "WorkflowTemplate",
      metadata: { name: "fixes.fixture", version: 1 },
      extends: "dev.issue-to-pr@1",
      spec,
    },
  };
}
const ofType = <T extends FactoryEvent["type"]>(events: FactoryEvent[], type: T) =>
  events.filter((e): e is Extract<FactoryEvent, { type: T }> => e.type === type);
const HOUR = 3_600_000;

async function reachGates(t: Awaited<ReturnType<typeof setup>>, id: string) {
  for (let i = 0; i < 20 && (await t.view(id)).current.kind !== "gates"; i++) {
    await t.scheduler.tick();
    while (t.scheduler.inFlight()) await new Promise((r) => setTimeout(r, 1));
  }
  const v = await t.view(id);
  if (v.current.kind !== "gates") throw Error("fixture did not reach verification");
  return v;
}

describe("decisions (SYS-20, ID-01)", () => {
  it("lets the requester withdraw with a rejection, and only with a written reason", async () => {
    const t = await setup({ approvals: approvalPolicies() });
    const id = await t.submit();
    await t.drain();
    expect((await t.view(id)).status).toBe("awaiting_approval");
    expect(await t.decide(id, "reject", requester, "No.")).toMatchObject({
      ok: false,
      error: { code: "reason_required" },
    });
    expect(await t.decide(id, "approve", requester)).toMatchObject({
      ok: false,
      error: { code: "separation_of_duties" },
    });
    expect((await t.decide(id, "reject", requester, "Not needed any more.")).ok).toBe(true);
    expect((await t.view(id)).status).toBe("rejected");
  });

  it("keeps the factory's own account out of review under a person's kind", async () => {
    const alias: Principal = { kind: "user", id: agent.id.toUpperCase() };
    const t = await setup({ approvers: [alias, reviewer] });
    const id = await t.submit();
    await t.drain();
    expect(await t.decide(id, "approve", alias)).toMatchObject({
      ok: false,
      error: { code: "separation_of_duties" },
    });
  });
});

describe("escalation (APR-03)", () => {
  it("lets the escalation's backup decide", async () => {
    const t = await setup({
      docs: [
        overlay({
          approvals: {
            review: {
              timeout: { escalate_after: "1h", escalate_to: { static: [`user:${reviewer.id}`] } },
            },
          },
        }),
      ],
      approvals: approvalPolicies(),
    });
    const id = await t.submit({ workflow: "fixes.fixture" });
    await t.drain();
    expect(await t.decide(id, "approve", reviewer)).toMatchObject({
      ok: false,
      error: { code: "not_eligible" },
    });
    t.clock.now += HOUR;
    await t.drain();
    const v = await t.view(id);
    const approval = Object.values(v.approvals).at(-1);
    expect(approval?.quorum.flatMap((q) => q.eligible ?? [])).toContainEqual(reviewer);
    expect((await t.decide(id, "approve", reviewer)).ok).toBe(true);
    await t.drain();
    expect((await t.view(id)).status).toBe("succeeded");
    expect((await t.checkLog()).matches).toBe(true);
  });
});

describe("budgets (BUD-01)", () => {
  it("doesn't count the hours a run waits for a person against its time budget", async () => {
    const t = await setup({ triage: { risk: "medium" }, budget: budgetPolicy() });
    const id = await t.submit();
    await t.drain();
    expect((await t.view(id)).current).toMatchObject({ stage: { id: "plan_review" } });
    t.clock.now += 3 * HOUR;
    expect((await t.decide(id, "approve", requester)).ok).toBe(true);
    await t.drain();
    expect((await t.view(id)).status).toBe("awaiting_approval");
    const implement = t.executor.requests.find((r) => r.stage.id === "implement");
    // Two agent minutes (triage, plan) of the 60, whatever the clock says.
    expect(implement?.limits.maxMinutes).toBe(58);
  });

  it("grants a fresh time allowance on retry, recorded with who granted it", async () => {
    const t = await setup({
      docs: [overlay({ defaults: { limits: { max_cost_usd: 15, max_minutes: 1 } } })],
      budget: budgetPolicy(),
    });
    const id = await t.submit({ workflow: "fixes.fixture" });
    await t.drain();
    expect((await t.view(id)).current).toMatchObject({
      kind: "blocked",
      reason: "budget_exceeded",
      stage: { id: "implement" },
    });
    expect((await t.act(id, { kind: "retry" }, requester)).ok).toBe(true);
    await t.drain();
    expect((await t.view(id)).status).toBe("awaiting_approval");
    const renewed = ofType(await t.events(id), "run.status_changed").find(
      (e) => e.payload.reason === "time_budget_renewed",
    );
    expect(renewed?.actor).toEqual({ kind: "user", id: requester.id });
    expect(t.executor.requests.find((r) => r.stage.id === "implement")?.limits.maxMinutes).toBe(1);
    expect((await t.checkLog()).matches).toBe(true);
  });
});

describe("gate passes (RERUN-01, REC-01)", () => {
  it("re-runs every gate fresh when the scheduler lost a named rerun in a restart", async () => {
    const t = await setup({ gates: ["error"] });
    const id = await t.submit();
    await t.drain();
    expect(await t.act(id, { kind: "rerun_gate", gate: "nope" }, requester)).toMatchObject({
      ok: false,
      error: { code: "not_applicable" },
    });
    expect((await t.act(id, { kind: "rerun_gate", gate: "tests" }, requester)).ok).toBe(true);
    const restarted = await setup({ store: t.store, blobs: t.blobs, gates: ["satisfied"] });
    await restarted.drain();
    expect(restarted.gates.requests[0]?.rerun).toEqual([]);
    expect((await restarted.view(id)).status).toBe("awaiting_approval");
  });

  it("sends a failed pass recorded before a restart back to the agent, naming the gates", async () => {
    const t = await setup({ gates: ["failed"] });
    const id = await t.submit();
    const v = await reachGates(t, id);
    const cur = v.current as Extract<typeof v.current, { kind: "gates" }>;
    const change = gitChangeOf(v);
    if (!change) throw Error("no change");
    await t.gates.run(
      {
        runId: id,
        stage: cur.stage,
        passId: cur.passId,
        change,
        gates: ["protected_paths", "tests"],
        workItem: v.workItem,
      },
      new AbortController().signal,
    );
    const restarted = await setup({ store: t.store, blobs: t.blobs, gates: ["satisfied"] });
    await restarted.drain();
    const retry = restarted.executor.requests.find((r) => r.stage.id === "implement");
    expect(retry?.stage.attempt).toBe(2);
    expect(retry?.feedback?.cause).toBe("gate_failed");
    expect(retry?.feedback?.text).toContain("protected_paths failed on");
    expect(restarted.gates.requests.map((r) => r.passId)).not.toContain(cur.passId);
    expect((await restarted.view(id)).status).toBe("awaiting_approval");
  });
});

describe("questions (SYS-12)", () => {
  it("offers choices only when there are at least two real ones", () => {
    expect(questionOptions(["yes"])).toBeUndefined();
    expect(questionOptions([" yes ", "", "yes", "no", 3])).toEqual(["yes", "no"]);
    expect(questionOptions(undefined)).toBeUndefined();
  });
});
