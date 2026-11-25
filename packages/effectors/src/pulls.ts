import {
  applied,
  array,
  asEffect,
  boolean,
  type Context,
  type EffectFailure,
  fail,
  graphql,
  link,
  number,
  object,
  type PullResult,
  positiveInt,
  string,
  transportError,
  webUrl,
} from "./github.ts";

export const branch = (ref: string) => ref.replace(/^refs\/heads\//, "");
const pullFields = "number url headRefOid";

function restPull(pull: Record<string, unknown>): PullResult {
  return {
    number: number(pull.number),
    url: link(pull.html_url),
    headSha: string(object(pull.head).sha),
  };
}

export function graphPull(pull: Record<string, unknown>): PullResult {
  return { number: number(pull.number), url: link(pull.url), headSha: string(pull.headRefOid) };
}

function pulls(context: Context, head?: string) {
  const query = new URLSearchParams({ state: "all" });
  if (head) query.set("head", `${context.owner}:${head}`);
  query.set("per_page", "100");
  return context.options.client.pages(
    `${context.path}/pulls?${query}`,
    (value) => array(value).map(object),
    {
      signal: context.signal,
    },
  );
}

async function findByHead(context: Context, ref: string) {
  const result = await pulls(context, ref);
  if (!result.ok) return transportError(result.error);
  const matches = result.value.filter((pull) => {
    const head = object(pull.head);
    if (head.ref !== ref) return false;
    if (head.repo != null)
      return string(object(head.repo).full_name).toLowerCase() === context.slug.toLowerCase();
    const [owner, labelRef] = typeof head.label === "string" ? head.label.split(":") : [];
    return owner?.toLowerCase() === context.owner.toLowerCase() && labelRef === ref;
  });
  const pull =
    matches.find((pull) => hasMarker(pull, context)) ??
    matches.find((pull) => pull.state === "open") ??
    matches[0];
  return { ok: true as const, value: pull && restPull(pull) };
}

function sourceNumber(context: Context, kind: "issue" | "pull_request") {
  const { repo, source } = context.request.workItem;
  if (
    (repo && repo.toLowerCase() !== context.slug.toLowerCase()) ||
    !new RegExp(`^github\\.${kind}(?:[._]|$)`).test(source.type)
  )
    return undefined;
  const id = source.externalId?.match(/^#?([1-9]\d*)$/)?.[1];
  const url = source.url ? webUrl(source.url) : undefined;
  const [, owner, name, resource, fromUrl] = url?.pathname.split("/") ?? [];
  const sameRepo = `${owner}/${name}`.toLowerCase() === context.slug.toLowerCase();
  const value = Number(
    id ?? (sameRepo && resource === (kind === "issue" ? "issues" : "pull") ? fromUrl : undefined),
  );
  return positiveInt(value) ? value : undefined;
}

function hasMarker(item: Record<string, unknown>, { options, marker }: Context) {
  if (typeof item.body !== "string") return false;
  const body = item.body.trimEnd();
  if (body !== marker && !body.startsWith(`${marker}\n\n`) && !body.endsWith(`\n\n${marker}`))
    return false;
  return item.user != null && object(item.user).login === options.botLogin;
}

export async function openPull(context: Context) {
  const { request, options, path, signal, marker } = context;
  const git = request.change?.git;
  if (!git) return fail("change_required", "Opening a pull request requires a git change");
  const head = branch(git.ref);
  const base = branch(git.baseRef);
  const runUrl = webUrl(options.runBaseUrl);
  const headline = request.params.readinessHeadline;
  if (!head || !base) return fail("invalid_change", "The change requires head and base refs");
  if (!runUrl || runUrl.search || runUrl.hash)
    return fail("invalid_run_url", "Configure a valid Factory web app URL");
  if (headline !== undefined && typeof headline !== "string")
    return fail("invalid_params", "The readiness headline must be text");

  const earlier = await findByHead(context, head);
  if (!earlier.ok) return earlier;
  if (earlier.value) return applied(earlier.value);

  const issue = sourceNumber(context, "issue");
  const runLink = `${runUrl.href.replace(/\/+$/, "")}/runs/${encodeURIComponent(request.runId)}`;
  const summary = headline
    ?.trim()
    .replace(/[\r\n]+/g, " ")
    .replace(/^[`~]{3,}/, "\\$&");
  const body = [summary, `[Factory run](<${runLink}>)`, issue && `Closes #${issue}`, marker]
    .filter(Boolean)
    .join("\n\n");

  const created = await options.client.request(
    `${path}/pulls`,
    (value) => restPull(object(value)),
    {
      method: "POST",
      body: { title: request.workItem.title, body, base, head, draft: true },
      signal,
    },
  );
  if (!created.ok && created.error.status === 422) {
    // GitHub may have accepted a concurrent create between the lookup and this POST.
    const recovered = await findByHead(context, head);
    if (!recovered.ok) return recovered;
    if (recovered.value) return applied(recovered.value);
  }
  return asEffect(created);
}

export async function comment(context: Context) {
  const {
    request,
    options: { client },
    path,
    signal,
    marker,
  } = context;
  const target =
    request.params.number ??
    sourceNumber(context, "issue") ??
    sourceNumber(context, "pull_request");
  const text = request.params.body;
  if (!positiveInt(target) || typeof text !== "string" || !text.trim())
    return fail("invalid_params", "A comment requires an issue or PR number and a body");
  const endpoint = `${path}/issues/${target}/comments`;
  const prior = await client.pages(
    `${endpoint}?per_page=100`,
    (value) => array(value).map(object),
    { signal },
  );
  if (!prior.ok) return transportError(prior.error);
  const decode = (value: unknown) => {
    const comment = object(value);
    return { id: number(comment.id), number: target, url: link(comment.html_url) };
  };
  const existing = prior.value.find((item) => hasMarker(item, context));
  if (existing) return applied(decode(existing));
  return asEffect(
    await client.request(endpoint, decode, {
      method: "POST",
      body: { body: `${marker}\n\n${text}` },
      signal,
    }),
  );
}

async function resolvePullNumber(context: Context): Promise<number | EffectFailure> {
  const { change, params } = context.request;
  if (params.number !== undefined)
    return positiveInt(params.number)
      ? params.number
      : fail("invalid_params", "The pull request number must be a positive integer");
  if (change) {
    const found = await findByHead(context, branch(change.git.ref));
    if (!found.ok) return found;
    if (found.value) return found.value.number;
  }
  return (
    sourceNumber(context, "pull_request") ??
    fail("pull_request_not_found", "Supply a pull request number or a change with a pull request")
  );
}

export async function readPull<T>(
  context: Context,
  fields: string,
  decode: (pull: Record<string, unknown>) => T,
) {
  const target = await resolvePullNumber(context);
  if (typeof target !== "number") return target;
  const response = await graphql(
    context,
    `query EffectPullRequest($owner: String!, $name: String!, $number: Int!) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $number) { ${pullFields} id ${fields} }
      }
    }`,
    { owner: context.owner, name: context.repo, number: target },
    (data) => {
      const pull = data.repository == null ? null : object(data.repository).pullRequest;
      if (pull == null) return null;
      const record = object(pull);
      if (record.number !== target) throw Error();
      return decode(record);
    },
  );
  if (!response.ok) return response;
  return response.value === null
    ? fail("pull_request_not_found", "GitHub did not return the pull request")
    : { ok: true as const, value: response.value };
}

export function mutationInput(context: Context, pullRequestId: string) {
  return { pullRequestId, clientMutationId: context.request.idempotencyKey };
}

export async function markReady(context: Context) {
  const prior = await readPull(context, "isDraft", (item) => ({
    id: string(item.id),
    draft: boolean(item.isDraft),
    pull: graphPull(item),
  }));
  if (!prior.ok) return prior;
  if (!prior.value.draft) return applied(prior.value.pull);

  const result = await graphql(
    context,
    `mutation EffectMarkReady($input: MarkPullRequestReadyForReviewInput!) {
      markPullRequestReadyForReview(input: $input) { pullRequest { ${pullFields} isDraft } }
    }`,
    { input: mutationInput(context, prior.value.id) },
    (data) => {
      const pull = object(object(data.markPullRequestReadyForReview).pullRequest);
      if (pull.isDraft !== false || pull.number !== prior.value.pull.number) throw Error();
      return graphPull(pull);
    },
  );
  return result.ok ? applied(result.value) : result;
}

export async function revert(context: Context) {
  const original = await readPull(context, "merged", (item) => ({
    number: number(item.number),
    id: string(item.id),
    merged: boolean(item.merged),
  }));
  if (!original.ok) return original;
  if (!original.value.merged)
    return fail("not_merged", "Only a merged pull request can be reverted");

  const existing = await pulls(context);
  if (!existing.ok) return transportError(existing.error);
  const recovered = existing.value.find((pull) => hasMarker(pull, context));
  if (recovered) return applied(restPull(recovered));

  const result = await graphql(
    context,
    `mutation EffectRevert($input: RevertPullRequestInput!) {
      revertPullRequest(input: $input) { revertPullRequest { ${pullFields} isDraft } }
    }`,
    {
      input: {
        ...mutationInput(context, original.value.id),
        draft: true,
        body: `Reverts #${original.value.number}.\n\n${context.marker}`,
      },
    },
    (data) => {
      const pull = object(object(data.revertPullRequest).revertPullRequest);
      if (pull.isDraft !== true) throw Error();
      return graphPull(pull);
    },
  );
  return result.ok ? applied(result.value) : result;
}
