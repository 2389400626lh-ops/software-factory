import { guidPattern } from "./bot-framework.ts";

export const noncePattern = /^[A-Za-z0-9_-]{43}$/;

export interface TeamsSubject {
  tenantId: string;
  aadObjectId: string;
}

export interface TeamsConversation {
  tenantId: string;
  conversationId: string;
}

type ApprovalInvoke = TeamsConversation & TeamsSubject & { serviceUrl: string; nonce: string };

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function parseApprovalInvoke(body: unknown): ApprovalInvoke | undefined {
  const activity = object(body);
  if (
    activity.type !== "invoke" ||
    activity.name !== "adaptiveCard/action" ||
    activity.channelId !== "msteams" ||
    typeof activity.serviceUrl !== "string"
  )
    return undefined;

  const conversation = object(activity.conversation);
  const { id: tenantId } = object(object(activity.channelData).tenant);
  const { aadObjectId } = object(activity.from);
  const { id: conversationId } = conversation;
  if (
    typeof tenantId !== "string" ||
    !guidPattern.test(tenantId) ||
    (conversation.tenantId !== undefined &&
      (typeof conversation.tenantId !== "string" ||
        conversation.tenantId.toLowerCase() !== tenantId.toLowerCase())) ||
    typeof aadObjectId !== "string" ||
    !guidPattern.test(aadObjectId) ||
    typeof conversationId !== "string" ||
    !conversationId.trim() ||
    conversationId.length > 1024
  )
    return undefined;

  const action = object(object(activity.value).action);
  const { nonce } = object(action.data);
  if (
    action.type !== "Action.Execute" ||
    action.verb !== "approve" ||
    typeof nonce !== "string" ||
    !noncePattern.test(nonce)
  )
    return undefined;

  return {
    tenantId: tenantId.toLowerCase(),
    aadObjectId: aadObjectId.toLowerCase(),
    conversationId,
    serviceUrl: activity.serviceUrl,
    nonce,
  };
}
