import type {
  ChangeKey,
  ForgeAdapter,
  ForgeChange,
  ForgeComment,
  ForgeFile,
  ForgeIdentity,
  ForgeReviewEvent,
  ForgeStatus,
  OpenChange,
} from "../contract.ts";
import {
  bind,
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
import { type ForgejoConnection, forgejoHttp } from "./transport.ts";
import { forgejoWebhook } from "./webhook.ts";

export type { ForgejoConnection, ForgejoRelayRequest } from "./transport.ts";
export type { ForgejoWebhookRead, ForgejoWebhookVerification } from "./webhook.ts";

export type ForgejoPollCursor = {
  binding: string;
  page: number;
  seen: number;
};

type Actor = Extract<ForgeIdentity, { kind: "forgejo" }>;
function identity(origin: string, input: unknown): Actor | undefined {
  if (input == null) return undefined;
  const user = object(input);
  if (
    typeof user.id !== "number" ||
    !Number.isSafeInteger(user.id) ||
    user.id <= 0 ||
    !text(user.login)
  )
    return undefined;
  return { kind: "forgejo", origin, userId: String(user.id), login: str(user.login) };
}

const states = { pending: "pending", passed: "success", failed: "failure" } as const;
const reviewKinds = {
  APPROVED: "approved",
  REQUEST_CHANGES: "changes_requested",
  COMMENT: "comment",
} as const;
const defaultDraftPrefixes = ["WIP:", "[WIP]"];
const pulls = "pulls?state=all&sort=highestindex";

function branch(ref: string) {
  const name = str(ref.replace(/^refs\/heads\//, ""));
  if (
    name === "@" ||
    /[\s~^:?*[\\\p{Cc}]/u.test(name) ||
    name.includes("..") ||
    name.includes("@{") ||
    name.endsWith(".") ||
    name.split("/").some((part) => !part || part.startsWith(".") || part.endsWith(".lock"))
  )
    throw Error("Invalid Forgejo branch");
  return name;
}

function latestStatuses(items: JsonObject[]) {
  const latest = new Map<string, JsonObject>();
  for (const item of items) {
    const context = str(item.context);
    if (!latest.has(context) || positiveId(item.id) > positiveId(latest.get(context)?.id))
      latest.set(context, item);
  }
  return latest;
}

function checkState(items: JsonObject[]): ForgeChange["checks"] {
  const states = [...latestStatuses(items).values()].map((item) => item.status);
  if (states.some((state) => state === "failure" || state === "error")) return "failed";
  if (states.includes("pending")) return "pending";
  return states.length && states.every((state) => state === "success") ? "passed" : "unknown";
}

function file(item: JsonObject): ForgeFile {
  const { additions, deletions } = item;
  let status: ForgeFile["status"];
  switch (item.status) {
    case "added":
    case "copied":
      status = "added";
      break;
    case "deleted":
      status = "removed";
      break;
    case "changed":
    case "unchanged":
      status = "modified";
      break;
    case "renamed":
      status = "renamed";
      break;
    default:
      throw Error("Unknown Forgejo file status");
  }
  return {
    path: str(item.filename),
    status,
    ...(status === "renamed" && { previousPath: str(item.previous_filename) }),
    ...(typeof additions === "number" && { added: additions }),
    ...(typeof deletions === "number" && { removed: deletions }),
  };
}

export function createForgejoAdapter(options: ForgejoConnection) {
  const binding = bind(options.binding);
  const api = forgejoHttp(options, binding);
  const prefixes = (options.draftPrefixes ?? defaultDraftPrefixes).map((prefix) =>
    str(prefix).toUpperCase(),
  );
  const scope = digest(
    binding.tenantId,
    binding.teamId,
    binding.projectId,
    binding.sourceId,
    binding.origin,
    binding.repoId,
    binding.repo,
  );
  const statusesPath = (commit: string) => `statuses/${sha(commit)}`;
  const actor = (value: unknown) => identity(binding.origin, value);

  function path(key: ChangeKey) {
    if (binding.repoId !== key.repoId) throw Error("Mismatched Forgejo repository");
    return `pulls/${positiveId(key.number)}`;
  }

  async function assertRepo(signal?: AbortSignal) {
    const item = await api.data("", signal);
    if (String(positiveId(item.id)) !== binding.repoId)
      throw Error("Mismatched Forgejo repository");
  }

  function decode(item: JsonObject, key?: ChangeKey): ForgeChange {
    const number = positiveId(item.number);
    const base = object(item.base);
    const head = object(item.head);
    if (String(positiveId(base.repo_id)) !== binding.repoId)
      throw Error("Mismatched Forgejo repository");
    if (key && number !== key.number) throw Error("Unexpected Forgejo pull request number");
    if (
      typeof item.merged !== "boolean" ||
      typeof item.draft !== "boolean" ||
      (item.state !== "open" && item.state !== "closed")
    )
      throw Error("Invalid Forgejo pull request state");
    const author = actor(item.user);
    const landed = item.merged && item.merge_commit_sha ? sha(item.merge_commit_sha) : undefined;
    const revision = normalizedTime(item.updated_at);
    const sourceRepoId =
      typeof head.repo_id === "number" && head.repo_id > 0
        ? String(positiveId(head.repo_id))
        : null;
    return {
      repoId: binding.repoId,
      number,
      head: sha(head.sha),
      base: sha(base.sha),
      // Forgejo uses the internal pull ref in `ref` after the source branch is deleted.
      headRef: branch(text(head.label) || str(head.ref)),
      baseRef: branch(str(base.ref)),
      sourceRepoId,
      state: item.merged ? "merged" : item.state,
      draft: item.draft,
      title: str(item.title),
      body: text(item.body),
      url: `${binding.origin}${api.webPath}${number}`,
      autoMerge: item.auto_merge === true,
      checks: "unknown",
      approvals: [],
      ...(author && { author }),
      ...(landed && { landed }),
      ...(revision && { revision }),
    };
  }

  async function snapshot(key: ChangeKey, signal?: AbortSignal) {
    const item = await api.data(path(key), signal);
    return { item, change: decode(item, key) };
  }
  async function readChangeState(key: ChangeKey, signal?: AbortSignal) {
    return (await snapshot(key, signal)).change;
  }
  async function assertSnapshot(before: ForgeChange, signal?: AbortSignal): Promise<void> {
    const after = await readChangeState(before, signal);
    if (
      before.head !== after.head ||
      before.base !== after.base ||
      before.headRef !== after.headRef ||
      before.baseRef !== after.baseRef ||
      before.state !== after.state ||
      before.sourceRepoId !== after.sourceRepoId ||
      before.draft !== after.draft
    )
      throw Error("Forgejo pull request changed during the read");
  }

  async function reviewSnapshot(change: ForgeChange, signal?: AbortSignal) {
    const items = await api.pages(`${path(change)}/reviews`, signal);
    const decisions = new Map<string, ForgeReviewEvent>();
    const comments: ForgeReviewEvent[] = [];
    const key = { repoId: change.repoId, number: change.number };
    for (const item of items.sort((a, b) => positiveId(a.id) - positiveId(b.id))) {
      if (item.commit_id !== change.head) continue;
      const kind = reviewKinds[item.state as keyof typeof reviewKinds];
      const user = actor(item.user);
      if (!Object.hasOwn(reviewKinds, String(item.state)) || !kind || !user || item.team) continue;
      const identity = identityKey(user);
      if (item.stale === true || item.dismissed === true) {
        if (kind !== "comment") decisions.delete(identity);
        continue;
      }
      const occurredAt = normalizedTime(item.submitted_at);
      const event: ForgeReviewEvent = {
        id: digest(
          binding.origin,
          binding.repoId,
          String(change.number),
          change.head,
          String(positiveId(item.id)),
        ),
        change: key,
        head: change.head,
        actor: user,
        kind,
        ...(typeof item.body === "string" && { body: item.body }),
        ...(occurredAt && { occurredAt }),
      };
      if (kind === "comment") comments.push(event);
      else decisions.set(identity, event);
    }
    return [...decisions.values(), ...comments];
  }

  async function readBranch(ref: string, signal?: AbortSignal) {
    const name = branch(ref);
    await assertRepo(signal);
    const item = await api.data(
      `branches/${name.split("/").map(encodeURIComponent).join("/")}`,
      signal,
    );
    if (item.name !== name) throw Error("Unexpected Forgejo branch");
    return sha(object(item.commit).id);
  }

  async function openChange(change: OpenChange, signal?: AbortSignal) {
    await assertRepo(signal);
    const head = branch(change.headRef);
    const base = branch(change.baseRef);
    const opened = decode(
      await api.data("pulls", signal, "POST", {
        head,
        base,
        title: str(change.title),
        body: change.body,
      }),
    );
    if (
      opened.sourceRepoId !== binding.repoId ||
      opened.headRef !== head ||
      opened.baseRef !== base
    )
      throw Error("Unexpected Forgejo open receipt");
    return opened;
  }

  async function publishStatus(status: ForgeStatus, signal?: AbortSignal) {
    const route = statusesPath(status.sha);
    const context = statusKey(str(status.runId), str(status.stageId));
    const state = states[status.state];
    if (!state) throw Error("Invalid Forgejo status");
    const target = str(status.url);
    const description = [...(status.description ?? status.name)].slice(0, 255).join("");
    await assertRepo(signal);
    const latest = latestStatuses(await api.pages(route, signal)).get(context);
    if (
      latest &&
      latest.target_url === target &&
      (latest.status === state ||
        (state === "pending" && ["success", "failure", "error"].includes(text(latest.status))))
    )
      return String(positiveId(latest.id));
    const item = await api.data(route, signal, "POST", {
      context,
      state,
      target_url: target,
      description,
    });
    if (item.context !== context || item.status !== state || item.target_url !== target)
      throw Error("Unexpected Forgejo status receipt");
    return String(positiveId(item.id));
  }

  function decodeComment(item: JsonObject): ForgeComment {
    const author = actor(item.user);
    const revision = normalizedTime(item.updated_at);
    return {
      id: positiveId(item.id),
      body: text(item.body),
      ...(author && { author }),
      ...(revision && { revision }),
    };
  }

  const webhook = forgejoWebhook(binding, readChangeState);

  return {
    kind: "forgejo",
    binding,
    webhook,
    statusGuarantee: "lookup",
    guarantees: {
      openChange: "lookup",
      markReady: "idempotent",
      comment: "lookup",
      merge: "idempotent",
      revert: "lookup",
    },
    readChangeState,
    async readChange(key: ChangeKey, signal?: AbortSignal) {
      const change = await readChangeState(key, signal);
      if (change.state !== "open") return change;
      const [reviews, checks] = await Promise.all([
        reviewSnapshot(change, signal),
        change.sourceRepoId === binding.repoId
          ? api.pages(statusesPath(change.head), signal).then(checkState)
          : ("unknown" as const),
      ]);
      await assertSnapshot(change, signal);
      return {
        ...change,
        checks,
        approvals: reviews.flatMap((review) =>
          review.kind === "approved" &&
          review.actor.kind === "forgejo" &&
          options.isLinkedReviewer?.(review.actor)
            ? [identityKey(review.actor)]
            : [],
        ),
      };
    },
    async listCommits(key: ChangeKey, signal?: AbortSignal) {
      const before = await readChangeState(key, signal);
      const commits = (await api.pages(`${path(key)}/commits`, signal)).map((item) => ({
        sha: sha(item.sha),
      }));
      await assertSnapshot(before, signal);
      return commits;
    },
    async listFiles(key: ChangeKey, signal?: AbortSignal) {
      const { item, change } = await snapshot(key, signal);
      const files = (await api.pages(`${path(key)}/files`, signal)).map(file);
      if (item.changed_files !== undefined && item.changed_files !== files.length)
        throw Error("Incomplete Forgejo file list");
      await assertSnapshot(change, signal);
      return files;
    },
    async findByHead(ref: string, signal?: AbortSignal) {
      const name = branch(ref);
      await assertRepo(signal);
      return (await api.pages(pulls, signal))
        .map((item) => decode(item))
        .filter((change) => change.sourceRepoId === binding.repoId && change.headRef === name);
    },
    async reviews(key: ChangeKey, signal?: AbortSignal) {
      const before = await readChangeState(key, signal);
      const events = await reviewSnapshot(before, signal);
      await assertSnapshot(before, signal);
      return events;
    },
    publishStatus,
    readBranch,
    openChange,
    async markReady(change: ForgeChange, signal?: AbortSignal) {
      const current = await readChangeState(change, signal);
      if (!current.draft) return current;
      if (
        current.state !== "open" ||
        current.head !== change.head ||
        current.title !== change.title
      )
        throw Error("Forgejo pull request moved before marking ready");
      let title = current.title;
      for (
        let prefix = prefixes.find((value) => title.toUpperCase().startsWith(value));
        prefix;
        prefix = prefixes.find((value) => title.toUpperCase().startsWith(value))
      ) {
        title = title.slice(prefix.length).trimStart();
      }
      if (!title || title === current.title) throw Error("Unrecognized Forgejo draft prefix");
      const updated = decode(await api.data(path(change), signal, "PATCH", { title }), change);
      if (updated.draft || updated.head !== current.head)
        throw Error("Unexpected Forgejo ready receipt");
      return updated;
    },
    async listComments(key: ChangeKey, signal?: AbortSignal) {
      await readChangeState(key, signal);
      return (await api.pages(`issues/${key.number}/comments`, signal)).map(decodeComment);
    },
    async comment(key: ChangeKey, body: string, signal?: AbortSignal) {
      await readChangeState(key, signal);
      return decodeComment(
        await api.data(`issues/${key.number}/comments`, signal, "POST", { body: str(body) }),
      );
    },
    async merge(change: ForgeChange, signal?: AbortSignal) {
      const current = await readChangeState(change, signal);
      if (
        current.sourceRepoId !== binding.repoId ||
        current.headRef !== change.headRef ||
        current.baseRef !== change.baseRef
      )
        throw Error("Mismatched Forgejo merge target");
      if (current.state === "merged" && current.landed === change.head) return current;
      if (
        current.state !== "open" ||
        current.draft ||
        current.autoMerge ||
        current.head !== change.head ||
        current.base !== change.base
      )
        throw Error("Forgejo merge precondition changed");
      const response = await api.request(`${path(change)}/merge`, signal, "POST", {
        Do: "fast-forward-only",
        head_commit_id: sha(change.head),
        force_merge: false,
        merge_when_checks_succeed: false,
        delete_branch_after_merge: false,
      });
      await response.body?.cancel();
      return readChangeState(change, signal);
    },
    revert: openChange,
    async poll(cursor?: ForgejoPollCursor, signal?: AbortSignal) {
      if (
        cursor &&
        (cursor.binding !== scope ||
          !Number.isSafeInteger(cursor.page) ||
          cursor.page < 1 ||
          cursor.page > 1000 ||
          !Number.isSafeInteger(cursor.seen) ||
          cursor.seen < 0)
      )
        throw Error("Invalid Forgejo poll cursor");
      await assertRepo(signal);
      const page = cursor?.page ?? 1;
      const result = await api.page(pulls, page, signal);
      const seen = (cursor?.seen ?? 0) + result.items.length;
      const more = result.more || (result.total !== undefined && seen < result.total);
      if (more && (page >= 1000 || !result.items.length)) throw Error("Incomplete Forgejo polling");
      return {
        observations: result.items.map((item) => decode(item)),
        next: { binding: scope, page: more ? page + 1 : 1, seen: more ? seen : 0 },
      };
    },
  } satisfies ForgeAdapter<typeof webhook, ForgeChange, ForgejoPollCursor> & {
    readChangeState(key: ChangeKey, signal?: AbortSignal): Promise<ForgeChange>;
  };
}
