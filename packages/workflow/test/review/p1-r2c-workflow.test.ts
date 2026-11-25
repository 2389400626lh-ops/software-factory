// @ts-nocheck: these P1-R2c tests are skipped and their test data doesn't match every type yet.
// The task that fixes their findings removes this line and the type errors when it un-skips them.
import { describe, expect, it } from "vitest";
import {
  type AgentStageExecutor,
  createCoordinator,
  createScheduler,
  type FactoryDocument,
  gitChangeHash,
  hashBytes,
  memoryBlobStore,
  memoryStore,
  scriptedEffectors,
  scriptedGates,
  simpleApprovalPolicies,
  simpleBudgetPolicy,
  workflowEngine,
} from "../../src/index.ts";
import { agent, compileWith, owner, REPO, reviewer, START, setup } from "../fixture.ts";

describe("p1-r2c workflow engine integrity and contract consistency", () => {
  it.skip("[SYS-03] standalone kind:'gate' stage binds its pass to the prior stage's git/change and completes", async () => {
    const standaloneGateWorkflow: FactoryDocument = {
      file: ".factory/workflows/standalone-gate.yaml",
      data: {
        apiVersion: "factory/v1beta1",
        kind: "WorkflowTemplate",
        metadata: { name: "acme.standalone-gate", version: 1 },
        spec: {
          artifacts: { change: { type: "git/change" } },
          gates: {
            lint: { kind: "command", enforcement: "hard_mandatory", run: "true" },
          },
          stages: [
            { id: "implement", kind: "agent", agent: "implementer", outputs: ["change"] },
            { id: "verify", kind: "gate", gates: ["lint"] },
          ],
        },
      },
    };
    const t = await setup({
      docs: [standaloneGateWorkflow],
      gates: [{ outcome: "satisfied" }],
    });
    const runId = await t.submit({ workflow: "acme.standalone-gate", dedupeKey: "sys-03" });
    await t.drain();
    const view = await t.view(runId);
    expect(view.status).toBe("succeeded");
    const pass = Object.values(view.passes)[0];
    expect(pass?.artifactHash).toMatch(/^sha256:[a-f0-9]{64}$/);
  });

  it.skip("[SYS-07] rerun_gate without a specific gate name passes rerun:[] so cached gates re-execute", async () => {
    const wf: FactoryDocument = {
      file: ".factory/workflows/rerun.yaml",
      data: {
        apiVersion: "factory/v1beta1",
        kind: "WorkflowTemplate",
        metadata: { name: "acme.rerun", version: 1 },
        spec: {
          artifacts: { change: { type: "git/change" } },
          gates: {
            tests: { kind: "command", enforcement: "hard_mandatory", run: "true" },
          },
          stages: [
            {
              id: "implement",
              kind: "agent",
              agent: "implementer",
              outputs: ["change"],
              gates: ["tests"],
            },
          ],
        },
      },
    };
    const t = await setup({
      docs: [wf],
      gates: [
        {
          outcome: "error",
          results: [{ gate: "tests", result: "error", enforcement: "hard_mandatory" }],
        },
        {
          outcome: "satisfied",
          results: [{ gate: "tests", result: "pass", enforcement: "hard_mandatory" }],
        },
      ],
    });
    const origRun = t.scheduler.rerun.bind(t.scheduler);
    let rerunCalledWith: { passId: string; gates: string[] } | undefined;
    t.scheduler.rerun = (passId, gates) => {
      rerunCalledWith = { passId, gates };
      return origRun(passId, gates);
    };
    const runId = await t.submit({ workflow: "acme.rerun", dedupeKey: "sys-07" });
    await t.drain();
    expect((await t.view(runId)).status).toBe("blocked");

    const res = await t.coordinator.act(runId, { kind: "rerun_gate" }, owner, "rerun-all");
    expect(res.ok).toBe(true);
    expect(rerunCalledWith).toBeDefined();
    expect(rerunCalledWith?.gates).toEqual([]);
  });

  it.skip("[SYS-08] resolve_gate refuses a nonexistent or unrun gate name", async () => {
    const wf: FactoryDocument = {
      file: ".factory/workflows/resolve.yaml",
      data: {
        apiVersion: "factory/v1beta1",
        kind: "WorkflowTemplate",
        metadata: { name: "acme.resolve", version: 1 },
        spec: {
          artifacts: { change: { type: "git/change" } },
          gates: {
            judge: {
              kind: "llm_judge",
              enforcement: "soft_mandatory",
              rubric: "rubrics/review.md",
            },
          },
          stages: [
            {
              id: "implement",
              kind: "agent",
              agent: "implementer",
              outputs: ["change"],
              gates: ["judge"],
            },
          ],
        },
      },
    };
    const t = await setup({
      docs: [wf],
      overrideActors: [reviewer],
      gates: [
        {
          outcome: "inconclusive",
          results: [{ gate: "judge", result: "inconclusive", enforcement: "soft_mandatory" }],
        },
      ],
    });
    const runId = await t.submit({ workflow: "acme.resolve", dedupeKey: "sys-08" });
    await t.drain();
    const view = await t.view(runId);
    expect(view.current.kind).toBe("inconclusive");
    const changeHash = view.artifacts.change?.hash as string;

    const res = await t.coordinator.act(
      runId,
      {
        kind: "resolve_gate",
        gate: "does_not_exist",
        artifactHash: changeHash,
        pass: true,
        reason: "Resolving a gate that never ran should be refused",
      },
      reviewer,
      "resolve-bogus",
    );
    expect(res.ok).toBe(false);
  });

  it.skip("[SYS-12] agent question outcome with fewer than 2 options does not crash event validation", async () => {
    const wf: FactoryDocument = {
      file: ".factory/workflows/ask.yaml",
      data: {
        apiVersion: "factory/v1beta1",
        kind: "WorkflowTemplate",
        metadata: { name: "acme.ask", version: 1 },
        spec: {
          artifacts: { change: { type: "git/change" } },
          stages: [{ id: "implement", kind: "agent", agent: "implementer", outputs: ["change"] }],
        },
      },
    };
    const t = await setup({
      docs: [wf],
      agents: {
        implement: [
          {
            kind: "question",
            questionId: "q_1",
            question: "Should I proceed?",
            options: ["yes"],
            usage: { costUsd: 0.05 },
          },
        ],
      },
    });
    const runId = await t.submit({ workflow: "acme.ask", dedupeKey: "sys-12" });
    const errors: unknown[] = [];
    try {
      await t.drain();
    } catch (e) {
      errors.push(e);
    }
    expect(errors).toEqual([]);
    const view = await t.view(runId);
    expect(view.status).toBe("awaiting_input");
  });

  it.skip("[SYS-13] agent stage transcript is recorded in events so the server can serve it", async () => {
    const wf: FactoryDocument = {
      file: ".factory/workflows/transcript.yaml",
      data: {
        apiVersion: "factory/v1beta1",
        kind: "WorkflowTemplate",
        metadata: { name: "acme.transcript", version: 1 },
        spec: {
          artifacts: { change: { type: "git/change" } },
          stages: [{ id: "implement", kind: "agent", agent: "implementer", outputs: ["change"] }],
        },
      },
    };
    const transcriptHash = hashBytes('{"type":"turn.completed"}\n');
    const blobs = memoryBlobStore();
    const store = memoryStore();
    const factory = await compileWith([wf]);
    const effectors = scriptedEffectors({});
    const engine = workflowEngine({
      store,
      node: "local",
      blobs,
      approvals: simpleApprovalPolicies({ approvers: [reviewer] }),
      budget: simpleBudgetPolicy(),
      effectors,
      identity: { owner, agent },
      clock: () => START,
    });
    const executor: AgentStageExecutor = {
      async run(req) {
        const git = {
          repo: REPO,
          ref: `refs/heads/factory/${req.runId}/implement`,
          baseRef: "main",
          baseSha: "a".repeat(40),
          headSha: "b".repeat(40),
        };
        return {
          kind: "submitted",
          artifacts: [{ name: "change", type: "git/change", hash: gitChangeHash(git), git }],
          usage: { costUsd: 0.1 },
          transcript: { hash: transcriptHash, mediaType: "application/x-ndjson" },
        };
      },
    };
    const scheduler = createScheduler({
      engine,
      executor,
      gates: scriptedGates({ blobs }),
      effectors,
      resolveRepo: async (slug) => ({
        ok: true,
        value: {
          cloneUrl: `https://github.example/${slug}.git`,
          baseRef: "main",
          baseSha: "a".repeat(40),
        },
      }),
      workerId: "worker-1",
      onError: (e) => {
        throw e;
      },
    });
    const coordinator = createCoordinator({
      engine,
      factory,
      estimator: {
        estimate: () => ({
          usd: { low: 0, expected: 0, high: 0 },
          minutes: { low: 0, expected: 0, high: 0 },
          basis: { kind: "prices", note: "test" },
          byStage: [],
        }),
      },
      scheduler,
    });
    const accepted = await coordinator.submitWorkItem({
      source: { type: "github.issue", externalId: `${REPO}#99`, deliveryId: "d-99" },
      title: "Record transcript",
      requester: { kind: "user", id: "requester" },
      repo: REPO,
      workflow: "acme.transcript",
      dedupeKey: "sys-13",
    });
    if (!accepted.ok) throw new Error(accepted.error.message);
    await scheduler.drain();
    const events = await engine.core.history();
    expect(JSON.stringify(events)).toContain(transcriptHash);
  });

  it.skip("[SYS-14] plan review line comments are preserved on approval.decided.comments", async () => {
    const wf: FactoryDocument = {
      file: ".factory/workflows/plan-comments.yaml",
      data: {
        apiVersion: "factory/v1beta1",
        kind: "WorkflowTemplate",
        metadata: { name: "acme.plan-comments", version: 1 },
        spec: {
          artifacts: { plan: { type: "text/spec" } },
          approvals: {
            review_plan: {
              binds_to: "plan",
              approvers: { static: [`user:${reviewer.id}`] },
              count: 1,
            },
          },
          stages: [
            { id: "plan", kind: "agent", agent: "planner", outputs: ["plan"] },
            { id: "approve_plan", kind: "approval", policy: "review_plan" },
          ],
        },
      },
    };
    const t = await setup({ docs: [wf] });
    const runId = await t.submit({ workflow: "acme.plan-comments", dedupeKey: "sys-14" });
    await t.drain();
    const view = await t.view(runId);
    const approval = Object.values(view.approvals)[0];
    expect(approval?.status).toBe("open");
    if (!approval) return;

    const res = await t.coordinator.act(
      runId,
      {
        kind: "decide",
        approvalId: approval.approvalId,
        decision: "request_changes",
        bindsTo: approval.bindsTo,
        comment: "Please refine step 1",
        comments: [{ line: 3, quote: "Step 1", text: "Add rollback details" }],
      },
      reviewer,
      "plan-comments-1",
    );
    expect(res.ok).toBe(true);
    const events = await t.events(runId);
    const decided = events.find((e) => e.type === "approval.decided");
    const payload = decided?.payload as { comments?: unknown } | undefined;
    expect(payload?.comments).toEqual([{ line: 3, quote: "Step 1", text: "Add rollback details" }]);
  });
});
