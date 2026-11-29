import type { RunActionRequest } from "@agentrail/contracts";
import { GITHUB_ISSUE_COMMENT, type GitHubCommentCoordinator } from "@agentrail/intake";
import { type Coordinator, pullNumberOf, TERMINAL, type WorkflowEngine } from "@agentrail/workflow";

const terminalRefusals = new Set([
  "not_eligible",
  "not_applicable",
  "stale_binding",
  "reason_required",
  "invalid_decision",
]);

/** Comment admission chooses the target once. The coordinator checks authority when it acts. */
export function githubCommentCoordinator(
  coordinator: Pick<Coordinator, "act" | "recordIntake" | "submitWorkItem">,
  runs: Pick<WorkflowEngine, "active" | "view">,
): GitHubCommentCoordinator & Pick<Coordinator, "recordIntake" | "submitWorkItem"> {
  return {
    recordIntake: (record) => coordinator.recordIntake(record),
    submitWorkItem: (request) => coordinator.submitWorkItem(request),
    async resolveGitHubCommentRun(target) {
      let matched: { runId: string; workItemId: string; workflow: string } | undefined;
      for (const runId of await runs.active()) {
        const run = await runs.view(runId);
        if (!run || TERMINAL.has(run.status) || run.workItem.repo?.toLowerCase() !== target.repo)
          continue;
        const source = run.workItem.source;
        const sourceMatches =
          source.externalId?.toLowerCase() === `${target.repo}#${target.number}` ||
          source.externalId === `#${target.number}`;
        const linked =
          (target.kind === "pull_request" && pullNumberOf(run) === target.number) ||
          (sourceMatches &&
            (source.type === GITHUB_ISSUE_COMMENT ||
              (target.kind === "pull_request"
                ? source.type === "github.pull_request"
                : source.type === "github.issue" || source.type.startsWith("github.issue_"))));
        if (!linked) continue;
        // A comment cannot specify a run ID. Leave an ambiguous subject alone.
        if (matched) return { ok: true, value: undefined };
        matched = { runId, workItemId: run.workItem.id, workflow: run.template.name };
      }
      return { ok: true, value: matched };
    },
    async actOnGitHubComment({ target, runId, action, actor, deliveryId, authenticatedBy }) {
      let request: RunActionRequest = action;
      if (action.kind === "guide") {
        const current = action.mode === "next_turn" ? (await runs.view(runId))?.current : undefined;
        request = {
          kind: "guide",
          message: action.message,
          ...(current?.kind === "blocked" && current.reason === "gate_failed"
            ? {}
            : { live: action.mode }),
        };
      }
      const result = await coordinator.act(runId, request, actor, deliveryId, {
        channel: "github_review",
        authenticatedBy,
      });
      if (result.ok || !terminalRefusals.has(result.error.code)) return result;
      return coordinator.recordIntake({
        deliveryId: `${deliveryId}:action-refused`,
        sourceId: deliveryId.split(":")[0] as string,
        sourceType: GITHUB_ISSUE_COMMENT,
        externalId: `${target.repo}#${target.number}`,
        outcome: "rejected",
        reason: result.error.code,
      });
    },
  };
}
