import type { FactoryEvent, GateRow, Principal } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { summaryOfRows } from "../../../verify/src/card.ts";
import { createApp, createProjection, memorySource, summarizeGates } from "../../src/index.ts";
import { isRefusal } from "../../src/requests.ts";
import { demoApp, ORIGIN, OWNER, PORT } from "../helpers.ts";

describe("p1-r2c server API, refusal mapping, capability probe, and projection parity", () => {
  it.skip("[SYS-09] server recognizes invalid_decision as a 409 ActionRefusal instead of returning HTTP 500", async () => {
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

  it.skip("[SYS-10] verify-only server advertises verify-only capabilities and does not answer 200 on GET /api/v0/work-items", async () => {
    const { request } = demoApp({
      actions: async () => ({ ok: true }),
    });
    const healthRes = await request("/api/v0/health");
    const health = (await healthRes.json()) as { capabilities?: string[] };
    expect(health.capabilities).toEqual(["verify"]);

    const workItemsRes = await request("/api/v0/work-items");
    expect(workItemsRes.status).toBe(501);
  });

  it.skip("[SYS-11] Inbox does not offer retry on blocked:gate_failed agent runs and lets the factory owner answer another requester's question", () => {
    const requester: Principal = { kind: "user", id: "alice", displayName: "Alice" };
    const baseTime = "2026-11-25T10:00:00.000Z";
    const mk = (seq: number, type: string, payload: unknown): FactoryEvent =>
      ({
        id: `local:${seq}`,
        node: "local",
        seq,
        hlc: `000000000000000${seq}-0000-local`,
        type,
        typeVersion: 1,
        stream: "run:r_1",
        actor: { kind: "system", component: "coordinator" },
        occurredAt: baseTime,
        payload,
      }) as FactoryEvent;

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
    // 1. Blocked on gate_failed: engine refuses retry (decide.ts:1608), so Inbox must not offer retry.
    proj.apply(
      mk(3, "run.status_changed", {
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

    // 2. Question owned by requester: engine allows factory owner to answer (decide.ts:1527),
    // so Inbox must not disable the answer button for OWNER.
    proj.apply(
      mk(4, "run.input_requested", {
        runId: "r_1",
        stage: { id: "implement", attempt: 1 },
        questionId: "q_1",
        question: "Which API version?",
      }),
    );
    proj.apply(
      mk(5, "run.status_changed", {
        runId: "r_1",
        from: "blocked",
        to: "awaiting_input",
        reason: "question",
        waiting: { owner: requester, deadline: "2026-12-02T10:00:00.000Z" },
      }),
    );
    const questionItem = proj.inbox(OWNER).find((i) => i.kind === "question");
    const answerAction = questionItem?.actions.find((a) => a.id === "answer");
    expect(answerAction?.disabledReason).toBeUndefined();
  });

  it.skip("[SYS-15] server summarizeGates matches verify summaryOfRows on shadow and not-run gates", () => {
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
    const notRun = new Set(["ai_review"]);
    expect(summarizeGates(rows, notRun)).toEqual(summaryOfRows(rows));
  });
});

// Keep imports used for verify-only sanity
void createApp;
void memorySource;
void PORT;
