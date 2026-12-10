import { createHmac } from "node:crypto";
import type { EventId, InboxItem, Principal } from "@agentrail/contracts";
import {
  type Notification,
  type NotificationChannel,
  type NotificationRoute,
  routeNotification,
  runWebhookDelivery,
  type WebhookDelivery,
} from "@agentrail/notify";
import {
  createProjection,
  type PolicyBook,
  type ReadModelSource,
  runIdOf,
} from "@agentrail/server";
import type { DirectoryView } from "@agentrail/workflow";

export type Job =
  | { kind: "webhook"; destination: string; delivery: WebhookDelivery }
  | { kind: "inbox"; channel: NotificationChannel; notification: Notification; item: InboxItem };

type Cursor = EventId | null;
type Destination = { cursor: Cursor; active?: Record<string, string[]> };
export type Destinations = Record<string, Destination>;
export type OpaqueRefRecord = { runId: string; itemId: string; kind: InboxItem["kind"] };

type Options = {
  source: Pick<ReadModelSource, "events" | "head"> & { sync?: () => Promise<number> };
  slackEnabled: boolean;
  owner: Principal;
  policies?: PolicyBook;
  directory: () => DirectoryView | Promise<DirectoryView>;
  routes: readonly NotificationRoute[];
  webhooks: ReadonlyMap<string, unknown>;
  backfill?: boolean;
  /** Keyed HMAC secret for opaque restricted notification references (H3). */
  opaqueKey: Uint8Array | string;
  /** Persist opaque reference -> run/item mapping for role-checked lookup (H3). */
  recordRef?: (ref: string, target: OpaqueRefRecord) => void;
  now?: () => number;
};

function groupBy<T, K>(rows: T[], keyOf: (row: T) => K) {
  const groups = new Map<K, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return groups;
}

export function notificationCollection(options: Options) {
  const makeProjection = () =>
    createProjection({
      owner: options.owner,
      slackEnabled: options.slackEnabled,
      ...(options.policies && { policies: options.policies }),
      ...(options.now && { now: options.now }),
    });
  let projection = makeProjection();
  const channels = new Set(options.routes.flatMap((route) => route.channels));
  const ids = [...channels, ...Array.from(options.webhooks.keys(), (id) => `webhook:${id}`)];
  async function* events(after: Cursor, through: Cursor) {
    while (after !== through) {
      const page = await options.source.events({ ...(after && { after }), limit: 256 });
      if (!page.ok || !page.events.length)
        throw Error("Notification cursor is missing from the event log");
      for (const event of page.events) {
        yield event;
        after = event.id as EventId;
        if (after === through) break;
      }
    }
  }

  async function restore(cursor: Cursor) {
    if ((projection.head() ?? null) === cursor) return;
    projection = makeProjection();
    for await (const event of events(null, cursor)) projection.apply(event);
  }

  function opaqueRefFor(item: InboxItem): string {
    const payload = JSON.stringify(["opaque-inbox.v1", item.run.id, item.id, item.kind]);
    return `sha256:${createHmac("sha256", options.opaqueKey).update(payload).digest("hex")}`;
  }

  function recordItems(
    items: InboxItem[],
    directory: DirectoryView,
    channel: NotificationChannel,
    enqueue?: (job: Job) => void,
    previous: string[] = [],
  ) {
    const keys: string[] = [];
    for (const item of items) {
      const restricted =
        projection.restrictedRun(item.run.id) ||
        item.workflow.name.startsWith("sre.") ||
        (item.kind === "approval" &&
          item.approval.approving.some((a) => a.type.startsWith("sre/")));
      const requestRef = restricted ? opaqueRefFor(item) : undefined;
      if (requestRef) {
        options.recordRef?.(requestRef, { runId: item.run.id, itemId: item.id, kind: item.kind });
      }
      const privacy = requestRef ? { restricted: true, requestRef } : undefined;
      for (const route of routeNotification(item, directory, options.routes, privacy)) {
        if (route.channel !== channel) continue;
        const key = JSON.stringify([
          item.id,
          item.kind,
          item.since,
          channel,
          route.notification.userId,
        ]);
        keys.push(key);
        if (!previous.includes(key)) enqueue?.({ kind: "inbox", item, ...route });
      }
    }
    return keys;
  }

  async function register(destinations: Destinations) {
    let changed = false;
    for (const id of Object.keys(destinations)) {
      if (!ids.includes(id)) {
        delete destinations[id];
        changed = true;
      }
    }
    const fresh = ids.filter((id) => !Object.hasOwn(destinations, id));
    if (!fresh.length) return changed;
    if (!options.backfill) await options.source.sync?.();
    const cursor = options.backfill ? null : ((await options.source.head()) ?? null);
    for (const id of fresh) destinations[id] = { cursor };
    // Record already-visible Inbox items so an unrelated update to their run
    // doesn't announce them again. Fold exactly to the registration cut.
    const newChannels = [...channels].filter((c) => fresh.includes(c));
    if (cursor && newChannels.length) {
      await restore(cursor);
      for (const digest of projection.inboxConfigDigests()) await options.policies?.prime?.(digest);
      const directory = await options.directory();
      const byRun = groupBy(projection.inbox(), (item) => item.run.id);
      for (const channel of newChannels) {
        const active: Record<string, string[]> = {};
        for (const [id, items] of byRun) {
          const keys = recordItems(items, directory, channel);
          if (keys.length) active[id] = keys;
        }
        destinations[channel] = { cursor, active };
      }
    }
    return true;
  }

  async function collect(destinations: Destinations, head: EventId, enqueue: (job: Job) => void) {
    const behind = Object.entries(destinations).filter(([, dest]) => dest.cursor !== head);
    // Most destinations share a checkpoint, so page the log just once.
    for (const [cursor, group] of groupBy(behind, ([, dest]) => dest.cursor)) {
      const names = new Set(group.map(([name]) => name));
      const inbox = [...channels].filter((c) => names.has(c));
      const hooks = [...options.webhooks.keys()].filter((id) => names.has(`webhook:${id}`));
      const directory = inbox.length ? await options.directory() : undefined;
      if (directory) await restore(cursor);
      for await (const event of events(cursor, head)) {
        for (const destination of hooks) {
          const delivery = runWebhookDelivery(destination, event);
          if (delivery) enqueue({ kind: "webhook", destination, delivery });
        }
        if (!directory) continue;
        projection.apply(event);
        const run = runIdOf(event);
        if (!run) continue;
        const digest = projection.approvalConfigDigest(run);
        if (digest) await options.policies?.prime?.(digest);
        const items = projection.inbox().filter((item) => item.run.id === run);
        for (const channel of inbox) {
          const dest = destinations[channel];
          if (!dest) throw Error("Missing Inbox destination");
          dest.active ??= {};
          const active = dest.active;
          const keys = recordItems(items, directory, channel, enqueue, active[run]);
          if (keys.length) active[run] = keys;
          else delete active[run];
        }
      }
      for (const [, dest] of group) dest.cursor = head;
    }
    return behind.length > 0;
  }
  return { register, collect };
}
