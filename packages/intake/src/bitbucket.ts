import { createHmac, timingSafeEqual } from "node:crypto";
import {
  bitbucketIdentity,
  type createBitbucketClient,
  type ForgeAdapter,
  identityKey,
  type JsonObject,
  normalizedTime,
} from "@agentrail/forges";
import type { InboundDelivery, SourceSecrets } from "./contract.ts";
import {
  deliveryDigest,
  type ForgeIntakeObservation,
  type ForgeIntakeResult,
  type ForgePollCursor,
  id,
  observe,
  pollForgePage,
  type VerifiedDelivery,
  type VerifyResult,
} from "./gitlab.ts";
import { parseGitHubCommentCommand } from "./push/github-comment.ts";
import { jsonBody, object, refuse, string } from "./push/signature.ts";

const types = [
  "bitbucket.issue",
  "bitbucket.pull_request",
  "bitbucket.approved",
  "bitbucket.changes_requested",
  "bitbucket.pull_request_comment",
] as const;

export function createBitbucketWebhook(client: ReturnType<typeof createBitbucketClient>) {
  const { binding } = client;
  function verify(delivery: InboundDelivery, secrets: SourceSecrets, _now?: number): VerifyResult {
    if (delivery.sourceId !== binding.sourceId || secrets.sourceId !== binding.sourceId)
      return refuse("unsupported", "Bitbucket delivery or secret is for a different source");
    if (delivery.body.byteLength > 10 * 1024 * 1024)
      return refuse("unsupported", "Provider payload is too large");
    const signature = delivery.headers["x-hub-signature"];
    if (!signature) return refuse("missing_signature", "Missing Bitbucket webhook signature");
    if (!/^sha256=[a-f0-9]{64}$/i.test(signature))
      return refuse("bad_signature", "Invalid Bitbucket webhook signature");
    const given = Buffer.from(signature.slice(7), "hex");
    let matched = false;
    for (const secret of secrets.secrets) {
      const expected = createHmac("sha256", secret).update(delivery.body).digest();
      matched = (timingSafeEqual(given, expected) && secret.length > 0) || matched;
    }
    if (!matched) return refuse("bad_signature", "Invalid Bitbucket webhook signature");
    return {
      ok: true,
      delivery: {
        ...delivery,
        provider: "bitbucket",
        auth: "signature",
        eventKey: `${deliveryDigest(delivery.body)}:${delivery.headers["x-event-key"] ?? ""}`,
      },
    };
  }
  function bound(repository: unknown) {
    return string(object(repository)?.uuid)?.toLowerCase() === binding.repoId;
  }
  function html(value: JsonObject) {
    return string(object(object(value.links)?.html)?.href);
  }
  function decode(resource: "changes" | "issues", value: JsonObject, auth: "signature" | "poll") {
    const number = id(value.id);
    const revision = normalizedTime(value.updated_on ?? value.created_on);
    const title = string(value.title);
    if (!number || !revision || !title) return undefined;
    const user = value.author ?? value.reporter;
    const source = object(value.source);
    const head = string(object(source?.commit)?.hash);
    return observe(binding, "bitbucket", auth, {
      type: resource === "issues" ? "bitbucket.issue" : "bitbucket.pull_request",
      number,
      revision,
      title,
      body: string(value.description) ?? string(object(value.content)?.raw),
      url: html(value),
      actor: user == null ? undefined : bitbucketIdentity(user),
      fields: { state: string(value.state) ?? null, head: head ?? null },
    });
  }
  async function parse(
    delivery: VerifiedDelivery,
    signal?: AbortSignal,
  ): Promise<ForgeIntakeResult> {
    if (
      delivery.provider !== "bitbucket" ||
      delivery.auth !== "signature" ||
      delivery.sourceId !== binding.sourceId
    )
      return { ok: false, code: "unsupported_event", message: "Bitbucket webhook proof required" };
    const payload = jsonBody(delivery.body);
    if (!payload || !bound(payload.repository))
      return { ok: false, code: "malformed", message: "Invalid or mismatched Bitbucket webhook" };
    const event = delivery.headers["x-event-key"];
    const issue = object(payload.issue);
    if (event === "issue:created" && issue && !payload.pullrequest) {
      const observation = decode("issues", issue, "signature");
      return { ok: true, observations: observation ? [observation] : [] };
    }
    const pr = object(payload.pullrequest);
    const number = id(pr?.id);
    if (!pr || !number || !bound(object(pr.destination)?.repository))
      return {
        ok: false,
        code: "malformed",
        message: "Missing or mismatched Bitbucket pull request",
      };
    if (
      (event === "pullrequest:created" || event === "pullrequest:updated") &&
      !payload.comment &&
      !payload.approval &&
      !payload.changes_request
    ) {
      const observation = decode("changes", pr, "signature");
      return { ok: true, observations: observation ? [observation] : [] };
    }
    const title = string(pr.title) ?? `Pull request #${number}`;
    if (event === "pullrequest:comment_created") {
      const comment = object(payload.comment);
      const note = id(comment?.id);
      const body = string(object(comment?.content)?.raw);
      const revision = normalizedTime(comment?.created_on);
      const updated = normalizedTime(comment?.updated_on);
      if (updated && updated !== revision) return { ok: true, observations: [] };
      if (!note || !body || !revision || !comment?.user)
        return { ok: false, code: "malformed", message: "Invalid Bitbucket comment" };
      const command = parseGitHubCommentCommand(body);
      if (command.kind === "ignored" || command.kind === "rejected")
        return { ok: true, observations: [] };
      return {
        ok: true,
        observations: [
          observe(binding, "bitbucket", "signature", {
            type: "bitbucket.pull_request_comment",
            number,
            revision,
            unique: String(note),
            title,
            url: html(pr),
            actor: bitbucketIdentity(comment.user),
            body:
              command.kind === "run"
                ? command.instructions
                : command.kind === "guide"
                  ? command.message
                  : undefined,
            fields: { commentId: note, command: command.kind },
          }),
        ],
      };
    }
    if (event === "pullrequest:approved" || event === "pullrequest:changes_request_created") {
      const kind = event === "pullrequest:approved" ? "approved" : "changes_requested";
      const action = object(kind === "approved" ? payload.approval : payload.changes_request);
      const user = action?.user ?? payload.actor;
      if (!user) return { ok: false, code: "malformed", message: "Invalid Bitbucket reviewer" };
      const actor = bitbucketIdentity(user);
      const hash = string(object(object(pr.source)?.commit)?.hash);
      if (!hash) return { ok: false, code: "malformed", message: "Missing Bitbucket review head" };
      const head = await client.resolveCommit(hash, signal);
      // X-Event-Key is not covered by the body HMAC. Confirm the state and reviewer via the API.
      const reviews = await client.reviews({ repoId: binding.repoId, number }, signal);
      const review = reviews.find(
        (r) => r.kind === kind && r.head === head && identityKey(r.actor) === identityKey(actor),
      );
      return {
        ok: true,
        observations: review
          ? [
              observe(binding, "bitbucket", "signature", {
                type: `bitbucket.${kind}`,
                number,
                unique: review.id,
                revision: review.occurredAt,
                title,
                url: html(pr),
                actor: review.actor,
                fields: { head: review.head },
              }),
            ]
          : [],
      };
    }
    return { ok: false, code: "unsupported_event", message: "Unsupported Bitbucket webhook event" };
  }
  return { provider: "bitbucket" as const, types, verify, parse, decode };
}

export function createBitbucketForge(client: ReturnType<typeof createBitbucketClient>) {
  const webhook = createBitbucketWebhook(client);
  return {
    ...client,
    webhook,
    poll(cursor?: ForgePollCursor, signal?: AbortSignal) {
      return pollForgePage(
        client.binding,
        cursor,
        (resource, next, etag) =>
          client.pollPage(resource === "issues" ? "issues" : "pullrequests", next, etag, signal),
        (resource, item) => webhook.decode(resource, item, "poll"),
      );
    },
  } satisfies ForgeAdapter<typeof webhook, ForgeIntakeObservation, ForgePollCursor>;
}
