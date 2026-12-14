import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { pollingBudgetMs, retryDelayMs } from "../src/agentrail/client.ts";
import { createAgentrailEvaluator, SIMULATION_KIND, simulationPlan } from "../src/index.ts";
import { decode, evidenceRecorder, gateContext } from "./harness.ts";

const workflowId = "10000000-0000-4000-8000-000000000001";
const scenarioId = "20000000-0000-4000-8000-000000000002";
const agentModelId = "30000000-0000-4000-8000-000000000003";
const id = "40000000-0000-4000-8000-000000000004";
const workspace = {
  quota: { used: 0, limit: null },
  products: [{ key: "demo", isDefault: true }],
  agentModels: [{ id: agentModelId }],
};
const job = "Create a trial";
const workflow = {
  id: workflowId,
  ready: true,
  paused: false,
  goal: { job, outcome: "Trial created" },
  productKey: "demo",
  surface: "web_app",
};
const scenario = {
  browser: true,
  id: scenarioId,
  workflowId,
  kind: "named",
  ask: job,
  paused: false,
  persona: null,
  judgeInstructions: null,
  agentModelIds: [agentModelId],
};
const launch = { executions: [{ id, scenarioId, agentModelId }], skipped: [] };
const execution = {
  id,
  scenarioId,
  workflowId,
  status: "finished",
  currentAttempt: 2,
  usage: { costUsd: "0.0123" },
};
const verdict = {
  attempt: 2,
  askType: "job",
  state: "judged",
  judgingStatus: "judged",
  recordComplete: true,
  runValidity: "valid",
  recordObservability: "complete",
  conclusion: { kind: "done_expected_route", tone: "positive" },
  sections: [],
};
const saved = { scenario_id: scenarioId };
function fixture(
  replies: unknown[],
  options: Record<string, unknown> = saved,
  launchDir?: string,
  timedOut: string[] = [],
) {
  const { stored, evidence } = evidenceRecorder();
  const ctx = gateContext(
    { kind: SIMULATION_KIND, enforcement: "advisory", with: { target: "deployed", ...options } },
    { evidence },
  );
  const calls: {
    path: string;
    body: unknown;
    headers: Headers;
    redirect?: RequestInit["redirect"];
  }[] = [];
  const evaluator = createAgentrailEvaluator(
    {
      apiKey: "test-token-agentrail",
      pollMs: 0,
      ...(launchDir && { launchDir }),
      async fetch(url, init) {
        calls.push({
          path: url.href,
          body: init.body ? JSON.parse(String(init.body)) : undefined,
          headers: new Headers(init.headers),
          redirect: init.redirect,
        });
        const reply = replies.shift();
        const r = typeof reply === "function" ? await reply() : reply;
        if (r === undefined) throw new Error("Unexpected request");
        if (r instanceof Error) throw r;
        return r instanceof Response ? r : Response.json(r);
      },
    },
    "pass-1",
    timedOut.length ? new Map([[ctx.gate.name, { timedOut }]]) : undefined,
  );
  return { calls, stored, ctx, run: () => evaluator.evaluate(ctx) };
}
const savedSteps = [workspace, scenario, workflow, launch, execution];

describe("Agentrail simulation gate", () => {
  it("creates a workflow and scenario, waits for readiness and judging, and records just the selected attempt", async () => {
    const f = fixture(
      [
        workspace,
        { items: [{ workflow: { ...workflow, ready: false }, created: true }] },
        workflow,
        { items: [], nextCursor: null },
        scenario,
        launch,
        { ...execution, status: "running" },
        execution,
        { ...verdict, state: "not_judged", judgingStatus: "queued" },
        verdict,
      ],
      { job, surface: "web_app" },
    );
    const result = await f.run();
    expect(result).toMatchObject({ result: "pass", costUsd: 0.0123, metrics: { attempt: 2 } });
    expect(result.evidence?.[0]?.url).toBe(`https://app.agentrail.co/executions/${id}?attempt=2`);
    expect(f.calls.map((c) => c.path)).toEqual(
      [
        "workspace",
        "workflows",
        `workflows/${workflowId}`,
        `scenarios?workflowId=${workflowId}&limit=100`,
        "scenarios",
        "executions",
        `executions/${id}`,
        `executions/${id}`,
        `executions/${id}/result?attempt=2`,
        `executions/${id}/result?attempt=2`,
      ].map((path) => `https://api.agentrail.co/v1/${path}`),
    );
    expect(
      f.calls.every(
        (c) =>
          c.redirect === "error" &&
          c.headers.get("authorization") === "Bearer test-token-agentrail",
      ),
    ).toBe(true);
    expect(f.calls[1]?.body).toEqual({ job, productKey: "demo", surfaces: ["web_app"] });
    expect(f.calls[4]?.body).toEqual({
      kind: "named",
      workflowId,
      ask: job,
      judgeInstructions: null,
    });
    expect(f.calls[5]?.body).toEqual({ scenarioIds: [scenarioId], agentModelIds: [agentModelId] });
    expect(JSON.parse(decode(f.stored[0]?.content ?? ""))).toMatchObject({
      workflowId,
      scenarioId,
      executionId: id,
      agentModelId,
      attempt: 2,
      result: "pass",
    });
    expect(JSON.stringify(f.stored)).not.toContain("test-token");
  });
  it("reuses an exact matching scenario across pages without overwriting a different rubric", async () => {
    const f = fixture(
      [
        workspace,
        workflow,
        { items: [{ ...scenario, judgeInstructions: "other" }], nextCursor: "a+b" },
        { items: [scenario], nextCursor: null },
        launch,
        execution,
        verdict,
      ],
      { workflow_id: workflowId, ask: job },
    );
    expect((await f.run()).result).toBe("pass");
    expect(f.calls[3]?.path).toContain("&cursor=a%2Bb");
    expect(f.calls.filter((c) => c.body)).toHaveLength(1);
  });
  it("resumes after a network error without relaunching, and redacts external evidence", async () => {
    const f = fixture([
      ...savedSteps,
      new Error("test-token-private"),
      execution,
      {
        ...verdict,
        conclusion: { kind: "not_reached", tone: "negative", label: "test-token-private" },
        sections: [
          {
            kind: "product_error",
            state: "judged",
            items: [{ faultClass: "product_bug", value: "HTTP 502 test-token-private" }],
          },
        ],
      },
    ]);
    const error = await f.run();
    expect(error).toMatchObject({
      result: "error",
      costUsd: 0.0123,
      metrics: { cost_usd: 0.0123 },
    });
    const final = await f.run();
    expect(final).toMatchObject({ result: "fail", costUsd: 0, metrics: { cost_usd: 0.0123 } });
    expect(final.findings?.[0]?.message).toContain("HTTP 502");
    expect(JSON.stringify([error, final, f.stored])).not.toContain("test-token-private");
    expect(f.calls.filter((c) => c.body)).toHaveLength(1);
  });
  for (const [name, change] of Object.entries({
    partial: { judgingStatus: "partial" },
    invalid: { runValidity: "excluded_infra" },
    missing: { recordComplete: null },
    observability: { recordObservability: "partial_network" },
    comparison: { askType: "comparison" },
    skipped: { state: "not_judged", judgingStatus: "skipped" },
    assisted: { conclusion: { kind: "done_needed_person", tone: "positive" } },
    alternate: { conclusion: { kind: "done_other_route", tone: "positive" } },
    unknown: { conclusion: { kind: "future", tone: "positive" } },
    expired: {
      conclusion: { kind: "not_reached", tone: "negative" },
      sections: [
        {
          kind: "first_error",
          state: "judged",
          items: [{ faultClass: "stale_credential", value: "expired" }],
        },
      ],
    },
  }))
    it(`does not infer a pass or a product failure for ${name}`, async () => {
      expect((await fixture([...savedSteps, { ...verdict, ...change }]).run()).result).toBe(
        "inconclusive",
      );
    });
  it("selects a single default model for an unassigned scenario", async () => {
    const f = fixture([
      { ...workspace, agentModels: [{ id: workflowId }, { id: agentModelId }] },
      { ...scenario, agentModelIds: [] },
      workflow,
      {
        harnesses: [
          {
            models: [
              { id: workflowId, isDefault: false },
              { id: agentModelId, isDefault: true },
            ],
          },
        ],
      },
      launch,
      execution,
      verdict,
    ]);
    expect((await f.run()).result).toBe("pass");
    expect(f.calls[3]?.path).toBe("https://api.agentrail.co/v1/models");
    expect(f.calls[4]?.body).toMatchObject({ agentModelIds: [agentModelId] });
  });
  it("checks quota before creating a workflow", async () => {
    const f = fixture([{ ...workspace, quota: { used: 2, limit: 2 } }], {
      job,
      surface: "web_app",
    });
    expect((await f.run()).summary).toContain("allowance");
    expect(f.calls).toHaveLength(1);
  });
  it("allows an alternate route only by explicit policy", async () => {
    expect(
      (
        await fixture(
          [
            ...savedSteps,
            { ...verdict, conclusion: { kind: "done_other_route", tone: "positive" } },
          ],
          { ...saved, allow_alternate_route: true },
        ).run()
      ).result,
    ).toBe("pass");
  });
  for (const [name, replies] of Object.entries({
    auth: [new Response("test-token-private", { status: 401 })],
    invalid: [{}],
    paused: [workspace, { ...scenario, paused: true }],
    skipped: [workspace, scenario, workflow, { ...launch, skipped: [{}] }],
    attempt: [...savedSteps, { ...verdict, attempt: 1 }],
  }))
    it(`rejects ${name} responses`, async () => {
      const r = await fixture([...replies]).run();
      expect(r.result).toBe("error");
      expect(JSON.stringify(r)).not.toContain("test-token-private");
    });
  it("rejects a mismatched scenario before reading any verdict", async () => {
    const f = fixture([
      workspace,
      scenario,
      workflow,
      launch,
      { ...execution, scenarioId: id },
      verdict,
    ]);
    expect(await f.run()).toMatchObject({
      result: "error",
      summary: "Agentrail execution did not match the requested workflow and scenario.",
    });
    expect(f.calls.some((c) => c.path.includes("/result"))).toBe(false);
  });
  it("rejects mandatory deployed checks before contacting Agentrail", async () => {
    for (const enforcement of ["hard_mandatory", "soft_mandatory"] as const) {
      const f = fixture([...savedSteps, verdict]);
      f.ctx.gate.spec.enforcement = enforcement;
      expect((await f.run()).summary).toContain("advisory or shadow");
      expect(f.calls).toHaveLength(0);
    }
  });
  it("starts a fresh launch if the timed-out pass never saved an intent", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf90-rail-"));
    try {
      const f = fixture([...savedSteps, verdict], saved, dir, ["before-launch"]);
      expect((await f.run()).result).toBe("pass");
      expect(JSON.parse(decode(f.stored[0]?.content ?? "")).passId).toBe("pass-1");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("keeps the first saved model when another evaluator resolves the same key concurrently", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf90-rail-"));
    try {
      const otherModel = "50000000-0000-4000-8000-000000000005";
      const first = fixture(
        [workspace, scenario, workflow, new Error("lost response")],
        saved,
        dir,
      );
      const late = fixture(
        [
          { ...workspace, agentModels: [{ id: otherModel }] },
          { ...scenario, agentModelIds: [otherModel] },
          async () => {
            // Both readers missed the file. The first writer launches before this one saves.
            await first.run();
            return workflow;
          },
          launch,
          execution,
          verdict,
        ],
        saved,
        dir,
      );
      const result = await late.run();
      expect(first.calls[3]?.body).toEqual({
        scenarioIds: [scenarioId],
        agentModelIds: [agentModelId],
      });
      expect(late.calls[3]?.body).toEqual(first.calls[3]?.body);
      expect(late.calls[3]?.headers.get("Idempotency-Key")).toBe(
        first.calls[3]?.headers.get("Idempotency-Key"),
      );
      expect(result.result).toBe("pass");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("retries saving the execution ID without another POST when report storage also fails", async () => {
    const root = await mkdtemp(join(tmpdir(), "sf90-rail-"));
    const dir = join(root, "launches");
    const backup = join(root, "saved");
    try {
      const f = fixture(
        [
          workspace,
          scenario,
          workflow,
          async () => {
            await rename(dir, backup);
            await writeFile(dir, "unavailable");
            return launch;
          },
          execution,
          verdict,
        ],
        saved,
        dir,
      );
      f.ctx.evidence = {
        async put() {
          throw new Error("storage unavailable");
        },
      };
      const failed = await f.run();
      expect(failed.summary).toContain("Cannot save");
      expect(failed.metrics?.launch_unconfirmed).toBe(1);
      await rm(dir);
      await rename(backup, dir);
      expect((await f.run()).metrics?.launch_unconfirmed).toBe(0);
      expect(f.calls.filter((c) => c.path.endsWith("/executions"))).toHaveLength(1);
      const resumed = fixture([execution, verdict], saved, dir);
      expect((await resumed.run()).result).toBe("pass");
      expect(resumed.calls[0]?.path).toBe(`https://api.agentrail.co/v1/executions/${id}`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  it("resumes an acknowledged execution after restarting with a state directory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sf90-rail-"));
    try {
      const first = fixture([...savedSteps, new Error("offline")], saved, dir);
      expect((await first.run()).result).toBe("error");
      const resumed = fixture([execution, verdict], saved, dir);
      expect((await resumed.run()).result).toBe("pass");
      expect(resumed.calls.map((c) => c.path)).toEqual([
        `https://api.agentrail.co/v1/executions/${id}`,
        `https://api.agentrail.co/v1/executions/${id}/result?attempt=2`,
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  it("retains known spend once even when both verdict reads and report writes fail", async () => {
    const f = fixture([...savedSteps, new Error("offline"), execution, new Error("offline")]);
    f.ctx.evidence = {
      async put() {
        throw new Error("test-token-private");
      },
    };
    const first = await f.run();
    const last = await f.run();
    expect(first.costUsd).toBe(0.0123);
    expect(last.costUsd).toBe(0);
    for (const r of [first, last]) {
      expect(r.result).toBe("error");
      expect(r.metrics?.cost_usd).toBe(0.0123);
      expect(r.evidence).toBeUndefined();
      expect(r.summary).toContain("could not store");
      expect(JSON.stringify(r)).not.toContain("test-token-private");
    }
  });
  it("keeps an inconclusive result if the deadline expires and evidence storage fails", async () => {
    const f = fixture([
      ...savedSteps,
      new Response(null, { status: 429, headers: { "Retry-After": "30" } }),
    ]);
    f.ctx.gate.timeoutMs = 200;
    f.ctx.evidence = {
      async put() {
        throw new Error("private detail");
      },
    };
    const result = await f.run();
    expect(result).toMatchObject({ result: "inconclusive", costUsd: 0.0123 });
    expect(result.summary).toContain("deadline");
    expect(result.summary).toContain("could not store");
    expect(result.evidence).toBeUndefined();
  });
  it("uses the engine timer ceiling before reserving time for reporting", () => {
    expect(pollingBudgetMs(30 * 86400000)).toBe(2147483647 - 1000);
    expect(pollingBudgetMs(30000)).toBe(29000);
    expect(pollingBudgetMs(1000)).toBe(900);
  });
  it("honors Retry-After delay seconds, HTTP dates and timer bounds", async () => {
    const now = Date.UTC(2026, 0, 1);
    expect(retryDelayMs("0")).toBe(0);
    expect(retryDelayMs("60")).toBe(60000);
    expect(retryDelayMs(new Date(now + 60000).toUTCString(), now)).toBe(60000);
    expect(retryDelayMs(new Date(now - 60000).toUTCString(), now)).toBe(0);
    expect(retryDelayMs("9999999999")).toBe(2147483647);
    for (const value of [null, "", "-1", "bad"]) expect(retryDelayMs(value)).toBe(5000);
    const f = fixture([
      new Response(null, { status: 429, headers: { "Retry-After": "0" } }),
      ...savedSteps,
      verdict,
    ]);
    expect((await f.run()).result).toBe("pass");
  });
  it("never sends an unconfigured or cancelled request", async () => {
    const f = fixture([]);
    expect(
      (await createAgentrailEvaluator({ apiKey: undefined }, "pass").evaluate(f.ctx)).summary,
    ).toContain("AGENTRAIL_API_KEY");
    f.ctx.signal = AbortSignal.abort();
    expect((await f.run()).result).toBe("error");
    expect(f.calls).toHaveLength(0);
    for (const bad of [
      { job },
      { ...saved, job, surface: "web_app" },
      { ...saved, url: "https://invalid.example" },
      { scenario_id: "garbage" },
    ])
      expect(simulationPlan({ target: "deployed", ...bad }).ok).toBe(false);
  });
});
