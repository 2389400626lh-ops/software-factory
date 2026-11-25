import {
  applied,
  boolean,
  type Context,
  fail,
  graphql,
  object,
  string,
  transportError,
} from "./github.ts";
import { branch, graphPull, markReadyPull, mutationInput, readPull } from "./pulls.ts";

function queueEntry(value: unknown) {
  const entry = object(value);
  return {
    id: string(entry.id),
    headSha: entry.headCommit == null ? undefined : string(object(entry.headCommit).oid),
  };
}

const headMoved = () =>
  fail("head_moved", "The pull request head moved. A new version requires a new approval.");

export async function merge(context: Context) {
  const {
    request,
    options: { client },
    path,
    signal,
  } = context;
  const { change, approval } = request;
  if (!approval?.approvalId)
    return fail("approval_required", "Merging requires a satisfied approval");
  if (!change) return fail("change_required", "Merging requires a git change");
  if (!approval.bindsTo.some(({ name, hash }) => name === change.name && hash === change.hash))
    return fail("stale_approval", "The approval does not bind this change");

  const method = request.params.method ?? "squash";
  if (method !== "merge" && method !== "squash" && method !== "rebase")
    return fail("invalid_params", "The merge method must be merge, squash, or rebase");

  const status = await readPull(
    context,
    "baseRefName baseRefOid isDraft merged mergeCommit { oid } mergeQueue { id } mergeQueueEntry { id headCommit { oid } }",
    (pr) => ({
      id: string(pr.id),
      pull: graphPull(pr),
      base: string(pr.baseRefName),
      baseSha: string(pr.baseRefOid),
      draft: boolean(pr.isDraft),
      merged: boolean(pr.merged),
      mergeSha: pr.mergeCommit == null ? undefined : string(object(pr.mergeCommit).oid),
      needsQueue: pr.mergeQueue !== null && !!string(object(pr.mergeQueue).id),
      entry: pr.mergeQueueEntry === null ? undefined : queueEntry(pr.mergeQueueEntry),
    }),
  );
  if (!status.ok) return status;
  const { pull, base, merged, mergeSha, needsQueue, entry } = status.value;
  const { headSha, baseRef } = change.git;
  if (pull.headSha !== headSha) return headMoved();
  if (base !== branch(baseRef))
    return fail(
      "base_moved",
      "The pull request base branch changed. A new version requires a new approval.",
    );
  if (merged) {
    if (!mergeSha)
      return fail("merge_commit_pending", "GitHub has not returned the merge commit", true);
    return applied({ ...pull, status: "merged", mergeSha });
  }
  if (entry) {
    if (!entry.headSha)
      return fail("queue_head_pending", "GitHub has not returned the queued head", true);
    if (entry.headSha !== headSha) return headMoved();
    return applied({ ...pull, status: "queued", queueEntryId: entry.id });
  }
  if (status.value.baseSha !== change.git.baseSha)
    return fail(
      "base_moved",
      "The pull request base commit changed. A new version requires a new approval.",
    );

  if (status.value.draft) {
    const ready = await markReadyPull(context, status.value.id, pull.number);
    if (!ready.ok) return ready;
    if (ready.value.headSha !== headSha) return headMoved();
  }

  if (needsQueue) {
    const queued = await graphql(
      context,
      `mutation EffectEnqueue($input: EnqueuePullRequestInput!) {
        enqueuePullRequest(input: $input) { mergeQueueEntry { id } }
      }`,
      { input: { ...mutationInput(context, status.value.id), expectedHeadOid: headSha } },
      (data) => string(object(object(data.enqueuePullRequest).mergeQueueEntry).id),
    );
    if (!queued.ok) {
      if (
        queued.error.code === "github_graphql" &&
        /\bhead\b.*(?:changed|moved|match|stale)/i.test(queued.error.message)
      )
        return headMoved();
      return queued;
    }
    return applied({ ...pull, status: "queued", queueEntryId: queued.value });
  }

  const result = await client.request(
    `${path}/pulls/${pull.number}/merge`,
    (value) => {
      const result = object(value);
      return boolean(result.merged)
        ? { merged: true as const, sha: string(result.sha) }
        : { merged: false as const, message: string(result.message) };
    },
    { method: "PUT", body: { sha: headSha, merge_method: method }, signal },
  );
  if (!result.ok) {
    if (result.error.status === 405)
      return fail(
        "not_mergeable",
        result.error.message,
        /\bbase branch was modified\b/i.test(result.error.message),
      );
    if (result.error.status === 409) return headMoved();
    return transportError(result.error);
  }
  return result.value.merged
    ? applied({ ...pull, status: "merged", mergeSha: result.value.sha })
    : fail("not_mergeable", result.value.message);
}
