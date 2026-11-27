import { createHash } from "node:crypto";
import type { Effector, EffectRequest, EffectResult } from "@agentrail/workflow";
import { type LinearClient, type LinearError, object, readPage, text, uuid } from "./client.ts";
import { matchesInstallation } from "./poll.ts";
import {
  LINEAR_SESSION_CREATED,
  LINEAR_SESSION_PROMPTED,
  type LinearInstallation,
} from "./session.ts";

export const LINEAR_EFFECTOR_SHAPES = [
  { name: "linear.comment", requiresApproval: false, guarantee: "lookup" },
  { name: "linear.agent_activity", requiresApproval: false, guarantee: "lookup" },
] as const satisfies readonly Pick<Effector, "name" | "requiresApproval" | "guarantee">[];

const sessionQuery = `query ProgressSession($id: String!) {
  viewer { id app }
  organization { id }
  agentSession(id: $id) { id appUser { id } issue { id } }
}`;
const findComment = `query FindComment($id: ID!) {
  comments(first: 2, includeArchived: true, filter: { id: { eq: $id } }) {
    nodes { id url issue { id } }
    pageInfo { hasNextPage endCursor }
  }
}`;
const createComment = `mutation CreateComment($input: CommentCreateInput!) {
  commentCreate(input: $input) { success comment { id url } }
}`;
const findActivity = `query FindActivity($id: ID!) {
  agentActivities(first: 2, includeArchived: true, filter: { id: { eq: $id } }) {
    nodes { id agentSession { id } }
    pageInfo { hasNextPage endCursor }
  }
}`;
const createActivity = `mutation CreateActivity($input: AgentActivityCreateInput!) {
  agentActivityCreate(input: $input) { success agentActivity { id } }
}`;

const activityTypes = ["thought", "elicitation", "response", "error"];

function effectId(installation: LinearInstallation, name: string, key: string) {
  // Linear accepts caller-supplied UUID v4 IDs. Keep the version and variant fixed while
  // deriving the remaining bits from the stable effect key and installation.
  const bytes = createHash("sha256")
    .update(
      JSON.stringify([
        "agentrail.linear",
        installation.organizationId,
        installation.appUserId,
        name,
        key,
      ]),
    )
    .digest();
  const hex = bytes.toString("hex", 0, 16);
  const variant = ((bytes.readUInt8(8) & 0x3f) | 0x80).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(18, 20)}-${hex.slice(20)}`;
}

function failure(code: string, message: string, retryable: boolean): EffectResult {
  return { ok: false, error: { code, message }, retryable };
}

/**
 * A read before the write. Nothing was sent, so the failure is reported as itself: a refused
 * read (no token, HTTP 401 or 403) is `linear_refused`. A transient one stays retryable, and the
 * workflow decides when lookups that keep failing leave an earlier attempt unsettled (ADR-0018).
 */
function readFailed(error: LinearError): EffectResult {
  return failure(error.code, error.message, error.retryable);
}

/**
 * The write itself. A transient failure may have landed: it stays retryable, so the retry waits
 * the ambiguity window and looks first. A refusal may be Linear rejecting a caller-supplied ID
 * an earlier attempt already created, so it can't be told apart from success: outcome_unknown.
 */
function writeFailed(error: LinearError): EffectResult {
  return failure(error.retryable ? error.code : "outcome_unknown", error.message, error.retryable);
}

function sessionIdFor(request: EffectRequest) {
  const { source } = request.workItem;
  if (source.type === LINEAR_SESSION_CREATED || source.type === LINEAR_SESSION_PROMPTED)
    return uuid(source.externalId);
}

function success(key: "commentId" | "activityId", id: string, url?: string): EffectResult {
  return { ok: true, result: { [key]: id }, ...(url ? { externalUrl: url } : {}) };
}

export function createLinearEffectors(
  client: LinearClient,
  installation: LinearInstallation,
): Effector[] {
  if (!uuid(installation.organizationId) || !uuid(installation.appUserId))
    throw Error("Linear installation requires workspace and app user UUIDs");
  return LINEAR_EFFECTOR_SHAPES.map((shape) => ({
    ...shape,
    async apply(request, signal) {
      const isComment = shape.name === "linear.comment";
      const sessionId = sessionIdFor(request);
      const body = text(request.params.body);
      const type = request.params.type;
      const validType = typeof type === "string" && activityTypes.includes(type);
      if (
        request.effect !== shape.name ||
        !sessionId ||
        !request.idempotencyKey ||
        !body?.trim() ||
        body.length > 250_000 ||
        (!isComment && !validType)
      )
        return failure(
          "invalid_linear_effect",
          "Linear progress needs a session, message and valid activity type",
          false,
        );

      const sessionResponse = await client.graphql(sessionQuery, { id: sessionId }, signal);
      if (!sessionResponse.ok) return readFailed(sessionResponse.error);
      const session = object(sessionResponse.value.agentSession);
      if (
        !matchesInstallation(sessionResponse.value, installation) ||
        session?.id !== sessionId ||
        object(session.appUser)?.id !== installation.appUserId
      )
        return failure(
          "linear_refused",
          "The Linear session is outside this app installation",
          false,
        );
      const issueId = uuid(object(session.issue)?.id);
      if (isComment && !issueId)
        return failure(
          "invalid_linear_effect",
          "The Linear session needs an issue for a comment",
          false,
        );

      const id = effectId(installation, shape.name, request.idempotencyKey);
      const existing = await client.graphql(isComment ? findComment : findActivity, { id }, signal);
      if (!existing.ok) return readFailed(existing.error);
      const page = readPage(existing.value[isComment ? "comments" : "agentActivities"]);
      const resultKey = isComment ? "commentId" : "activityId";
      if (!page || page.next || page.nodes.length > 1)
        return failure(
          "linear_bad_response",
          "Linear lookup did not confirm the earlier effect",
          true,
        );
      if (page.nodes.length === 1) {
        const record = object(page.nodes[0]);
        const target = isComment ? object(record?.issue)?.id : object(record?.agentSession)?.id;
        if (record?.id !== id || target !== (isComment ? issueId : sessionId))
          return failure("outcome_unknown", "Linear lookup found a different effect target", false);
        return success(resultKey, id, text(record.url));
      }

      const result = await client.graphql(
        isComment ? createComment : createActivity,
        {
          input: isComment
            ? { id, issueId, body }
            : { id, agentSessionId: sessionId, content: { type, body } },
        },
        signal,
      );
      if (!result.ok) return writeFailed(result.error);
      const payload = object(result.value[isComment ? "commentCreate" : "agentActivityCreate"]);
      const record = object(payload?.[isComment ? "comment" : "agentActivity"]);
      if (payload?.success !== true || record?.id !== id)
        return failure("linear_bad_response", "Linear did not confirm the effect", true);
      return success(resultKey, id, text(record.url));
    },
  }));
}
