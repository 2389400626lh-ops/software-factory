// Synthetic fixtures following https://linear.app/developers/agent-interaction, https://linear.app/developers/webhooks, https://linear.app/developers/rate-limiting and the Linear GraphQL SDL linked from the interaction guide.
export const organizationId = "10000000-0000-4000-8000-000000000001";
export const appUserId = "20000000-0000-4000-8000-000000000001";
export const sourceId = "linear_app";
export const person = {
  id: "30000000-0000-4000-8000-000000000001",
  name: "Avery",
  email: "avery@example.invalid",
  url: "https://linear.app/example/profiles/avery",
};
export const prompter = { ...person, id: "30000000-0000-4000-8000-000000000002" };
export const createdAt = "2026-11-26T18:00:00.000Z";
export const promptedAt = "2026-11-26T18:00:08.000Z";
const issue = {
  id: "40000000-0000-4000-8000-000000000001",
  identifier: "EX-1",
  title: "Fix the keyboard shortcut",
  description: "The shortcut does not work on macOS.",
  url: "https://linear.app/example/issue/EX-1",
  team: { id: "40000000-0000-4000-8000-000000000002" },
  teamId: "40000000-0000-4000-8000-000000000002",
};
const session = {
  id: "50000000-0000-4000-8000-000000000001",
  type: "issue",
  status: "pending",
  url: "https://linear.app/example/issue/EX-1",
  createdAt,
  updatedAt: createdAt,
  creator: person,
  creatorId: person.id,
  appUserId,
  issue,
  issueId: issue.id,
  organizationId,
};
export const created = {
  type: "AgentSessionEvent",
  action: "created",
  createdAt,
  organizationId,
  oauthClientId: "60000000-0000-4000-8000-000000000001",
  webhookId: "60000000-0000-4000-8000-000000000002",
  webhookTimestamp: Date.parse(createdAt),
  appUserId,
  agentSession: session,
  promptContext: "<issue>Fix the keyboard shortcut</issue>",
};
export const activity = {
  id: "70000000-0000-4000-8000-000000000001",
  agentSessionId: session.id,
  createdAt: promptedAt,
  updatedAt: promptedAt,
  userId: prompter.id,
  user: prompter,
  content: { type: "prompt", body: "Please add a regression test." },
};
export const prompted = {
  ...created,
  action: "prompted",
  createdAt: promptedAt,
  webhookTimestamp: Date.parse(promptedAt),
  promptContext: null,
  agentActivity: activity,
};
export const graphqlSession = {
  id: session.id,
  url: session.url,
  createdAt,
  creator: { id: person.id, name: person.name, app: false },
  appUser: { id: appUserId },
  issue: { ...issue, labels: { nodes: [] } },
  sourceComment: null,
  comment: null,
};
export const graphqlPrompt = {
  id: activity.id,
  createdAt: promptedAt,
  promptAuthor: { id: prompter.id, name: prompter.name, app: false },
  agentSession: graphqlSession,
  content: { __typename: "AgentActivityPromptContent", body: activity.content.body },
  signal: null,
};
export function page(nodes: unknown[], endCursor: string | null = null) {
  return { nodes, pageInfo: { hasNextPage: endCursor !== null, endCursor } };
}
export const rateError = { errors: [{ extensions: { code: "RATELIMITED" } }] };
