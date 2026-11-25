// @ts-nocheck: these P1-R2c tests are skipped and their test data doesn't match every type yet.
// The task that fixes their findings removes this line and the type errors when it un-skips them.
import type { ApprovalPolicy, Principal } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { approvalPolicies } from "../../../approvals/src/index.ts";
import { type FactoryDocument, simulate } from "../../src/index.ts";
import { compileWith, reviewer, second, setup } from "../fixture.ts";

const third: Principal = { kind: "user", id: "security-reviewer" };

describe("p1-r2c approval policy enforcement and autonomy", () => {
  it.skip("[SYS-02] workflow engine enforces policy channels and sequential quorum order on decide", async () => {
    const webOnlyPolicy: ApprovalPolicy = {
      binds_to: "change",
      quorum: [
        { name: "owners", approvers: { static: [`user:${reviewer.id}`] }, count: 1 },
        { name: "security", approvers: { static: [`user:${third.id}`] }, count: 1 },
      ],
      order: "sequential",
      channels: ["web"],
    };
    const workflowDoc: FactoryDocument = {
      file: ".factory/workflows/web-only.yaml",
      data: {
        apiVersion: "factory/v1beta1",
        kind: "WorkflowTemplate",
        metadata: { name: "acme.web-only", version: 1 },
        spec: {
          artifacts: { change: { type: "git/change" } },
          approvals: { review_strict: webOnlyPolicy },
          stages: [
            { id: "implement", kind: "agent", agent: "implementer", outputs: ["change"] },
            { id: "approve", kind: "approval", policy: "review_strict" },
          ],
        },
      },
    };
    const t = await setup({ docs: [workflowDoc], approvals: approvalPolicies() });
    const runId = await t.submit({ workflow: "acme.web-only", dedupeKey: "sys-02" });
    await t.drain();
    const view = await t.view(runId);
    const approval = Object.values(view.approvals)[0];
    expect(approval?.status).toBe("open");
    if (!approval) return;

    // 1. Out-of-order approval from the second sequential group ("security") must be refused.
    const outOfOrder = await t.coordinator.act(
      runId,
      {
        kind: "decide",
        approvalId: approval.approvalId,
        decision: "approve",
        bindsTo: approval.bindsTo,
      },
      third,
      "out-of-order",
      { channel: "web" },
    );
    expect(outOfOrder.ok).toBe(false);

    // 2. Approval arriving on github_review when policy restricts channels to ["web"] must be refused.
    const wrongChannel = await t.coordinator.act(
      runId,
      {
        kind: "decide",
        approvalId: approval.approvalId,
        decision: "approve",
        bindsTo: approval.bindsTo,
      },
      reviewer,
      "wrong-channel",
      { channel: "github_review" },
    );
    expect(wrongChannel.ok).toBe(false);
  });

  it.skip("[SYS-16] live engine passes autonomy to approvals.open so auto-approve fires, and simulate honours policy rules", async () => {
    const autoWorkflow: FactoryDocument = {
      file: ".factory/workflows/auto.yaml",
      data: {
        apiVersion: "factory/v1beta1",
        kind: "WorkflowTemplate",
        metadata: { name: "acme.auto", version: 1 },
        spec: {
          autonomy: { mode: "auto", scope: { tiers: ["low"] } },
          artifacts: { change: { type: "git/change" } },
          approvals: {
            review_low: {
              binds_to: "change",
              approvers: { static: [`user:${reviewer.id}`, `user:${second.id}`] },
              count: 1,
            },
          },
          stages: [
            { id: "implement", kind: "agent", agent: "implementer", outputs: ["change"] },
            { id: "approve", kind: "approval", policy: "review_low" },
          ],
        },
      },
    };
    const factory = await compileWith([autoWorkflow]);
    let seenAutonomy: unknown;
    const real = approvalPolicies();
    const spyPolicies = {
      open(input: Parameters<typeof real.open>[0]) {
        seenAutonomy = input.autonomy;
        return real.open(input);
      },
      decide: real.decide,
    };
    const t = await setup({ factory, approvals: spyPolicies });
    await t.submit({ workflow: "acme.auto", dedupeKey: "sys-16" });
    await t.drain();
    expect(seenAutonomy).toMatchObject({ mode: "auto" });

    // Also ensure simulate() matches live policy enforcement.
    const simWorkflow = factory.get("acme.auto");
    expect(simWorkflow).toBeDefined();
    if (simWorkflow) {
      const simResult = await simulate(simWorkflow, { title: "Auto check", repo: "acme/app" });
      expect(simResult.status).toBe("succeeded");
    }
  });
});
