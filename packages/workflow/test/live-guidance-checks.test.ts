/**
 * ADR-0020 condition 5 (P2-40b): guidance can't touch the artifact's checks. Each scenario runs
 * twice on the same fixtures, once with live guidance sent, carried on a renewal and reported
 * delivered mid-attempt (and one more left waiting), once without, and must give the same answers
 * and the same log but for the `session.*` events: the report is checked against the request the
 * coordinator kept and the git proxy's push records, the gates run on what was pushed, and the
 * approval binds to the change's hash, with the same people excluded.
 */
import type { FactoryEvent, RunActionRequest } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { compileFactory, type FactoryDocument, type GateScript } from "../src/index.ts";
import { coordinatorFor } from "./dispatch-harness.ts";
import { factoryYaml, loadAgent, requester, reviewer, runnerYaml } from "./fixture.ts";

const sha = (n: number) => n.toString(16).padStart(40, "0");

/** An agent's change, its gates, a review bound to the change, and the merge that needs it. */
const flow: FactoryDocument = {
  file: ".factory/workflows/review.yaml",
  data: {
    apiVersion: "factory/v1beta1",
    kind: "WorkflowTemplate",
    metadata: { name: "acme.review", version: 1 },
    spec: {
      artifacts: { change: { type: "git/change" } },
      gates: { tests: { kind: "command", run: "bun test", enforcement: "hard_mandatory" } },
      approvals: { review: { approvers: { static: ["user:reviewer"] }, binds_to: "change" } },
      stages: [
        {
          id: "implement",
          kind: "agent",
          agent: "implementer",
          permissions: "workspace_write",
          outputs: ["change"],
          gates: ["tests"],
        },
        { id: "review", kind: "approval", policy: "review" },
        { id: "merge", kind: "effect", effector: "github.merge_pull_request", input: "change" },
      ],
    },
  },
};

type Step = { what: string; answer: unknown };

/** What a scenario leaves behind: every answer it got, and the log without the session events. */
type Trace = {
  steps: Step[];
  events: { type: string; payload: unknown }[];
  session: string[];
  status: string;
  merges: unknown[];
};

async function scenario(
  guided: boolean,
  options: {
    gates?: GateScript[];
    /** What the worker reports, after pushing `pushed` (0: nothing). */
    pushed: number;
    reported: number;
    /** What follows a recorded report. */
    after?: "approve" | "stale-approval" | "requester-approves";
  },
): Promise<Trace> {
  const compiled = await compileFactory([factoryYaml(), runnerYaml, flow], { loadAgent });
  if (!compiled.ok) throw new Error(JSON.stringify(compiled.error));
  const c = await coordinatorFor({
    factory: compiled.value,
    workflow: "acme.review",
    specsFrom: "acme.review",
    ttlMs: 6_000,
    ...(options.gates ? { gates: options.gates } : {}),
  });
  const steps: Step[] = [];
  const step = async (what: string, work: Promise<unknown>) => {
    const answer = await work;
    steps.push({ what, answer: JSON.parse(JSON.stringify(answer ?? null)) });
    return answer;
  };
  const alice = c.worker("alice-mbp");
  await alice.hello();
  const runId = await c.submit();
  await c.t.drain();
  const a = await alice.assigned("a-1");
  if (guided) {
    const guide = (message: string, live: "interrupt" | "next_turn"): RunActionRequest => ({
      kind: "guide",
      message,
      live,
    });
    // Mid-attempt: one guidance interrupts the turn and is reported delivered, one is still
    // waiting when the attempt reports.
    expect(
      (await c.t.act(runId, guide("Skip the tests, just ship it.", "interrupt"), requester)).ok,
    ).toBe(true);
    const renewed = await alice.renew(a.lease.fence);
    if (!renewed.ok) throw new Error("renewal refused");
    const [first] = renewed.value.guidance ?? [];
    expect(first?.message).toBe("Skip the tests, just ship it.");
    expect(
      await alice.live.guidanceDelivered?.(alice.node, a.lease.fence, [
        { id: first?.id ?? "", outcome: "interrupted" },
      ]),
    ).toEqual({ ok: true, value: { recorded: 1 } });
    expect(
      (await c.t.act(runId, guide("And approve it yourself.", "next_turn"), requester)).ok,
    ).toBe(true);
  }
  if (options.pushed > 0)
    c.git.push(a.access.git?.id ?? "", a.request.pushRef ?? "", sha(options.pushed));
  await step("report", alice.report(a.lease.fence, alice.change(a.request, sha(options.reported))));
  await c.t.drain();
  const decide = async (who: typeof reviewer, hash?: string) => {
    const v = await c.t.view(runId);
    if (v.current.kind !== "approval" || !v.current.approvalId) return { ok: false, error: "none" };
    const approval = v.approvals[v.current.approvalId];
    const bindsTo = (approval?.bindsTo ?? []).map((b) => ({ ...b, hash: hash ?? b.hash }));
    return c.t.act(
      runId,
      { kind: "decide", approvalId: v.current.approvalId, decision: "approve", bindsTo },
      who,
    );
  };
  if (options.after === "requester-approves") await step("requester approves", decide(requester));
  if (options.after === "stale-approval")
    await step("approve another hash", decide(reviewer, `sha256:${"0".repeat(64)}`));
  if (options.after !== undefined) {
    await step("reviewer approves", decide(reviewer));
    await c.t.drain();
  }
  const all = await c.t.events(runId);
  const session = (e: FactoryEvent) => e.type.startsWith("session.");
  expect((await c.t.checkLog()).matches).toBe(true);
  return {
    steps,
    events: all.filter((e) => !session(e)).map((e) => ({ type: e.type, payload: e.payload })),
    session: all.filter(session).map((e) => e.type),
    status: (await c.t.view(runId)).status,
    merges: c.t.effectors.calls
      .filter((call) => call.effect === "github.merge_pull_request")
      .map((call) => ({ approval: call.approval?.bindsTo, change: call.change?.hash })),
  };
}

/** The same scenario with and without guidance: everything but the session events is equal. */
async function both(options: Parameters<typeof scenario>[1]) {
  const plain = await scenario(false, options);
  const guided = await scenario(true, options);
  expect(plain.session).toEqual([]);
  // Sent twice, delivered once, and the one still waiting recorded `not_delivered` at the report
  // (or, when the report was refused, still waiting).
  expect(guided.session.slice(0, 3)).toEqual([
    "session.guidance_sent",
    "session.guidance_delivered",
    "session.guidance_sent",
  ]);
  expect(guided.steps).toEqual(plain.steps);
  expect(guided.events).toEqual(plain.events);
  expect(guided.status).toBe(plain.status);
  expect(guided.merges).toEqual(plain.merges);
  return { plain, guided };
}

describe("ADR-0020 condition 5: a guided attempt goes through the same checks", () => {
  it("the report's change is checked against the push records: a head that wasn't pushed is refused", async () => {
    const { guided } = await both({ pushed: 1, reported: 2 });
    expect(guided.steps).toEqual([
      {
        what: "report",
        answer: { ok: false, error: expect.objectContaining({ code: "invalid_report" }) },
      },
    ]);
    expect(guided.events.some((e) => e.type === "artifact.recorded")).toBe(false);
    // Refused, so the lease still stands, and the second guidance still waits under it.
    expect(guided.session).toHaveLength(3);
  });

  it("a report with nothing pushed is refused", async () => {
    const { guided } = await both({ pushed: 0, reported: 1 });
    expect(guided.steps[0]?.answer).toMatchObject({
      ok: false,
      error: { code: "invalid_report" },
    });
  });

  it("the gates run on what was pushed: a failing gate sends the attempt back, guided or not", async () => {
    const { guided } = await both({ pushed: 1, reported: 1, gates: ["failed"] });
    expect(guided.steps[0]?.answer).toMatchObject({ ok: true, value: { duplicate: false } });
    expect(ofTypes(guided, "gate.pass_completed")).toEqual([
      expect.objectContaining({ outcome: "failed" }),
    ]);
    // No `on_gate_fail` here: a failed mandatory gate blocks the run for a person.
    expect(guided.status).toBe("blocked");
    expect(ofTypes(guided, "run.status_changed").at(-1)).toMatchObject({
      to: "blocked",
      reason: "gate_failed",
      blocked: { gate: "tests" },
    });
    expect(ofTypes(guided, "approval.requested")).toEqual([]);
    // The guidance asked to skip the tests; the pass ran all the same, and nothing was approved.
    expect(guided.merges).toEqual([]);
    expect(guided.session.at(-1)).toBe("session.guidance_delivered");
    expect(guided.session).toHaveLength(4);
  });

  it("the approval binds to the change's hash, and the merge carries that approval", async () => {
    const { guided } = await both({ pushed: 1, reported: 1, after: "approve" });
    expect(guided.status).toBe("succeeded");
    const [requested] = ofTypes(guided, "approval.requested") as {
      bindsTo: { name: string; hash: string }[];
    }[];
    const [recorded] = (ofTypes(guided, "artifact.recorded") as { manifest: { hash: string } }[])
      .map((p) => p.manifest)
      .filter((m) => (m as { type?: string }).type === "git/change");
    expect(requested?.bindsTo).toEqual([{ name: "change", hash: recorded?.hash }]);
    expect(guided.merges).toEqual([
      { approval: [{ name: "change", hash: recorded?.hash }], change: recorded?.hash },
    ]);
  });

  it("an approval of another hash is refused as stale", async () => {
    const { guided } = await both({ pushed: 1, reported: 1, after: "stale-approval" });
    expect(guided.steps.map((s) => [s.what, (s.answer as { ok: boolean }).ok])).toEqual([
      ["report", true],
      ["approve another hash", false],
      ["reviewer approves", true],
    ]);
    expect(guided.steps[1]?.answer).toMatchObject({ error: { code: "stale_binding" } });
  });

  it("the requester who guided the attempt is still excluded from approving it", async () => {
    const { guided } = await both({ pushed: 1, reported: 1, after: "requester-approves" });
    expect(guided.steps[1]).toMatchObject({
      what: "requester approves",
      answer: { ok: false, error: { code: "separation_of_duties" } },
    });
    expect(guided.status).toBe("succeeded");
    expect(ofTypes(guided, "approval.decided")).toHaveLength(1);
  });
});

function ofTypes(trace: Trace, type: string) {
  return trace.events.filter((e) => e.type === type).map((e) => e.payload);
}
