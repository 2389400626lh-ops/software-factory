import type { EventEnvelope, InboxItem, RunStatus, RunSummary } from "@agentrail/contracts";
import { type FactoryClient, streamEventsWithReconnect } from "@agentrail/sdk";

const finalStatuses = new Set<RunStatus>([
  "succeeded",
  "no_op",
  "rejected",
  "failed",
  "expired",
  "canceled",
  "rolled_back",
]);

export function groupInbox(inbox: readonly InboxItem[], runs: readonly RunSummary[]) {
  const needsReview: InboxItem[] = [];
  const waitingOnOthers: InboxItem[] = [];
  const blocked: InboxItem[] = [];
  const attentionRunIds = new Set<string>();
  for (const item of inbox) {
    attentionRunIds.add(item.run.id);
    if (item.kind === "blocked" || item.kind === "returned") blocked.push(item);
    else if ("mine" in item && item.mine === false) waitingOnOthers.push(item);
    else needsReview.push(item);
  }
  const running = runs.filter(
    ({ id, status }) => !attentionRunIds.has(id) && !finalStatuses.has(status),
  );
  return { needsReview, waitingOnOthers, blocked, running };
}

type InboxClient = Pick<FactoryClient, "listInbox" | "listRuns" | "streamEvents">;
type Connection = "paused" | "connecting" | "live" | "reconnecting" | "unavailable" | "stopped";
type InboxState = ReturnType<typeof groupInbox> & {
  workspaceId: string | null;
  connection: Connection;
  lastEventId: string | undefined;
  refreshing: boolean;
  error: string | undefined;
};

function emptyState(workspaceId: string | null): InboxState {
  return {
    ...groupInbox([], []),
    workspaceId,
    connection: "paused",
    lastEventId: undefined,
    refreshing: false,
    error: undefined,
  };
}

function affectsInbox(event: EventEnvelope) {
  return event.stream.startsWith("run:") || /^(run|approval|gate|work_item)\./.test(event.type);
}

export function createMobileInboxController({ debounceMs = 250 } = {}) {
  let state = emptyState(null);
  let client: InboxClient | null = null;
  let foreground = false;
  let stream: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let latestRequest = 0;
  const listeners = new Set<() => void>();

  function publish(next: InboxState) {
    state = next;
    for (const listener of listeners) listener();
  }

  async function refresh() {
    if (!client) return;
    const request = ++latestRequest;
    publish({ ...state, refreshing: true, error: undefined });
    try {
      const [inbox, runs] = await Promise.all([client.listInbox(), client.listRuns()]);
      if (request !== latestRequest) return;
      if (inbox.ok && runs.ok) {
        publish({ ...state, ...groupInbox(inbox.value, runs.value), refreshing: false });
      } else {
        throw new Error("Inbox request failed");
      }
    } catch {
      if (request === latestRequest) {
        publish({
          ...state,
          refreshing: false,
          error: "Couldn’t refresh the inbox. Pull down to try again.",
        });
      }
    }
  }

  function scheduleRefresh() {
    // Coalesce a burst while still refreshing periodically during sustained activity.
    timer ??= setTimeout(() => {
      timer = undefined;
      void refresh();
    }, debounceMs);
  }

  function stopStream() {
    const previous = stream;
    stream = undefined;
    previous?.abort();
    clearTimeout(timer);
    timer = undefined;
  }

  function openStream() {
    if (!client || stream || !foreground) return;
    const active = new AbortController();
    stream = active;
    const lastEventId = state.lastEventId;
    void streamEventsWithReconnect(client, {
      signal: active.signal,
      ...(lastEventId === undefined ? {} : { lastEventId }),
      onEvent(event) {
        if (stream !== active) return;
        const wasLive = state.connection === "live";
        state = { ...state, connection: "live", lastEventId: event.id };
        if (!wasLive) publish(state);
        if (affectsInbox(event)) scheduleRefresh();
      },
      onStatus(status) {
        if (stream !== active) return;
        if (status === "unauthorized") publish({ ...state, connection: "unavailable" });
        else if (status !== "stopped") publish({ ...state, connection: status });
      },
    })
      .catch((error: unknown) => {
        if (stream !== active) return;
        if (
          state.lastEventId !== undefined &&
          typeof error === "object" &&
          error !== null &&
          "status" in error &&
          error.status === 410
        ) {
          stream = undefined;
          publish({ ...state, lastEventId: undefined });
          openStream();
          void refresh();
          return;
        }
        publish({ ...state, connection: "unavailable" });
      })
      .finally(() => {
        if (stream !== active) return;
        stream = undefined;
        if (state.connection !== "unavailable") publish({ ...state, connection: "stopped" });
      });
  }

  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async setWorkspace(workspaceId: string | null, nextClient: InboxClient | null) {
      if (workspaceId === state.workspaceId && nextClient === client) return;
      stopStream();
      latestRequest++;
      client = nextClient;
      publish(emptyState(workspaceId));
      openStream();
      await refresh();
    },
    refresh,
    startStream() {
      foreground = true;
      openStream();
    },
    pauseStream() {
      foreground = false;
      stopStream();
      if (state.connection !== "paused") publish({ ...state, connection: "paused" });
    },
    async resumeStream() {
      foreground = true;
      openStream();
      await refresh();
    },
  };
}
