import {
  applied,
  array,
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

const pendingCheckRefusal = /^Required status check "[^"\r\n]+" is (?:expected|in progress)\.?$/i;
const passingConclusions = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);
const checkRollup = `statusCheckRollup {
  contexts(first: 100) {
    pageInfo { hasNextPage }
    nodes {
      ... on CheckRun { isRequired(pullRequestNumber: $number) status conclusion }
      ... on StatusContext { isRequired(pullRequestNumber: $number) state }
    }
  }
}`;

function noFailedRequiredChecks(rollup: unknown): boolean {
  if (rollup === null) return true;
  const contexts = object(object(rollup).contexts);
  // With an incomplete list we cannot rule out a failure among the remaining checks.
  return (
    !boolean(object(contexts.pageInfo).hasNextPage) &&
    array(contexts.nodes).every((node) => {
      const check = object(node);
      if (!boolean(check.isRequired)) return true;
      if (check.state !== undefined)
        return ["SUCCESS", "PENDING", "EXPECTED"].includes(string(check.state));
      return (
        string(check.status) !== "COMPLETED" ||
        (typeof check.conclusion === "string" && passingConclusions.has(check.conclusion))
      );
    })
  );
}

const mergeResultFields = "merged mergeCommit { oid } autoMergeRequest { mergeMethod }";

function mergeResult(pr: Record<string, unknown>) {
  return {
    pull: graphPull(pr),
    merged: boolean(pr.merged),
    mergeSha: pr.mergeCommit === null ? undefined : string(object(pr.mergeCommit).oid),
    autoMethod:
      pr.autoMergeRequest === null ? undefined : string(object(pr.autoMergeRequest).mergeMethod),
  };
}

function mergedResult({
  pull,
  mergeSha,
}: Pick<ReturnType<typeof mergeResult>, "pull" | "mergeSha">) {
  return mergeSha
    ? applied({ ...pull, status: "merged", mergeSha })
    : fail("merge_commit_pending", "GitHub has not returned the merge commit", true);
}

async function enableAutoMerge(
  context: Context,
  number: number,
  git: NonNullable<Context["request"]["change"]>["git"],
  method: string,
  refusal: string,
) {
  const mergeMethod = method.toUpperCase();
  const decode = (pr: Record<string, unknown>) => ({
    ...mergeResult(pr),
    id: string(pr.id),
    base: string(pr.baseRefName),
    baseSha: string(pr.baseRefOid),
    pendingOnly:
      pr.state === "OPEN" &&
      pr.isDraft === false &&
      pr.mergeStateStatus === "BLOCKED" &&
      (pr.reviewDecision === null || pr.reviewDecision === "APPROVED") &&
      noFailedRequiredChecks(pr.statusCheckRollup) &&
      (pr.potentialMergeCommit === null ||
        noFailedRequiredChecks(object(pr.potentialMergeCommit).statusCheckRollup)),
    clean: pr.state === "OPEN" && pr.mergeStateStatus === "CLEAN",
  });
  const read = () =>
    readPull(
      context,
      `baseRefName baseRefOid isDraft state mergeStateStatus reviewDecision ${mergeResultFields}
        ${checkRollup} potentialMergeCommit { ${checkRollup} }`,
      decode,
      number,
    );
  const queued = (pull: ReturnType<typeof graphPull>) => applied({ ...pull, status: "queued" });
  const reconcile = (status: ReturnType<typeof decode>) => {
    if (status.pull.headSha !== git.headSha) return headMoved();
    if (status.base !== branch(git.baseRef) || (!status.merged && status.baseSha !== git.baseSha))
      return fail(
        "base_moved",
        "The pull request base changed. A new version requires a new approval.",
      );
    if (status.merged) return mergedResult(status);
    if (!status.pendingOnly) return fail("not_mergeable", refusal, status.clean);
    if (status.autoMethod === mergeMethod) return queued(status.pull);
    if (status.autoMethod)
      return fail("not_mergeable", "Auto-merge is already enabled with a different merge method.");
  };
  const current = await read();
  if (!current.ok) return current;
  const status = current.value;
  const recovered = reconcile(status);
  if (recovered) return recovered;

  const result = await graphql(
    context,
    `mutation EffectEnableAutoMerge($input: EnablePullRequestAutoMergeInput!) {
      enablePullRequestAutoMerge(input: $input) {
        pullRequest { number url headRefOid ${mergeResultFields} }
      }
    }`,
    { input: { ...mutationInput(context, status.id), expectedHeadOid: git.headSha, mergeMethod } },
    (data) => mergeResult(object(object(data.enablePullRequestAutoMerge).pullRequest)),
  );
  if (result.ok) {
    if (result.value.pull.number !== number)
      return fail("github_response", "GitHub returned an unexpected pull request.");
    if (result.value.pull.headSha !== git.headSha) return headMoved();
    if (result.value.merged) return mergedResult(result.value);
    if (result.value.autoMethod === mergeMethod) return queued(result.value.pull);
    return fail("not_mergeable", "GitHub did not enable auto-merge with the requested method.");
  }
  if (result.error.code !== "github_graphql") return result;
  if (/^auto[- ]merge is not allowed for this repository\.?$/i.test(result.error.message))
    return fail(
      "auto_merge_disabled",
      'Turn on "Allow auto-merge" in the repository settings or approve after CI is green.',
    );

  // Reconcile races with a push, a concurrent enable, or CI turning green during the mutation.
  const after = await read();
  return after.ok ? (reconcile(after.value) ?? result) : after;
}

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
  if (merged) return mergedResult({ pull, mergeSha });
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
    if (result.error.status === 405) {
      if (pendingCheckRefusal.test(result.error.message.trim()))
        return enableAutoMerge(context, pull.number, change.git, method, result.error.message);
      return fail(
        "not_mergeable",
        result.error.message,
        /\bbase branch was modified\b/i.test(result.error.message),
      );
    }
    if (result.error.status === 409) return headMoved();
    return transportError(result.error);
  }
  return result.value.merged
    ? applied({ ...pull, status: "merged", mergeSha: result.value.sha })
    : fail("not_mergeable", result.value.message);
}
