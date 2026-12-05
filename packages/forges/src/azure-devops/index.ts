import type {
  ChangeKey,
  ForgeChange,
  ForgeClient,
  ForgeFile,
  ForgeReviewEvent,
  ForgeStatus,
  OpenChange,
} from "../contract.ts";
import {
  array,
  digest,
  identityKey,
  type JsonObject,
  normalizedTime,
  object,
  positiveId,
  sha,
  statusKey,
  str,
  text,
} from "../http.ts";
import { type AzureDevOpsConnection, azureHttp, azureId } from "./http.ts";
import { azureDevOpsIdentity, azureFile, azureRef, azureThread } from "./records.ts";

export type {
  AzureDevOpsConnection,
  AzureDevOpsMergeFence,
  AzureDevOpsRelay,
  AzureDevOpsScope,
} from "./http.ts";
export { azureDevOpsIdentity } from "./records.ts";

export type AzureDevOpsWorkItem = {
  number: number;
  revision: number;
  occurredAt?: string;
  title: string;
  body: string;
  url: string;
  state: string;
  author?: NonNullable<ForgeChange["author"]>;
};

const pageSize = 100;
const providerState = { pending: "pending", passed: "succeeded", failed: "failed" } as const;
const commit = (value: unknown) => sha(object(value).commitId);
const branchName = (value: unknown) => {
  const name = str(value);
  if (!name.startsWith("refs/heads/")) throw Error("Invalid Azure DevOps branch ref");
  return azureRef(name);
};

export function createAzureDevOpsClient(
  options: AzureDevOpsConnection,
  transportOptions?: Parameters<typeof azureHttp>[1],
) {
  const { binding, scope, root, data, pages, page } = azureHttp(options, transportOptions);
  const { mergeFence, reviewVotesReset } = options;
  const required =
    options.requiredStatuses?.map((context) => ({
      genre: str(context.genre),
      name: str(context.name),
      publisherId: azureId(context.publisherId),
    })) ?? [];
  const project = `${scope.projectId}/_apis`;
  const repo = `${project}/git/repositories/${binding.repoId}`;
  const pulls = `${repo}/pullRequests`;
  const workItems = `${project}/wit/workitems`;
  const prUrl = (number: number) =>
    new URL(`${scope.projectId}/_git/${binding.repoId}/pullrequest/${number}`, root).href;

  function pullPath(key: ChangeKey) {
    if (key.repoId !== binding.repoId) throw Error("Unexpected Azure DevOps repository");
    return `${pulls}/${positiveId(key.number)}`;
  }
  function decodeChange(raw: JsonObject, expected?: number): ForgeChange {
    const number = positiveId(raw.pullRequestId);
    const target = object(raw.repository);
    if (
      (expected !== undefined && number !== expected) ||
      azureId(target.id) !== binding.repoId ||
      azureId(object(target.project).id) !== scope.projectId
    )
      throw Error("Unexpected Azure DevOps pull request");

    const state =
      raw.status === "active"
        ? "open"
        : raw.status === "completed"
          ? "merged"
          : raw.status === "abandoned"
            ? "closed"
            : undefined;
    if (!state) throw Error("Invalid Azure DevOps pull request state");
    const fork = raw.forkSource == null ? undefined : object(raw.forkSource).repository;
    const sourceRepoId =
      raw.forkSource == null ? binding.repoId : fork == null ? null : azureId(object(fork).id);
    const author = azureDevOpsIdentity(binding.origin, raw.createdBy);
    const revision = normalizedTime(raw.closedDate ?? raw.creationDate);
    const landed =
      state === "merged" && raw.mergeStatus === "succeeded" && raw.lastMergeCommit
        ? commit(raw.lastMergeCommit)
        : undefined;
    const queueTime = normalizedTime(raw.completionQueueTime);
    return {
      repoId: binding.repoId,
      number,
      state,
      title: str(raw.title),
      body: text(raw.description),
      headRef: branchName(raw.sourceRefName),
      baseRef: branchName(raw.targetRefName),
      sourceRepoId,
      head: commit(raw.lastMergeSourceCommit),
      base: commit(raw.lastMergeTargetCommit),
      url: prUrl(number),
      draft: raw.isDraft === true,
      autoMerge:
        state === "open" &&
        (raw.autoCompleteSetBy != null ||
          (queueTime !== undefined && Date.parse(queueTime) > 0) ||
          raw.mergeStatus === "queued"),
      checks: "unknown",
      approvals: [],
      ...(author && { author }),
      ...(revision && { revision }),
      ...(landed && { landed }),
    };
  }

  async function readChangeState(key: ChangeKey, signal?: AbortSignal) {
    return decodeChange(await data(pullPath(key), signal), key.number);
  }

  async function iteration(change: ForgeChange, signal?: AbortSignal) {
    const items = await pages(`${pullPath(change)}/iterations`, signal);
    const ordered = items
      .map((item) => ({ item, id: positiveId(item.id) }))
      .sort((a, b) => b.id - a.id);
    const latest = ordered[0];
    if (
      !latest ||
      latest.id === ordered[1]?.id ||
      commit(latest.item.sourceRefCommit) !== change.head
    )
      throw Error("Azure DevOps pull request iteration does not match its head");
    return { ...latest, initial: ordered.length === 1 && latest.id === 1 };
  }

  async function readBranch(ref: string, signal?: AbortSignal) {
    const name = `refs/heads/${azureRef(ref)}`;
    const refs = await pages(`${repo}/refs`, signal, { filter: name.slice(5), $top: pageSize });
    const exact = refs.filter((item) => item.name === name);
    if (exact.length !== 1) throw Error("Azure DevOps branch could not be resolved");
    return sha(exact[0]?.objectId);
  }

  async function reviews(key: ChangeKey, signal?: AbortSignal): Promise<ForgeReviewEvent[]> {
    const raw = await data(pullPath(key), signal);
    const change = decodeChange(raw, key.number);
    if (
      raw.supportsIterations !== true ||
      change.state !== "open" ||
      change.sourceRepoId !== binding.repoId
    )
      return [];
    const current = await iteration(change, signal);
    // Azure's aggregate votes can survive a push. Only the initial iteration or a verified
    // reset policy covering this PR gives those votes current-head provenance.
    if (!current.initial && !(await reviewVotesReset?.(change, signal))) return [];
    if ((await readBranch(change.headRef, signal)) !== change.head) return [];
    const after = await iteration(change, signal);
    if (after.id !== current.id) return [];
    const reviewers = array(raw.reviewers ?? []).map(object);
    const actors = reviewers.map((reviewer) => azureDevOpsIdentity(binding.origin, reviewer));
    const counts = new Map<string, number>();
    for (const actor of actors)
      if (actor) counts.set(actor.userId, (counts.get(actor.userId) ?? 0) + 1);
    return reviewers.flatMap((reviewer, i) => {
      const actor = actors[i];
      const vote = reviewer.vote;
      const kind =
        vote === 10 || vote === 5
          ? "approved"
          : vote === -10 || vote === -5
            ? "changes_requested"
            : undefined;
      return actor && kind && counts.get(actor.userId) === 1
        ? [
            {
              id: digest(
                scope.organizationId,
                binding.repoId,
                String(key.number),
                change.head,
                String(current.id),
                actor.userId,
                String(vote),
              ),
              change: { repoId: key.repoId, number: key.number },
              head: change.head,
              actor,
              kind,
            },
          ]
        : [];
    });
  }

  async function readChange(key: ChangeKey, signal?: AbortSignal): Promise<ForgeChange> {
    const change = await readChangeState(key, signal);
    if (required.length === 0 || change.state !== "open") return change;
    const { id } = await iteration(change, signal);
    const statuses = await pages(`${pullPath(key)}/iterations/${id}/statuses`, signal);
    const checks = required.map(({ genre, name, publisherId }) => {
      const matching = statuses.filter((status) => {
        const context = object(status.context);
        return (
          context.genre === genre &&
          context.name === name &&
          azureDevOpsIdentity(binding.origin, status.createdBy)?.userId === publisherId
        );
      });
      if (matching.length === 1) return matching[0]?.state;
      // Azure keeps the history of a context when a publisher replaces a status.
      let latest = "";
      let states = new Set<unknown>();
      for (const status of matching) {
        const date = normalizedTime(status.creationDate);
        if (!date) return undefined;
        if (date > latest) {
          latest = date;
          states = new Set();
        }
        if (date === latest) states.add(status.state);
      }
      return states.size === 1 ? states.values().next().value : undefined;
    });
    return {
      ...change,
      checks:
        checks.includes("failed") || checks.includes("error")
          ? "failed"
          : checks.every((state) => state === "succeeded")
            ? "passed"
            : checks.some((state) => state == null)
              ? "unknown"
              : "pending",
    };
  }

  async function listFiles(key: ChangeKey, signal?: AbortSignal): Promise<ForgeFile[]> {
    const { id } = await iteration(await readChangeState(key, signal), signal);
    const files: ForgeFile[] = [];
    let skip = 0;
    let top = pageSize;
    for (let count = 0; count < 1000; count++) {
      const result = await data(`${pullPath(key)}/iterations/${id}/changes`, signal, {
        $compareTo: 0,
        $skip: skip,
        $top: top,
      });
      files.push(...array(result.changeEntries).map((entry) => azureFile(object(entry))));
      if ((result.nextSkip ?? 0) === 0 && (result.nextTop ?? 0) === 0) return files;
      const next = positiveId(result.nextSkip);
      if (next <= skip) throw Error("Invalid Azure DevOps file cursor");
      skip = next;
      top = positiveId(result.nextTop);
    }
    throw Error("Incomplete Azure DevOps file pagination");
  }

  async function pollChanges(offset: number, signal?: AbortSignal, headRef?: string) {
    if (!Number.isSafeInteger(offset) || offset < 0) throw Error("Invalid Azure DevOps PR cursor");
    const result = await page(pulls, signal, {
      "searchCriteria.status": "all",
      $skip: offset,
      $top: pageSize,
      ...(headRef && { "searchCriteria.sourceRefName": `refs/heads/${headRef}` }),
    });
    return {
      changes: result.items.map((item) => decodeChange(item)),
      next: result.items.length >= pageSize ? offset + result.items.length : undefined,
    };
  }

  async function findByHead(ref: string, signal?: AbortSignal) {
    const name = azureRef(ref);
    const changes: ForgeChange[] = [];
    let offset: number | undefined = 0;
    for (let count = 0; offset !== undefined && count < 1000; count++) {
      const batch = await pollChanges(offset, signal, name);
      changes.push(...batch.changes.filter((change) => change.headRef === name));
      offset = batch.next;
    }
    if (offset !== undefined) throw Error("Incomplete Azure DevOps PR pagination");
    return changes;
  }

  async function publishChangeStatus(key: ChangeKey, status: ForgeStatus, signal?: AbortSignal) {
    const change = await readChangeState(key, signal);
    if (
      change.head !== sha(status.sha) ||
      change.state !== "open" ||
      (status.ref !== undefined && change.headRef !== azureRef(status.ref))
    )
      throw Error("Azure DevOps status head is no longer current");
    const { id } = await iteration(change, signal);
    const receipt = await data(`${pullPath(key)}/iterations/${id}/statuses`, signal, {}, "POST", {
      iterationId: id,
      state: providerState[status.state],
      context: { genre: "agentrail", name: statusKey(status.runId, status.stageId) },
      description: status.description ?? status.name,
      targetUrl: status.url,
    });
    if (receipt.iterationId !== id) throw Error("Unexpected Azure DevOps status iteration");
    return String(positiveId(receipt.id));
  }

  async function publishStatus(status: ForgeStatus, signal?: AbortSignal) {
    const candidates = (await findByHead(str(status.ref), signal)).filter(
      (change) =>
        change.state === "open" &&
        change.sourceRepoId === binding.repoId &&
        change.head === status.sha,
    );
    const [key] = candidates;
    if (candidates.length !== 1 || !key)
      throw Error("Azure DevOps status requires one matching PR");
    return publishChangeStatus(key, status, signal);
  }

  async function openChange(change: OpenChange, signal?: AbortSignal) {
    return decodeChange(
      await data(pulls, signal, { supportsIterations: "true" }, "POST", {
        title: change.title,
        description: change.body,
        sourceRefName: `refs/heads/${azureRef(change.headRef)}`,
        targetRefName: `refs/heads/${azureRef(change.baseRef)}`,
      }),
    );
  }

  async function merge(change: ForgeChange, signal?: AbortSignal) {
    const path = pullPath(change);
    if (!mergeFence) throw Error("Azure DevOps requires provider-enforced merge fencing");
    return mergeFence(
      Object.freeze({ ...change }),
      async () => {
        const current = await readChange(change, signal);
        if (
          current.state === "merged" &&
          current.head === change.head &&
          current.base === change.base &&
          current.landed === change.head &&
          current.sourceRepoId === binding.repoId &&
          current.headRef === change.headRef &&
          current.baseRef === change.baseRef
        )
          return current;
        if (
          current.state !== "open" ||
          current.draft ||
          current.autoMerge ||
          current.checks !== "passed" ||
          current.head !== change.head ||
          current.base !== change.base ||
          current.headRef !== change.headRef ||
          current.baseRef !== change.baseRef ||
          current.sourceRepoId !== binding.repoId
        )
          throw Error("Azure DevOps merge preconditions changed");
        const [source, destination, { item }] = await Promise.all([
          readBranch(current.headRef, signal),
          readBranch(current.baseRef, signal),
          iteration(current, signal),
        ]);
        if (
          source !== current.head ||
          destination !== current.base ||
          commit(item.targetRefCommit) !== destination ||
          commit(item.commonRefCommit) !== destination
        )
          throw Error("Azure DevOps merge requires the approved fast-forward");
        return decodeChange(
          await data(path, signal, {}, "PATCH", {
            status: "completed",
            lastMergeSourceCommit: { commitId: current.head },
            completionOptions: {
              mergeStrategy: "rebase",
              bypassPolicy: false,
              deleteSourceBranch: false,
            },
          }),
          change.number,
        );
      },
      signal,
    );
  }

  async function projectName(signal?: AbortSignal) {
    const info = await data(`_apis/projects/${scope.projectId}`, signal);
    if (azureId(info.id) !== scope.projectId) throw Error("Unexpected Azure DevOps project");
    return str(info.name);
  }

  async function readWorkItem(
    number: number,
    signal?: AbortSignal,
    expectedProject?: string,
  ): Promise<AzureDevOpsWorkItem> {
    positiveId(number);
    const name = expectedProject ?? (await projectName(signal));
    const raw = await data(`${workItems}/${number}`, signal);
    const fields = object(raw.fields);
    if (raw.id !== number || fields["System.TeamProject"] !== name)
      throw Error("Unexpected Azure DevOps work item");
    const author = azureDevOpsIdentity(
      binding.origin,
      fields["System.ChangedBy"] ?? fields["System.CreatedBy"],
    );
    const occurredAt = normalizedTime(fields["System.ChangedDate"]);
    return {
      number,
      revision: positiveId(raw.rev),
      title: str(fields["System.Title"]),
      body: text(fields["System.Description"]),
      state: str(fields["System.State"]),
      url: new URL(`${scope.projectId}/_workitems/edit/${number}`, root).href,
      ...(author && { author }),
      ...(occurredAt && { occurredAt }),
    };
  }

  async function pollWorkItems(after: number, signal?: AbortSignal) {
    if (!Number.isSafeInteger(after) || after < 0)
      throw Error("Invalid Azure DevOps work item cursor");
    const result = await data(`${project}/wit/wiql`, signal, { $top: pageSize }, "POST", {
      query: `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.Id] > ${after} ORDER BY [System.Id] ASC`,
    });
    const ids = array(result.workItems).map((item) => positiveId(object(item).id));
    if (ids.some((id, index) => id <= (ids[index - 1] ?? after)))
      throw Error("Unordered Azure DevOps work item page");
    const items: AzureDevOpsWorkItem[] = [];
    if (ids.length > 0) {
      const name = await projectName(signal);
      for (const id of ids) items.push(await readWorkItem(id, signal, name));
    }
    return { workItems: items, next: ids.length >= pageSize ? ids.at(-1) : undefined };
  }

  return {
    kind: "azure_devops" as const,
    binding,
    scope,
    statusGuarantee: "at_least_once",
    guarantees: {
      openChange: "lookup",
      markReady: "idempotent",
      comment: "lookup",
      merge: "idempotent",
      revert: "lookup",
    },
    readChange,
    readChangeState,
    reviews,
    publishStatus,
    publishChangeStatus,
    findByHead,
    readBranch,
    openChange,
    async markReady(change: ForgeChange, signal?: AbortSignal) {
      return decodeChange(
        await data(pullPath(change), signal, {}, "PATCH", { isDraft: false }),
        change.number,
      );
    },
    async listCommits(key: ChangeKey, signal?: AbortSignal) {
      const before = await readChangeState(key, signal);
      const items = await pages(`${pullPath(key)}/commits`, signal, { $top: pageSize });
      const after = await readChangeState(key, signal);
      if (before.head !== after.head || before.base !== after.base)
        throw Error("Azure DevOps pull request moved during commit pagination");
      return items.map((item) => ({ sha: sha(item.commitId) }));
    },
    listFiles,
    async listComments(key: ChangeKey, signal?: AbortSignal) {
      return (await pages(`${pullPath(key)}/threads`, signal)).flatMap((thread) =>
        azureThread(binding.origin, thread),
      );
    },
    async comment(key: ChangeKey, body: string, signal?: AbortSignal) {
      const thread = await data(`${pullPath(key)}/threads`, signal, {}, "POST", {
        comments: [{ parentCommentId: 0, commentType: "text", content: body }],
        status: "active",
      });
      const [note] = azureThread(binding.origin, thread);
      if (!note) throw Error("Unexpected Azure DevOps comment receipt");
      return note;
    },
    merge,
    revert: openChange,
    readWorkItem: (number: number, signal?: AbortSignal) => readWorkItem(number, signal),
    pollChanges,
    pollWorkItems,
  } satisfies ForgeClient & {
    scope: typeof scope;
    readChangeState: typeof readChangeState;
    publishChangeStatus: typeof publishChangeStatus;
    readWorkItem: (number: number, signal?: AbortSignal) => Promise<AzureDevOpsWorkItem>;
    pollChanges: (offset: number, signal?: AbortSignal) => ReturnType<typeof pollChanges>;
    pollWorkItems: typeof pollWorkItems;
  };
}
