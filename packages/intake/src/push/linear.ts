import type { ExternalActor } from "../contract.ts";
import {
  date,
  digest,
  ignored,
  malformed,
  object,
  observe,
  type Payload,
  signedAdapter,
  string,
} from "./signature.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function actorFor(
  actor: Payload | undefined,
  organization: unknown,
  sessionCreator: boolean,
): ExternalActor | undefined {
  const user = string(actor?.id);
  if (!user) return undefined;
  const type = string(actor?.type);
  const bot = sessionCreator ? type !== undefined && type !== "user" : type !== "user";
  const displayName = string(actor?.name);
  const details = { externalId: user, bot, ...(displayName === undefined ? {} : { displayName }) };
  if (!bot && typeof organization === "string" && UUID.test(organization) && UUID.test(user))
    return { ...details, identity: { kind: "linear", organization, user } };
  return details;
}

export const linearAdapter = signedAdapter({
  provider: "linear",
  types: ["linear.issue_assigned", "linear.agent_session_created"],
  signatureHeader: "linear-signature",
  signedWindowMs: 60_000,
  inspect(body) {
    const session = object(body.agentSession);
    const data = session ?? object(body.data);
    const id = string(data?.id);
    const updatedAt = string(data?.updatedAt) ?? (session && string(body.createdAt));
    const webhookId = string(body.webhookId);
    const eventKey =
      webhookId && id && updatedAt
        ? digest(JSON.stringify([webhookId, id, updatedAt, body.type, body.action]))
        : undefined;
    const signedAt =
      typeof body.webhookTimestamp === "number" && Number.isSafeInteger(body.webhookTimestamp)
        ? body.webhookTimestamp
        : undefined;
    const occurredAt = date(body.createdAt);
    return {
      ...(eventKey === undefined ? {} : { eventKey }),
      ...(signedAt === undefined ? {} : { signedAt }),
      ...(occurredAt === undefined ? {} : { occurredAt }),
    };
  },
  parse(body, delivery) {
    const sessionEvent = body.type === "AgentSessionEvent" && body.action === "created";
    const session = sessionEvent ? object(body.agentSession) : undefined;
    const issue = sessionEvent ? object(session?.issue) : object(body.data);
    const assignee = string(sessionEvent ? session?.appUserId : issue?.assigneeId);
    const assignment =
      body.type === "Issue" &&
      assignee &&
      (body.action === "create" ||
        (body.action === "update" && Object.hasOwn(object(body.updatedFrom) ?? {}, "assigneeId")));
    if (!(sessionEvent || assignment)) return ignored();
    const externalId = string(issue?.id);
    const title = string(issue?.title);
    if (!externalId || !title) return malformed("Missing Linear issue or title");
    const team = string(issue?.teamId) ?? string(object(issue?.team)?.id);
    const description = string(issue?.description);
    const url = string(issue?.url) ?? string(body.url);
    const actor = sessionEvent
      ? actorFor(object(session?.creator), body.organizationId ?? session?.organizationId, true)
      : actorFor(object(body.actor), body.organizationId, false);
    const labels = Array.isArray(issue?.labelIds)
      ? [
          ...new Set(
            issue.labelIds.filter((item): item is string => typeof item === "string" && !!item),
          ),
        ]
      : undefined;
    return {
      ok: true,
      observations: [
        observe(delivery, {
          type: sessionEvent ? "linear.agent_session_created" : "linear.issue_assigned",
          externalId,
          title,
          ...(description === undefined ? {} : { body: description }),
          ...(url === undefined ? {} : { url }),
          ...(actor === undefined ? {} : { actor }),
          ...(labels === undefined ? {} : { labels }),
          fields: {
            action: String(body.action),
            ...(team === undefined ? {} : { team }),
            ...(assignee === undefined ? {} : { assignee }),
            ...(labels === undefined ? {} : { labels }),
          },
        }),
      ],
    };
  },
});
