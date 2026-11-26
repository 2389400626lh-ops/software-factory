// Synthetic. Read 2026-11-25: https://linear.app/developers/webhooks
// https://linear.app/developers/agent-interaction
export const organizationId = "11111111-1111-4111-8111-111111111111";
export const actor = { type: "user", id: "22222222-2222-4222-8222-222222222222", name: "Alex" };
const issue = {
  id: "33333333-3333-4333-8333-333333333333",
  identifier: "ENG-1",
  title: "Fix checkout",
  description: "Handle a payment timeout",
  url: "https://linear.app/example/issue/ENG-1",
  updatedAt: "2026-11-25T08:59:30Z",
  teamId: "44444444-4444-4444-8444-444444444444",
  assigneeId: "55555555-5555-4555-8555-555555555555",
  labelIds: ["66666666-6666-4666-8666-666666666666"],
};
export const linear = {
  type: "Issue",
  action: "update",
  actor,
  organizationId,
  webhookTimestamp: Date.parse("2026-11-25T08:59:30Z"),
  webhookId: "77777777-7777-4777-8777-777777777777",
  createdAt: issue.updatedAt,
  data: issue,
  updatedFrom: { assigneeId: null },
};
export const linearSession = {
  type: "AgentSessionEvent",
  action: "created",
  organizationId,
  webhookTimestamp: linear.webhookTimestamp,
  webhookId: linear.webhookId,
  createdAt: issue.updatedAt,
  agentSession: {
    id: "88888888-8888-4888-8888-888888888888",
    appUserId: issue.assigneeId,
    creator: { id: actor.id, name: actor.name },
    issue,
  },
};
