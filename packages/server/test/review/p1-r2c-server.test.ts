import type { FactoryEvent, GateRow, Principal } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { summaryOfRows } from "../../../verify/src/card.ts";
import { DEMO_AGENT_RUN, demoAgent } from "../../src/demo-agent.ts";
import { createProjection, summarizeGates, toEvents } from "../../src/index.ts";
import { isRefusal } from "../../src/requests.ts";
import { demoApp, ORIGIN, OWNER } from "../helpers.ts";

describe("p1-r2c server API, refusal mapping, capability probe, and projection parity", () => {
  it("[SYS-09] server recognizes invalid_decision as a 409 ActionRefusal instead of returning HTTP 500", async () => {
    expect(isRefusal("invalid_decision")).toBe(true);
    const { request } = demoApp({
      coordinator: {
        submitWorkItem: async () => ({ ok: false, error: { code: "unused", message: "unused" } }),
        estimate: async () => ({ ok: false, error: { code: "unused", message: "unused" } }),
        act: async () => ({
          ok: false,
          error: { code: "invalid_decision", message: "Policy does not accept github_review." },
        }),
      },
    });
    const runsRes = await request("/api/v0/runs");
    const runs = (await runsRes.json()) as { id: string }[];
    const runId = runs[0]?.id as string;

    const res = await request(`/api/v0/runs/${runId}/actions`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ kind: "retry" }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, code: "invalid_decision" });
  });

  it("[SYS-10] verify-only server advertises verify-only capabilities and does not answer 200 on GET /api/v0/work-items", async () => {
    const { request } = demoApp({
      actions: async () => ({ ok: true }),
    });
    const healthRes = await request("/api/v0/health");
    const health = (await healthRes.json()) as { capabilities?: string[] };
    expect(health.capabilities).toEqual(["verify"]);

    const workItemsRes = await request("/api/v0/work-items");
    expect(workItemsRes.status).toBe(501);
  });

  it("[SYS-11] Inbox does not offer retry on blocked:gate_failed agent runs and lets the factory owner answer another requester's question", () => {
    const requester: Principal = { kind: "user", id: "alice", displayName: "Alice" };
    const baseTime = "2026-11-25T10:00:00.000Z";
    const mk = (seq: number, type: FactoryEvent["type"], payload: unknown) => {
      const [event] = toEvents(
        [
          {
            at: Date.parse(baseTime),
            type,
            typeVersion: 1,
            stream: "run:r_1",
            actor: { kind: "system", component: "coordinator" },
            payload,
          },
        ],
        "local",
        seq,
      );
      if (!event) throw new Error("Missing event");
      return event;
    };

    const proj = createProjection({ owner: OWNER });
    proj.apply(
      mk(1, "work_item.created", {
        workItem: {
          id: "w_1",
          title: "Fix bug",
          source: { type: "github.issue", externalId: "#1" },
          requester,
          domain: "software",
          createdAt: baseTime,
        },
      }),
    );
    proj.apply(
      mk(2, "run.created", {
        runId: "r_1",
        workItemId: "w_1",
        template: { name: "dev.issue-to-pr", version: 1, digest: `sha256:${"1".repeat(64)}` },
        configDigest: `sha256:${"2".repeat(64)}`,
        initiator: requester,
      }),
    );
    const stage = { id: "implement", attempt: 1 };
    proj.apply(mk(3, "stage.started", { runId: "r_1", stage, kind: "agent" }));
    // 1. Blocked on gate_failed: engine refuses retry (decide.ts:1608), so Inbox must not offer retry.
    proj.apply(
      mk(4, "run.status_changed", {
        stage,
        runId: "r_1",
        from: "verifying",
        to: "blocked",
        reason: "gate_failed",
        detail: "tests failed",
        waiting: { owner: requester, deadline: "2026-12-02T10:00:00.000Z" },
        blocked: { gate: "tests", retriesUsed: 2 },
      }),
    );
    const blockedItem = proj.inbox(OWNER).find((i) => i.kind === "blocked");
    expect(blockedItem?.actions.map((a) => a.id)).not.toContain("retry");
    expect(blockedItem?.actions).toContainEqual({ id: "guide", label: "Guide" });

    // 2. Question owned by requester: engine allows factory owner to answer (decide.ts:1527),
    // so Inbox must not disable the answer button for OWNER.
    proj.apply(
      mk(5, "run.input_requested", {
        runId: "r_1",
        stage: { id: "implement", attempt: 1 },
        questionId: "q_1",
        question: "Which API version?",
      }),
    );
    proj.apply(
      mk(6, "run.status_changed", {
        runId: "r_1",
        from: "blocked",
        to: "awaiting_input",
        reason: "question",
        waiting: { owner: requester, deadline: "2026-12-02T10:00:00.000Z" },
      }),
    );
    const questionItem = proj.inbox(OWNER).find((i) => i.kind === "question");
    const answerAction = questionItem?.actions.find((a) => a.id === "answer");
    expect(questionItem?.mine).toBe(true);
    expect(answerAction).toEqual({ id: "answer", label: "Answer" });
  });

  it("[SYS-15] server summarizeGates matches verify summaryOfRows on shadow and not-run gates", () => {
    const hash = `sha256:${"a".repeat(64)}`;
    const rows: GateRow[] = [
      {
        name: "tests",
        kind: "command",
        enforcement: "hard_mandatory",
        state: "done",
        result: "fail",
        artifactHash: hash,
      },
      {
        name: "shadow_lint",
        kind: "command",
        enforcement: "shadow",
        state: "done",
        result: "pass",
        artifactHash: hash,
      },
      {
        name: "ai_review",
        kind: "llm_judge",
        enforcement: "advisory",
        state: "pending",
        summary: "Not run",
        artifactHash: hash,
      },
    ];
    expect(summarizeGates(rows)).toEqual(summaryOfRows(rows));
    expect(summarizeGates(rows)).toMatchObject({ total: 2, failed: 1, pending: 0 });
  });
});

describe("[SYS-22] approval projection", () => {
  function review(expiresAt: string) {
    const at = Date.parse("2026-11-25T10:00:00Z");
    const stream = `run:${DEMO_AGENT_RUN}`;
    const runId = DEMO_AGENT_RUN;
    const reviewer = { kind: "user" as const, id: "second-reviewer" };
    const approvalId = "test-review";
    const stage = { id: "review", attempt: 1 };
    const actor = { kind: "user" as const, id: OWNER.id };
    const common = { stream, at, actor, typeVersion: 1 };
    const { seed } = demoAgent(at, OWNER);
    const proj = createProjection({ owner: OWNER, now: () => at });
    for (const event of toEvents([
      ...seed,
      {
        ...common,
        type: "approval.requested",
        payload: {
          runId,
          approvalId,
          stage,
          expiresAt,
          policy: "review",
          bindsTo: [],
          quorum: [
            { group: "maintainer", required: 1, eligible: [OWNER] },
            { group: "reviewer", required: 1, eligible: [OWNER, reviewer] },
          ],
        },
      },
    ]))
      proj.apply(event);
    return {
      view: () => proj.getRun(runId, OWNER)?.approvals?.find((a) => a.approvalId === approvalId),
      decide(decision: "respond" | "approve", seq: number) {
        for (const event of toEvents(
          [
            {
              ...common,
              type: "approval.decided",
              payload: {
                runId,
                approvalId,
                stage,
                decision,
                channel: "web",
              },
            },
          ],
          "review",
          seq,
        ))
          proj.apply(event);
      },
    };
  }

  it("counts a decision with no group in only one eligible group", () => {
    const { view, decide } = review("2026-11-26T10:00:00Z");
    decide("approve", 1);
    expect(view()?.quorum.map((q) => q.approvals)).toEqual([1, 0]);
  });

  it("expires an open approval at its deadline", () => {
    const { view } = review("2026-11-25T10:00:00Z");
    expect(view()).toMatchObject({
      status: "expired",
      viewer: { canDecide: false, refusal: "already_decided" },
    });
  });

  it("allows and projects an approval from the same person after a response", () => {
    const { view, decide } = review("2026-11-26T10:00:00Z");
    decide("respond", 1);
    expect(view()?.viewer).toEqual({ canDecide: true });
    decide("approve", 2);
    expect(view()?.decisions.map((d) => d.decision)).toEqual(["respond", "approve"]);
    expect(view()?.viewer.canDecide).toBe(false);
  });
});
