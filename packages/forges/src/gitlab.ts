import type {
  ChangeKey,
  ForgeChange,
  ForgeClient,
  ForgeComment,
  ForgeFile,
  ForgeIdentity,
  ForgeReviewEvent,
  ForgeStatus,
  OpenChange,
} from "./contract.ts";
import {
  array,
  bind,
  digest,
  type ForgeConnection,
  ForgeHttpError,
  http,
  identityKey,
  type JsonObject,
  normalizedTime,
  object,
  positiveId,
  sha,
  statusKey,
  str,
  text,
} from "./http.ts";

export function gitLabIdentity(origin: string, value: unknown): ForgeIdentity {
  const user = object(value);
  return { kind: "gitlab", origin, userId: String(positiveId(user.id)), login: str(user.username) };
}

function file(diff: JsonObject): ForgeFile {
  if (diff.collapsed || diff.too_large) throw Error("Incomplete GitLab diff");
  const status = diff.new_file
    ? "added"
    : diff.deleted_file
      ? "removed"
      : diff.renamed_file
        ? "renamed"
        : "modified";
  const patch = text(diff.diff);
  return {
    path: str(diff.deleted_file ? diff.old_path : diff.new_path),
    status,
    ...(status === "renamed" && { previousPath: str(diff.old_path) }),
    patch,
    added: patch.split("\n").filter((line) => line.startsWith("+")).length,
    removed: patch.split("\n").filter((line) => line.startsWith("-")).length,
  };
}

export function createGitLabClient(options: ForgeConnection) {
  const binding = bind(options.binding);
  const repoId = String(positiveId(Number(binding.repoId)));
  if (repoId !== binding.repoId) throw Error("Invalid GitLab project ID");
  const api = http(options, `${binding.origin}/api/v4/projects/${repoId}/`, "PRIVATE-TOKEN");
  const actor = (value: unknown) => gitLabIdentity(binding.origin, value);
  const collection = "merge_requests";
  const issues = "issues";
  function path(key: ChangeKey) {
    if (key.repoId !== repoId) throw Error("Unexpected GitLab project");
    return `${collection}/${positiveId(key.number)}`;
  }
  function assertRepo(item: JsonObject, key = "project_id") {
    if (String(item[key]) !== repoId) throw Error("Unexpected GitLab project");
    return item;
  }
  async function rawChange(key: ChangeKey, signal?: AbortSignal) {
    const item = assertRepo(await api.data(path(key), { signal }), "target_project_id");
    if (item.iid !== key.number) throw Error("Unexpected GitLab merge request");
    return item;
  }
  async function readBranch(ref: string, signal?: AbortSignal) {
    const branch = await api.data(`repository/branches/${encodeURIComponent(str(ref))}`, {
      signal,
    });
    if (branch.name !== ref) throw Error("Unexpected GitLab branch");
    return sha(object(branch.commit).id);
  }
  const readProject = async (signal?: AbortSignal) =>
    assertRepo(await api.data(`/api/v4/projects/${repoId}`, { signal }), "id");

  async function readLanding(
    mr: JsonObject,
    head: string,
    baseRef: string,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const mergeCommit = mr.merge_commit_sha == null ? undefined : sha(mr.merge_commit_sha);
    // Explicit evidence of a rewrite rules out landing the approved head.
    if (mergeCommit !== undefined && mergeCommit !== head) return mergeCommit;
    if (mr.squash_commit_sha != null) return sha(mr.squash_commit_sha);

    const project = await readProject(signal);
    if (project.merge_method === "ff") {
      try {
        const tip = await readBranch(baseRef, signal);
        if (tip === head) return head;
        const refs = new URLSearchParams([
          ["refs[]", head],
          ["refs[]", tip],
        ]);
        const ancestor = await api.data(`repository/merge_base?${refs}`, { signal });
        if (sha(ancestor.id) === head) return head;
      } catch (error) {
        // A removed branch or unrelated history can leave the graph lookup empty.
        if (!(error instanceof ForgeHttpError) || error.status !== 404) throw error;
      }
    }
    return mergeCommit;
  }

  async function normalize(mr: JsonObject, signal?: AbortSignal): Promise<ForgeChange> {
    assertRepo(mr, "target_project_id");
    const number = positiveId(mr.iid);
    const head = sha(mr.sha);
    const refs = mr.diff_refs == null ? {} : object(mr.diff_refs);
    if (refs.head_sha && refs.head_sha !== head) throw Error("GitLab diff is stale");
    const baseRef = str(mr.target_branch);
    const raw = mr.state;
    if (raw !== "opened" && raw !== "closed" && raw !== "merged" && raw !== "locked")
      throw Error("Unexpected GitLab MR state");
    const pipeline = mr.head_pipeline == null ? {} : object(mr.head_pipeline);
    const pipelineStatus = pipeline.sha === head ? pipeline.status : undefined;
    const checks =
      pipelineStatus === "success"
        ? "passed"
        : pipelineStatus === "failed" || pipelineStatus === "canceled"
          ? "failed"
          : pipelineStatus === undefined
            ? "unknown"
            : "pending";
    const revision = normalizedTime(mr.updated_at);
    const landed = raw === "merged" ? await readLanding(mr, head, baseRef, signal) : undefined;
    return {
      repoId,
      number,
      head,
      baseRef,
      base: refs.start_sha ? sha(refs.start_sha) : await readBranch(baseRef, signal),
      headRef: str(mr.source_branch),
      sourceRepoId: mr.source_project_id == null ? null : String(positiveId(mr.source_project_id)),
      state: raw === "opened" ? "open" : raw === "merged" ? "merged" : "closed",
      title: str(mr.title),
      body: text(mr.description),
      url: str(mr.web_url),
      draft: mr.draft === true || /^(?:draft:|\[draft\]|\(draft\))/i.test(str(mr.title)),
      autoMerge: mr.merge_when_pipeline_succeeds !== false || mr.auto_merge_enabled === true,
      checks,
      approvals: [],
      ...(mr.author != null && { author: actor(mr.author) }),
      ...(landed && { landed }),
      ...(revision && { revision }),
    };
  }
  async function approvals(key: ChangeKey, signal?: AbortSignal) {
    const data = await api.data(`${path(key)}/approvals`, { signal });
    if (
      data.iid !== key.number ||
      (data.project_id !== undefined && String(data.project_id) !== repoId)
    )
      throw Error("Unexpected GitLab approvals");
    return array(data.approved_by).map((item) => actor(object(item).user));
  }
  async function readChange(key: ChangeKey, signal?: AbortSignal) {
    return normalize(await rawChange(key, signal), signal);
  }
  async function sameSnapshot(key: ChangeKey, before: JsonObject, signal?: AbortSignal) {
    const after = await rawChange(key, signal);
    if (
      after.sha !== before.sha ||
      after.updated_at !== before.updated_at ||
      after.target_branch !== before.target_branch ||
      JSON.stringify(after.diff_refs) !== JSON.stringify(before.diff_refs)
    )
      throw Error("GitLab merge request changed during the read");
  }
  async function readBranchForMerge(change: ForgeChange, signal?: AbortSignal) {
    const project = await readProject(signal);
    if (project.merge_method !== "ff" || project.only_allow_merge_if_pipeline_succeeds !== true)
      throw Error("GitLab requires fast-forward-only merges and required pipelines");
    if (project.squash_option !== "never") throw Error("GitLab requires squashing to be disabled");
    const branch = await api.data(`repository/branches/${encodeURIComponent(change.baseRef)}`, {
      signal,
    });
    if (branch.protected !== true || branch.name !== change.baseRef)
      throw Error("GitLab destination must be protected");
    return { base: sha(object(branch.commit).id) };
  }
  function decodeNote(note: JsonObject): ForgeComment {
    const revision = normalizedTime(note.updated_at ?? note.created_at);
    return {
      id: positiveId(note.id),
      body: text(note.body),
      ...(note.author != null && { author: actor(note.author) }),
      ...(revision && { revision }),
    };
  }
  async function listComments(key: ChangeKey, signal?: AbortSignal) {
    return (await api.pages(`${path(key)}/notes?per_page=100`, signal))
      .filter((note) => !note.system)
      .map(decodeNote);
  }
  async function openChange(change: OpenChange, signal?: AbortSignal) {
    return normalize(
      await api.data(collection, {
        method: "POST",
        signal,
        body: {
          source_branch: change.headRef,
          target_branch: change.baseRef,
          title: change.title,
          description: change.body,
          squash: false,
        },
      }),
      signal,
    );
  }
  async function publishStatus(status: ForgeStatus, signal?: AbortSignal) {
    const commit = sha(status.sha);
    const ref = str(status.ref);
    const pipelineId = positiveId(status.pipelineId);
    const name = statusKey(status.runId, status.stageId);
    const state = { pending: "pending", passed: "success", failed: "failed" }[status.state];
    const query = new URLSearchParams({
      name,
      ref,
      pipeline_id: String(pipelineId),
      per_page: "100",
      all: "true",
    });
    const matches = (await api.pages(`repository/commits/${commit}/statuses?${query}`, signal))
      .filter((item) => item.name === name && item.ref === ref)
      .sort((a, b) => positiveId(b.id) - positiveId(a.id));
    const latest = matches[0];
    // A delayed retry of the initial status cannot undo a completed stage.
    if (
      latest &&
      (latest.status === state ||
        (state === "pending" && ["success", "failed"].includes(text(latest.status))))
    )
      return String(positiveId(latest.id));
    const item = await api.data(`statuses/${commit}`, {
      method: "POST",
      signal,
      body: {
        name,
        ref,
        pipeline_id: pipelineId,
        state,
        target_url: status.url,
        description: [...(status.description ?? status.name)].slice(0, 255).join(""),
      },
    });
    if (item.sha !== commit || item.name !== name || item.ref !== ref || item.status !== state)
      throw Error("Unexpected GitLab status receipt");
    return String(positiveId(item.id));
  }

  return {
    kind: "gitlab",
    binding,
    statusGuarantee: "lookup",
    guarantees: {
      openChange: "lookup",
      markReady: "idempotent",
      comment: "lookup",
      merge: "idempotent",
      revert: "lookup",
    },
    async readChange(key: ChangeKey, signal?: AbortSignal) {
      const first = await rawChange(key, signal);
      const approved = await approvals(key, signal);
      await sameSnapshot(key, first, signal);
      return { ...(await normalize(first, signal)), approvals: approved.map(identityKey) };
    },
    readChangeState: readChange,
    async listCommits(key: ChangeKey, signal?: AbortSignal) {
      const before = await rawChange(key, signal);
      const commits = (await api.pages(`${path(key)}/commits?per_page=100`, signal)).map(
        (item) => ({
          sha: sha(item.id),
          ...(typeof item.committer_email === "string" && { committerEmail: item.committer_email }),
        }),
      );
      await sameSnapshot(key, before, signal);
      return commits;
    },
    async listFiles(key: ChangeKey, signal?: AbortSignal) {
      const before = await rawChange(key, signal);
      const files = (await api.pages(`${path(key)}/diffs?per_page=100`, signal)).map(file);
      const reported = text(before.changes_count);
      if (!/^\d+$/.test(reported) || Number(reported) !== files.length)
        throw Error("Incomplete GitLab diff list");
      await sameSnapshot(key, before, signal);
      return files;
    },
    async findByHead(ref: string, signal?: AbortSignal) {
      const query = new URLSearchParams({ scope: "all", source_branch: ref, per_page: "100" });
      const mrs = await api.pages(`${collection}?${query}`, signal);
      return Promise.all(
        mrs
          .filter((mr) => {
            assertRepo(mr, "target_project_id");
            return mr.source_branch === ref && String(mr.source_project_id) === repoId;
          })
          .map((mr) => normalize(mr, signal)),
      );
    },
    async reviews(key: ChangeKey, signal?: AbortSignal) {
      const before = await rawChange(key, signal);
      const head = sha(before.sha);
      const approved = await approvals(key, signal);
      const reviewers = await api.pages(`${path(key)}/reviewers?per_page=100`, signal);
      const discussions = await api.pages(`${path(key)}/discussions?per_page=100`, signal);
      await sameSnapshot(key, before, signal);
      const event = (
        kind: ForgeReviewEvent["kind"],
        user: ForgeIdentity,
        id: string,
        body?: string,
        occurredAt?: string,
      ): ForgeReviewEvent => ({
        id: digest(binding.origin, repoId, String(key.number), head, kind, id),
        kind,
        actor: user,
        head,
        change: key,
        ...(body !== undefined && { body }),
        ...(occurredAt && { occurredAt }),
      });
      return [
        ...approved.map((user) => event("approved", user, identityKey(user))),
        ...reviewers
          .filter((r) => r.state === "requested_changes")
          .map((r) => {
            const user = actor(r.user);
            return event(
              "changes_requested",
              user,
              identityKey(user),
              undefined,
              normalizedTime(r.created_at),
            );
          }),
        ...discussions.flatMap((d) =>
          array(d.notes)
            .map(object)
            .filter((n) => !n.system)
            .map((n) => {
              const note = decodeNote(n);
              if (!note.author) throw Error("Missing GitLab note author");
              return event("comment", note.author, String(note.id), note.body, note.revision);
            }),
        ),
      ];
    },
    publishStatus,
    readBranch,
    readBranchForMerge,
    openChange,
    async markReady(change: ForgeChange, signal?: AbortSignal) {
      return normalize(
        await api.data(path(change), {
          method: "PUT",
          signal,
          body: { title: change.title.replace(/^(?:(?:draft:|\[draft\]|\(draft\))\s*)+/i, "") },
        }),
        signal,
      );
    },
    listComments,
    async comment(key: ChangeKey, body: string, signal?: AbortSignal) {
      return decodeNote(
        await api.data(`${path(key)}/notes`, { method: "POST", signal, body: { body } }),
      );
    },
    async merge(change: ForgeChange, signal?: AbortSignal) {
      return normalize(
        await api.data(`${path(change)}/merge`, {
          method: "PUT",
          signal,
          body: { sha: change.head, squash: false, auto_merge: false },
        }),
        signal,
      );
    },
    revert: openChange,
    readIssue: async (number: number, signal?: AbortSignal) =>
      assertRepo(await api.data(`${issues}/${positiveId(number)}`, { signal })),
    readNote: async (
      parent: "issues" | "merge_requests",
      number: number,
      id: number,
      signal?: AbortSignal,
    ) => api.data(`${parent}/${positiveId(number)}/notes/${positiveId(id)}`, { signal }),
    readPipeline: async (id: number, signal?: AbortSignal) =>
      assertRepo(await api.data(`pipelines/${positiveId(id)}`, { signal })),
    readRawChange: rawChange,
    async pollPage(
      resource: "merge_requests" | "issues",
      next?: string,
      etag?: string,
      signal?: AbortSignal,
    ) {
      const first = `${resource}?per_page=100&order_by=updated_at&sort=desc${resource === "merge_requests" ? "&scope=all" : ""}`;
      const page = await api.page(next ?? first, { etag, signal }, api.pathname(first));
      for (const item of page.items)
        assertRepo(item, resource === "merge_requests" ? "target_project_id" : "project_id");
      return page;
    },
  } satisfies ForgeClient & {
    readChangeState: typeof readChange;
    readBranchForMerge: typeof readBranchForMerge;
    readIssue: unknown;
    readNote: unknown;
    readPipeline: unknown;
    readRawChange: unknown;
    pollPage: unknown;
  };
}
