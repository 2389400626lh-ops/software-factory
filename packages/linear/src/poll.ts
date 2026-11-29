import type { IntakeObservation } from "@agentrail/intake";
import {
  badResponse,
  type LinearClient,
  type LinearResult,
  object,
  readPage,
  text,
  uuid,
} from "./client.ts";
import {
  type LinearInstallation,
  requester,
  sessionBody,
  sessionObservation,
  timestamp,
} from "./session.ts";

const sessionFields = `
  id url summary createdAt appUser { id }
  issue { id title description url team { id } }
  creator { id name app }
  sourceComment { body }
  comment { body }
`;

// Both queries expect Linear's connection order for `orderBy: createdAt`: newest first. Paging
// stops at the first node older than the window, so the poll refuses any page or page sequence
// that isn't newest first rather than stop early and miss newer sessions or prompts.
const sessionsQuery = `query PollSessions($after: String) {
  viewer { id app }
  organization { id }
  agentSessions(first: 50, after: $after, orderBy: createdAt) {
    nodes { ${sessionFields} }
    pageInfo { hasNextPage endCursor }
  }
}`;

const promptsQuery = `query PollPrompts($after: String, $since: DateTimeOrDuration!, $through: DateTimeOrDuration!) {
  viewer { id app }
  organization { id }
  agentActivities(first: 50, after: $after, orderBy: createdAt,
    filter: { type: { eq: "prompt" }, createdAt: { gte: $since, lt: $through } }) {
    nodes {
      id createdAt signal promptAuthor { id name app }
      content { __typename ... on AgentActivityPromptContent { body } }
      agentSession { ${sessionFields} }
    }
    pageInfo { hasNextPage endCursor }
  }
}`;

export type LinearPollWindow = LinearInstallation & {
  sourceId: string;
  /** Inclusive lower bound in epoch milliseconds. Rescan an overlap to catch delayed reads. */
  since: number;
  /** Exclusive upper bound. Persist a new bound only after all observations are admitted. */
  through: number;
};

export function matchesInstallation(
  data: Record<string, unknown>,
  installation: LinearInstallation,
) {
  const viewer = object(data.viewer);
  return (
    viewer?.id === installation.appUserId &&
    viewer.app === true &&
    object(data.organization)?.id === installation.organizationId
  );
}

/** Returns observations for the same logical source as the signed webhook. No cursor is advanced here. */
export async function pollLinearSessions(
  client: LinearClient,
  window: LinearPollWindow,
  signal: AbortSignal,
): Promise<LinearResult<IntakeObservation[]>> {
  if (
    !/^[a-z][a-z0-9_]{0,62}$/.test(window.sourceId) ||
    !uuid(window.organizationId) ||
    !uuid(window.appUserId) ||
    !Number.isSafeInteger(window.since) ||
    !Number.isSafeInteger(window.through) ||
    window.since < 0 ||
    window.through <= window.since ||
    window.through > 8.64e15
  )
    throw Error("Invalid Linear poll window or installation");

  const observations = new Map<string, IntakeObservation>();
  for (const kind of ["agentSessions", "agentActivities"] as const) {
    const scanningPrompts = kind === "agentActivities";
    const cursors = new Set<string>();
    let newest = Number.POSITIVE_INFINITY;
    let after: string | undefined;
    do {
      const result = await client.graphql(
        scanningPrompts ? promptsQuery : sessionsQuery,
        {
          after,
          ...(scanningPrompts
            ? {
                since: new Date(window.since).toISOString(),
                through: new Date(window.through).toISOString(),
              }
            : {}),
        },
        signal,
      );
      if (!result.ok) return result;
      if (!matchesInstallation(result.value, window))
        return {
          ok: false,
          error: {
            code: "linear_refused",
            message: "Linear token belongs to a different installation",
            retryable: false,
          },
        };
      const page = readPage(result.value[kind]);
      if (!page) return badResponse("Invalid Linear poll page");
      let reachedLowerBound = false;
      for (const node of page.nodes) {
        const item = object(node);
        const occurredAt = timestamp(item?.createdAt);
        if (!item || occurredAt === undefined) return badResponse("Invalid Linear poll timestamp");
        if (occurredAt > newest) return badResponse("Linear poll results are not newest first");
        newest = occurredAt;
        if (occurredAt < window.since) {
          reachedLowerBound = true;
          continue;
        }
        if (occurredAt >= window.through) continue;
        const session = scanningPrompts ? object(item.agentSession) : item;
        if (!session) return badResponse("Invalid Linear polled session");
        // The workspace holds other apps' sessions too, and sessions with no app user.
        if (uuid(object(session.appUser)?.id) !== window.appUserId) continue;
        if (scanningPrompts && item.signal === "stop") continue;
        const activityId = scanningPrompts ? uuid(item.id) : undefined;
        const content = object(item.content);
        const body = scanningPrompts ? text(content?.body) : sessionBody(session);
        if (
          scanningPrompts &&
          (content?.__typename !== "AgentActivityPromptContent" || !activityId || !body)
        )
          return badResponse("Invalid Linear polled prompt");
        const observation = sessionObservation({
          source: { id: window.sourceId, provider: "linear", auth: "poll" } as const,
          session,
          occurredAt,
          ...(activityId ? { activityId } : {}),
          actor: requester(object(scanningPrompts ? item.promptAuthor : session.creator), window),
          body,
        });
        if (!observation) return badResponse("Invalid Linear polled session ID");
        observations.set(observation.deliveryId, observation);
      }
      after = reachedLowerBound ? undefined : page.next;
      if (after) {
        if (cursors.has(after)) return badResponse("Linear poll cursor repeated");
        cursors.add(after);
      }
    } while (after);
  }
  return {
    ok: true,
    value: [...observations.values()].sort(
      (a, b) =>
        (a.occurredAt ?? "").localeCompare(b.occurredAt ?? "") ||
        a.deliveryId.localeCompare(b.deliveryId),
    ),
  };
}

/** Bound the clock allowance for bootstrapping a cursor and reading ahead of local time. */
export const LINEAR_POLL_CLOCK_ALLOWANCE_MS = 15 * 60_000;

export type LinearCursorPoll = LinearInstallation & {
  sourceId: string;
  now: number;
  /** Latest Linear event time committed by the caller. Undefined on the first poll. */
  serverCursor?: number;
  initialLookbackMs: number;
  overlapMs: number;
};

/** Persist the returned cursor only after all observations have been admitted. */
export async function pollLinearSinceCursor(
  client: LinearClient,
  poll: LinearCursorPoll,
  signal: AbortSignal,
): Promise<LinearResult<{ observations: IntakeObservation[]; serverCursor?: number }>> {
  const { now, serverCursor, initialLookbackMs, overlapMs } = poll;
  const allowance = LINEAR_POLL_CLOCK_ALLOWANCE_MS;
  if (
    ![now, initialLookbackMs, overlapMs].every(
      (value) => Number.isSafeInteger(value) && value >= 0,
    ) ||
    (serverCursor !== undefined && (!Number.isSafeInteger(serverCursor) || serverCursor < 0))
  )
    throw Error("Invalid Linear cursor poll");

  const since = Math.max(
    0,
    serverCursor === undefined ? now - initialLookbackMs - allowance : serverCursor - overlapMs,
  );
  const through = Math.max(now + allowance + 1, (serverCursor ?? 0) + 1);
  const result = await pollLinearSessions(client, { ...poll, since, through }, signal);
  if (!result.ok) return result;

  const latest = timestamp(result.value.at(-1)?.occurredAt);
  const next = latest === undefined ? serverCursor : Math.max(serverCursor ?? 0, latest);
  return {
    ok: true,
    value: {
      observations: result.value,
      ...(next === undefined ? {} : { serverCursor: next }),
    },
  };
}
