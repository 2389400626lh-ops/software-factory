import { readFileSync } from "node:fs";
import { validate } from "@agentrail/contracts";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { devIssueToPrTemplate } from "../src/index.ts";

describe("the built-in dev.issue-to-pr template", () => {
  const template = devIssueToPrTemplate();

  it("is valid against the WorkflowTemplate schema, and its JSON twin is current", () => {
    expect(validate("WorkflowTemplate", template).ok).toBe(true);
    const yaml = parse(
      readFileSync(new URL("../templates/dev.issue-to-pr.yaml", import.meta.url), "utf8"),
    );
    expect(template).toEqual(yaml);
  });

  it("has the stages the plan decided, in order", () => {
    const stages = template.spec.stages;
    expect(stages.map((s) => `${s.id}:${s.kind}`)).toEqual([
      "triage:agent",
      "plan:agent",
      "plan_review:approval",
      "implement:agent",
      "open_pr:effect",
      "review:approval",
      "mark_ready:effect",
      "merge:effect",
      "verify_live:verify_live",
    ]);
    const [triage, plan, planReview, implement, openPr, review, markReady, merge, live] = stages;
    expect(triage?.kind === "agent" && triage.outputs).toEqual(["triage"]);
    expect(plan?.when).toBe("risk.tier != 'low'");
    expect(plan?.kind === "agent" && plan.outputs).toEqual(["spec"]);
    expect(planReview?.when).toBe("risk.tier != 'low'");
    expect(
      planReview?.kind === "approval" && template.spec.approvals?.[planReview.policy]?.binds_to,
    ).toBe("spec");
    expect(implement?.kind === "agent" && implement.outputs).toEqual(["change"]);
    expect(implement?.kind === "agent" && implement.on_gate_fail).toEqual({
      feedback_to: "implement",
    });
    expect(implement?.kind === "agent" && implement.permissions).toBe("workspace_write");
    expect(template.spec.defaults?.limits?.max_gate_retries).toBe(2);
    expect(openPr?.kind === "effect" && [openPr.effector, openPr.with]).toEqual([
      "github.open_pull_request",
      { draft: true },
    ]);
    expect(review?.kind === "approval" && review.policy).toContain("review_high");
    expect(template.spec.approvals?.review?.binds_to).toBe("change");
    expect(template.spec.approvals?.review?.exclude).toEqual([
      "requester",
      "run_initiator",
      "agent",
      "last_pusher",
    ]);
    // GitHub doesn't merge a draft: the approved pull request is marked ready first.
    expect(markReady?.kind === "effect" && [markReady.effector, markReady.input]).toEqual([
      "github.mark_ready",
      "change",
    ]);
    expect(merge?.kind === "effect" && merge.effector).toBe("github.merge_pull_request");
    // After the merge: post-merge CI for a short window, advisory until a repository names its
    // checks; a mandatory failure rolls back through a revert pull request.
    expect(live?.kind === "verify_live" && [live.gates, live.window, live.on_fail]).toEqual([
      ["post_merge_ci"],
      "30m",
      "rollback",
    ]);
    expect(template.spec.gates?.post_merge_ci).toMatchObject({
      kind: "builtin.required_checks",
      enforcement: "advisory",
    });
    expect(template.spec.artifacts?.change?.type).toBe("git/change");
    expect(template.spec.artifacts?.triage?.type).toBe("factory/triage");
    expect(template.spec.artifacts?.spec?.type).toBe("text/spec");
  });
});
