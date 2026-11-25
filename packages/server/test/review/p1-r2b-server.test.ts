/**
 * P1-R2b review proofs for @agentrail/server (docs/reviews/p1-r2b-codex-gemini-code.md).
 * Each test is skipped. Remove `.skip` to see it fail on the commented assertion.
 */
import { API_ROUTES, type Principal } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { DEMO_AGENT_RUN, demoAgent } from "../../src/demo-agent.ts";
import { memorySource, toEvents } from "../../src/index.ts";
import { demoApp, NOW, ORIGIN } from "../helpers.ts";

describe("P1-R2b server", () => {
  it.skip("SRV-01: the factory's owner can answer a question asked on an issue someone else filed", async () => {
    // `factory up` names the local owner after the OS user (packages/cli/src/up.ts, ownerFromOs).
    // Issue intake names the requester after the GitHub login (packages/intake/src/work.ts).
    const owner: Principal = { kind: "user", id: "localuser", displayName: "localuser" };
    const requester: Principal = { kind: "user", id: "octo-requester" };
    const runId = DEMO_AGENT_RUN;
    const stream = `run:${runId}`;
    const stage = { id: "plan", attempt: 1 };
    const system = { kind: "system" as const, component: "coordinator" };
    const source = memorySource(
      toEvents([
        ...demoAgent(NOW, owner).seed,
        {
          stream,
          actor: system,
          at: NOW,
          type: "run.input_requested",
          typeVersion: 1,
          payload: { runId, stage, questionId: "q_review", question: "Ten attempts or twenty?" },
        },
        {
          stream,
          actor: system,
          at: NOW,
          type: "run.status_changed",
          typeVersion: 1,
          payload: {
            runId,
            stage,
            from: "running",
            to: "awaiting_input",
            reason: "question_asked",
            // The engine waits on the work item's requester (packages/workflow/src/decide.ts:825)
            // and accepts an answer from the requester, the initiator or the owner (isSteerer).
            waiting: { owner: requester, deadline: new Date(NOW + 3_600_000).toISOString() },
          },
        },
      ]),
      { owner },
    );
    const item = (await source.inbox(owner)).find((entry) => entry.kind === "question");
    expect(item?.question?.text).toBe("Ten attempts or twenty?");
    // Got false: the Mac app's "Needs you" count and its notification skip the question.
    expect(item?.mine).toBe(true);
    // Got "Only the question owner can answer": the Inbox row's Answer button is disabled.
    expect(item?.actions.find((action) => action.id === "answer")?.disabledReason).toBeUndefined();
  });

  it.skip("SRV-02: every refusal code in the contract is answered as a 409 with its code", async () => {
    // `invalid_decision` is in ActionRefusal (packages/contracts/src/api.ts) and missing from the
    // server's own list (packages/server/src/requests.ts, `refusals`).
    const { request } = demoApp({
      coordinator: {
        submitWorkItem: async () => ({ ok: false, error: { code: "unused", message: "unused" } }),
        estimate: async () => ({ ok: false, error: { code: "unused", message: "unused" } }),
        act: async () => ({
          ok: false,
          error: { code: "invalid_decision", message: "The policy doesn't offer this decision." },
        }),
      },
    });
    const response = await request(API_ROUTES.runActions.replace(":id", "r_demo913"), {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ kind: "retry" }),
    });
    // Got 500 and no code: the web app shows a server error instead of the refusal.
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ ok: false, code: "invalid_decision" });
  });
});
