import type { EventId, InboxItem, Principal } from "@agentrail/contracts";
import {
  type DeliveryResult,
  type Notification,
  type NotificationChannel,
  type NotificationRoute,
  routeNotification,
  runWebhookDelivery,
  type WebhookDelivery,
  type WebhookSender,
} from "@agentrail/notify";
import {
  createProjection,
  type PolicyBook,
  type ReadModelSource,
  runIdOf,
} from "@agentrail/server";
import type { DirectoryView } from "@agentrail/workflow";
import { privateState } from "./up-people-state.ts";

type Job =
  | { kind: "webhook"; destination: string; delivery: WebhookDelivery }
  | { kind: "inbox"; channel: NotificationChannel; notification: Notification; item: InboxItem };
type Pending = { job: Job; attempt: number; due: number };
type State = { cursor?: EventId; active: Record<string, string[]>; pending: Pending[] };

export function peopleOutbox(options: {
  path: string;
  slackEnabled: boolean;
  source: Pick<ReadModelSource, "events">;
  owner: Principal;
  policies?: PolicyBook;
  directory: () => DirectoryView | Promise<DirectoryView>;
  routes: readonly NotificationRoute[];
  webhooks: Map<string, WebhookSender>;
  notify: (job: Extract<Job, { kind: "inbox" }>) => Promise<DeliveryResult>;
  now: () => number;
  warn: (message: string) => void;
}) {
  const file = privateState<State>(options.path, () => ({ active: {}, pending: [] }));
  const makeProjection = () =>
    createProjection({
      owner: options.owner,
      slackEnabled: options.slackEnabled,
      ...(options.policies && { policies: options.policies }),
    });
  let projection = makeProjection();
  let projectionCursor: EventId | undefined;
  // Restore the read model to the exact event cut at which its deliveries were queued.
  // After a crash the log can be ahead of the outbox, never the other way round.
  async function collect(state: State) {
    const needsInbox = options.routes.length > 0;
    while (needsInbox && projectionCursor !== state.cursor) {
      const page = await options.source.events({
        ...(projectionCursor && { after: projectionCursor }),
        limit: 256,
      });
      if (!page.ok || !page.events.length)
        throw Error("Notification cursor is missing from the event log");
      for (const e of page.events) {
        projection.apply(e);
        projectionCursor = e.id as EventId;
        if (projectionCursor === state.cursor) break;
      }
    }
    const page = await options.source.events({
      ...(state.cursor && { after: state.cursor }),
      limit: 128,
    });
    if (!page.ok) throw Error("Notification cursor is missing from the event log");
    if (!page.events.length) return false;
    const directory = needsInbox ? await options.directory() : undefined;
    const active = new Map(Object.entries(state.active));
    for (const event of page.events) {
      for (const destination of options.webhooks.keys()) {
        const delivery = runWebhookDelivery(destination, event);
        if (delivery)
          state.pending.push({
            job: { kind: "webhook", destination, delivery },
            attempt: 0,
            due: 0,
          });
      }
      if (directory) {
        projection.apply(event);
        projectionCursor = event.id as EventId;
        const runId = runIdOf(event);
        if (runId) {
          const digest = projection.approvalConfigDigest(runId);
          if (digest) await options.policies?.prime?.(digest);
          const previous = new Set(active.get(runId));
          const current: string[] = [];
          for (const item of projection.inbox().filter((i) => i.run.id === runId)) {
            for (const route of routeNotification(item, directory, options.routes)) {
              const key = JSON.stringify([
                item.id,
                item.kind,
                item.since,
                route.channel,
                route.notification.userId,
              ]);
              current.push(key);
              if (!previous.has(key))
                state.pending.push({ job: { kind: "inbox", item, ...route }, attempt: 0, due: 0 });
            }
          }
          if (current.length) active.set(runId, current);
          else active.delete(runId);
        }
      }
      state.cursor = event.id as EventId;
    }
    state.active = Object.fromEntries(active);
    file.write(state);
    return page.events.length === 128;
  }

  async function dispatch(state: State) {
    for (const row of [...state.pending]) {
      if (row.due > options.now()) continue;
      const { job } = row;
      // Count a call before issuing it. Recovery spends the next attempt on the
      // same id and exact bytes even if the previous response never reached disk.
      const attempt = ++row.attempt;
      file.write(state);
      const result =
        job.kind === "webhook"
          ? await options.webhooks.get(job.destination)?.attempt(job.delivery, attempt)
          : await options.notify(job);
      if (result && !result.ok && result.retryable) {
        row.due =
          options.now() +
          ("retryAfterMs" in result && typeof result.retryAfterMs === "number"
            ? result.retryAfterMs
            : Math.min(60_000, 1000 * 2 ** Math.min(attempt - 1, 6)));
      } else {
        if (!result?.ok)
          options.warn(
            `Notification delivery ended: ${result?.error.code ?? "destination_removed"}`,
          );
        state.pending.splice(state.pending.indexOf(row), 1);
      }
      file.write(state);
    }
  }
  let running: Promise<void> | undefined;
  async function poll() {
    const state = file.read();
    try {
      let more: boolean;
      do {
        more = await collect(state);
        await dispatch(state);
      } while (more);
    } catch (error) {
      projection = makeProjection();
      projectionCursor = undefined;
      throw error;
    }
  }
  return {
    poll: () =>
      (running ??= poll().finally(() => {
        running = undefined;
      })),
    idle: () => running,
  };
}
