import { createHash, timingSafeEqual } from "node:crypto";
import {
  type createGitLabClient,
  digest,
  type ForgeAdapter,
  type ForgeBinding,
  type ForgeIdentity,
  type ForgePage,
  gitLabIdentity,
  identityKey,
  type JsonObject,
  normalizedTime,
} from "@agentrail/forges";
import type {
  InboundDelivery,
  IntakeObservation,
  VerifiedDelivery as LegacyVerifiedDelivery,
  VerifyResult as LegacyVerifyResult,
  ParseResult,
  SourceSecrets,
} from "./contract.ts";
import { parseGitHubCommentCommand } from "./push/github-comment.ts";
import { jsonBody, object, refuse, string } from "./push/signature.ts";

export type VerifiedDelivery =
  | LegacyVerifiedDelivery
  | (Omit<LegacyVerifiedDelivery, "auth" | "provider" | "transport"> & {
      provider: "gitlab";
      auth: "token";
      transport: "webhook";
    });
export type VerifyResult =
  | LegacyVerifyResult
  | { ok: true; delivery: Extract<VerifiedDelivery, { auth: "token" }> };
export type ForgeIntakeObservation = Omit<IntakeObservation, "source"> & {
  source: Omit<IntakeObservation["source"], "auth"> & { auth: "token" | "signature" | "poll" };
  forgeIdentity?: ForgeIdentity;
};
export type ForgeIntakeResult =
  | { ok: true; observations: ForgeIntakeObservation[] }
  | Extract<ParseResult, { ok: false }>;

export type ForgePollCursor = {
  /** Persist only after durable admission of every observation on the page. */
  binding: string;
  resource: "changes" | "issues";
  next?: string;
  etags: Partial<Record<"changes" | "issues", string>>;
};
export function deliveryDigest(body: Uint8Array) {
  return `sha256:${createHash("sha256").update(body).digest("hex")}`;
}
export function deliveryUuid(value: string | undefined) {
  const uuid = value?.startsWith("{") && value.endsWith("}") ? value.slice(1, -1) : value;
  const match = /^([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.exec(uuid ?? "");
  return match?.[1]?.toLowerCase();
}
export function id(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}
export function observe(
  binding: Readonly<ForgeBinding>,
  provider: string,
  auth: ForgeIntakeObservation["source"]["auth"],
  event: {
    type: string;
    number: number;
    revision?: string | undefined;
    actor?: ForgeIdentity | undefined;
    title: string;
    body?: string | undefined;
    url?: string | undefined;
    unique?: string;
    fields?: ForgeIntakeObservation["fields"];
  },
): ForgeIntakeObservation {
  const { type, number, title, revision, actor, body, url, unique, fields } = event;
  const key = digest(
    binding.origin,
    binding.repoId,
    type,
    String(number),
    unique ?? "",
    revision ?? "",
    typeof fields?.head === "string" ? fields.head : "",
    ...(revision ? [] : [title, body ?? ""]),
  );
  return {
    source: { id: binding.sourceId, provider, auth },
    type,
    deliveryId: `${binding.sourceId}:${key}`,
    externalId: String(number),
    title,
    repo: binding.repo,
    fields: { repoId: binding.repoId, number, ...fields },
    ...(body !== undefined && { body }),
    ...(url && { url }),
    ...(revision && { occurredAt: revision }),
    ...(actor && {
      actor: { externalId: identityKey(actor), displayName: actor.login },
      forgeIdentity: actor,
    }),
  };
}
export async function pollForgePage(
  binding: Readonly<ForgeBinding>,
  cursor: ForgePollCursor | undefined,
  getPage: (resource: "changes" | "issues", next?: string, etag?: string) => Promise<ForgePage>,
  decode: (resource: "changes" | "issues", item: JsonObject) => ForgeIntakeObservation | undefined,
) {
  const scope = digest(
    binding.tenantId,
    binding.teamId,
    binding.projectId,
    binding.sourceId,
    binding.origin,
    binding.repoId,
  );
  if (
    cursor &&
    (cursor.binding !== scope || (cursor.resource !== "issues" && cursor.resource !== "changes"))
  )
    throw Error("Invalid forge polling cursor");
  const resource = cursor?.resource ?? "changes";
  const page = await getPage(
    resource,
    cursor?.next,
    cursor?.next ? undefined : cursor?.etags[resource],
  );
  const etags = { ...cursor?.etags };
  // A first-page ETag doesn't describe a multi-page collection.
  if (page.next || cursor?.next) delete etags[resource];
  else if (page.etag) etags[resource] = page.etag;
  else if (!page.unchanged) delete etags[resource];
  const next: ForgePollCursor = {
    binding: scope,
    resource: page.next ? resource : resource === "issues" ? "changes" : "issues",
    etags,
    ...(page.next && { next: page.next }),
  };
  return {
    observations: page.items.flatMap((item) => {
      const observation = decode(resource, item);
      return observation ? [observation] : [];
    }),
    next,
  };
}

type Hint = { resource: "issues" | "merge_requests" | "pipelines"; number: number; note?: number };
const types = [
  "gitlab.issue",
  "gitlab.merge_request",
  "gitlab.pipeline",
  "gitlab.issue_comment",
  "gitlab.merge_request_comment",
] as const;
export function createGitLabWebhook(client: ReturnType<typeof createGitLabClient>) {
  const { binding } = client;
  function verify(delivery: InboundDelivery, secrets: SourceSecrets, _now?: number): VerifyResult {
    if (
      delivery.transport !== "webhook" ||
      delivery.sourceId !== binding.sourceId ||
      secrets.sourceId !== binding.sourceId
    )
      return refuse("unsupported", "GitLab requires direct, source-bound webhook ingress");
    if (delivery.body.byteLength > 10 * 1024 * 1024)
      return refuse("unsupported", "Provider payload is too large");
    const token = delivery.headers["x-gitlab-token"];
    if (!token) return refuse("missing_signature", "Missing GitLab webhook token");
    const given = createHash("sha256").update(token).digest();
    let matched = false;
    for (const secret of secrets.secrets) {
      const candidate = createHash("sha256").update(secret).digest();
      matched = (timingSafeEqual(given, candidate) && secret.length > 0) || matched;
    }
    if (!matched) return refuse("bad_signature", "Invalid GitLab webhook token");
    const { "x-gitlab-token": _, ...headers } = delivery.headers;
    return {
      ok: true,
      delivery: {
        ...delivery,
        headers,
        transport: "webhook",
        provider: "gitlab",
        auth: "token",
        eventKey: deliveryUuid(headers["x-gitlab-event-uuid"]) ?? deliveryDigest(delivery.body),
      },
    };
  }
  function hint(delivery: VerifiedDelivery): Hint | Extract<ParseResult, { ok: false }> {
    if (
      delivery.provider !== "gitlab" ||
      delivery.auth !== "token" ||
      delivery.sourceId !== binding.sourceId
    )
      return { ok: false, code: "unsupported_event", message: "GitLab webhook proof required" };
    const body = jsonBody(delivery.body);
    const item = object(body?.object_attributes);
    if (!body || !item || String(object(body.project)?.id ?? body.project_id) !== binding.repoId)
      return { ok: false, code: "malformed", message: "Invalid or mismatched GitLab webhook" };
    const number = id(item.iid);
    if (body.object_kind === "issue" && number) return { resource: "issues", number };
    if (body.object_kind === "merge_request" && number)
      return { resource: "merge_requests", number };
    const pipeline = id(item.id);
    if (body.object_kind === "pipeline" && pipeline)
      return { resource: "pipelines", number: pipeline };
    const note = id(item.id);
    if (body.object_kind === "note" && note && item.action !== "update") {
      const mr = id(object(body.merge_request)?.iid);
      const issue = id(object(body.issue)?.iid);
      if (item.noteable_type === "MergeRequest" && mr)
        return { resource: "merge_requests", number: mr, note };
      if (item.noteable_type === "Issue" && issue)
        return { resource: "issues", number: issue, note };
    }
    return { ok: false, code: "unsupported_event", message: "Unsupported GitLab webhook event" };
  }
  function decode(
    resource: Hint["resource"],
    item: JsonObject,
    auth: "token" | "poll",
  ): ForgeIntakeObservation | undefined {
    const number = id(resource === "pipelines" ? item.id : item.iid);
    const revision = normalizedTime(item.updated_at ?? item.created_at);
    if (!number || !revision) return undefined;
    const type =
      resource === "issues"
        ? "gitlab.issue"
        : resource === "merge_requests"
          ? "gitlab.merge_request"
          : "gitlab.pipeline";
    const user = item.author ?? item.user;
    return observe(binding, "gitlab", auth, {
      type,
      number,
      revision,
      title: string(item.title) ?? `Pipeline #${number}`,
      body: string(item.description),
      url: string(item.web_url),
      actor: user == null ? undefined : gitLabIdentity(binding.origin, user),
      fields: { state: string(item.state ?? item.status) ?? null, head: string(item.sha) ?? null },
    });
  }
  /** Do not admit a token-authenticated body. Rebuild the observation from the bound GitLab API. */
  async function parse(
    delivery: VerifiedDelivery,
    signal?: AbortSignal,
  ): Promise<ForgeIntakeResult> {
    const target = hint(delivery);
    if ("ok" in target) return target;
    const { number, resource, note } = target;
    const item =
      resource === "issues"
        ? await client.readIssue(number, signal)
        : resource === "merge_requests"
          ? await client.readRawChange({ repoId: binding.repoId, number }, signal)
          : await client.readPipeline(number, signal);
    if ((resource === "pipelines" ? item.id : item.iid) !== number)
      return { ok: false, code: "malformed", message: "Unexpected GitLab object" };
    if (note && resource !== "pipelines") {
      const record = await client.readNote(resource, number, note, signal);
      const body = string(record.body);
      const revision = normalizedTime(record.created_at);
      const updated = normalizedTime(record.updated_at);
      if (
        record.id !== note ||
        record.system ||
        !body ||
        !revision ||
        !record.author ||
        (updated && updated !== revision)
      )
        return { ok: true, observations: [] };
      const command = parseGitHubCommentCommand(body);
      if (command.kind === "ignored" || command.kind === "rejected")
        return { ok: true, observations: [] };
      return {
        ok: true,
        observations: [
          observe(binding, "gitlab", "token", {
            type: resource === "issues" ? "gitlab.issue_comment" : "gitlab.merge_request_comment",
            number,
            revision,
            unique: String(note),
            title: string(item.title) ?? `Comment on #${number}`,
            body:
              command.kind === "run"
                ? command.instructions
                : command.kind === "guide"
                  ? command.message
                  : undefined,
            url: string(item.web_url),
            actor: gitLabIdentity(binding.origin, record.author),
            fields: { commentId: note, command: command.kind },
          }),
        ],
      };
    }
    const observation = decode(resource, item, "token");
    return { ok: true, observations: observation ? [observation] : [] };
  }
  return { provider: "gitlab" as const, types, verify, parse, decode };
}
export function createGitLabForge(client: ReturnType<typeof createGitLabClient>) {
  const webhook = createGitLabWebhook(client);
  return {
    ...client,
    webhook,
    poll(cursor?: ForgePollCursor, signal?: AbortSignal) {
      return pollForgePage(
        client.binding,
        cursor,
        (resource, next, etag) =>
          client.pollPage(resource === "issues" ? "issues" : "merge_requests", next, etag, signal),
        (resource, item) =>
          webhook.decode(resource === "issues" ? "issues" : "merge_requests", item, "poll"),
      );
    },
  } satisfies ForgeAdapter<typeof webhook, ForgeIntakeObservation, ForgePollCursor>;
}
