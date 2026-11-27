import type { EventId, InboxItem, Principal } from "@agentrail/contracts";
import {
  type DeliveryResult,
  type Notification,
  type NotificationChannel,
  type NotificationRoute,
  routeNotification,
  runWebhookDelivery,
  type WebhookAttemptResult,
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
type Pending = { job: Job; attempt: number; due: number; key?: string; firstAttemptAt?: number };
type Reserved = Pending & { key: string };
type DeadLetter = {
  destination: string;
  delivery: WebhookDelivery;
  attempts: number;
  firstAttemptAt: number;
  failedAt: number;
  error: { code: string; status?: number };
};
type State = {
  cursor?: EventId;
  active: Record<string, string[]>;
  pending: Pending[];
  deadLetters?: DeadLetter[];
};
type Outcome = { result: WebhookAttemptResult; startedAt: number; at: number };
const day = 24 * 60 * 60 * 1000;

function destination(job: Job) {
  return job.kind === "webhook"
    ? `webhook:${job.destination}`
    : `${job.channel}:${job.notification.userId}`;
}

export function peopleOutbox(options: {
  path: string;
  slackEnabled: boolean;
  source: Pick<ReadModelSource, "events" | "head">;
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
  async function collect(state: State, through: EventId) {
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
      if (state.cursor === through) break;
    }
    state.active = Object.fromEntries(active);
    return state.cursor !== through && page.events.length === 128;
  }

  const busy = new Set<string>();
  const workers = new Set<Promise<void>>();
  const completed = new Map<string, Outcome>();
  let stopping = false;

  async function attempt({ job, attempt }: Reserved): Promise<WebhookAttemptResult> {
    if (job.kind === "inbox") return options.notify(job);
    const sender = options.webhooks.get(job.destination);
    if (!sender) return { ok: false, error: { code: "destination_removed" }, retryable: false };
    return sender.attempt(job.delivery, attempt);
  }

  // One in-flight request per destination. Network waits never hold the checkpoint writer.
  async function send(batch: Reserved[]) {
    for (const row of batch) {
      if (stopping) break;
      const startedAt = options.now();
      let result: WebhookAttemptResult;
      try {
        result = await attempt(row);
      } catch {
        result = { ok: false, error: { code: "notification_transport" }, retryable: true };
      }
      completed.set(row.key, { startedAt, at: options.now(), result });
    }
  }

  function keep(
    state: State,
    row: Pending,
    { startedAt, at, result }: Outcome,
    warnings: string[],
  ) {
    if (result.ok) return false;
    const { job } = row;
    // A row can wait behind other requests after its batch is reserved. Its retry
    // window starts when the first send actually begins.
    row.firstAttemptAt ??= startedAt;
    // Even a receiver's configuration error can be repaired within the retry window.
    const retry =
      result.retryable || (job.kind === "webhook" && result.error.code === "webhook_http");
    if (retry && (job.kind === "inbox" || at - row.firstAttemptAt < day)) {
      row.due =
        at + Math.min(60_000, result.retryAfterMs ?? 1000 * 2 ** Math.min(row.attempt - 1, 6));
      return true;
    }
    if (job.kind === "webhook") {
      state.deadLetters ??= [];
      state.deadLetters.push({
        destination: job.destination,
        delivery: job.delivery,
        attempts: row.attempt,
        firstAttemptAt: row.firstAttemptAt,
        failedAt: at,
        error: result.error,
      });
      warnings.push(
        `Webhook ${job.delivery.id} for ${job.destination} dead-lettered (${result.error.code}); see deadLetters in ${options.path}`,
      );
    } else {
      warnings.push(`Notification delivery ended: ${result.error.code}`);
    }
    return false;
  }

  // Each pass checkpoints completed outcomes, the event cut and all new reservations
  // together. A crash before the next checkpoint replays the same delivery id and bytes.
  async function pass() {
    const state = file.read();
    const cursor = state.cursor;
    const head = stopping ? undefined : await options.source.head();
    if (head && head !== cursor) {
      while (await collect(state, head)) {
        // Collect up to this pass's cut even if more events keep arriving.
      }
    }
    const warnings: string[] = [];
    state.pending = state.pending.filter((row) => {
      const outcome = row.key && completed.get(row.key);
      return !outcome || keep(state, row, outcome, warnings);
    });
    const groups = new Map<string, Reserved[]>();
    const now = options.now();
    if (!stopping) {
      for (const row of state.pending) {
        const lane = destination(row.job);
        if (row.due > now || busy.has(lane)) continue;
        const batch = groups.get(lane) ?? [];
        row.key ??= crypto.randomUUID();
        row.attempt++;
        batch.push({ ...row, key: row.key });
        groups.set(lane, batch);
      }
    }
    if (state.cursor !== cursor || groups.size || completed.size) file.write(state);
    completed.clear();
    for (const warning of warnings) options.warn(warning);
    // Start Inbox lanes first, even if the log queued a large webhook backlog first.
    for (const [lane, batch] of [...groups].sort(
      ([a], [b]) => Number(a.startsWith("webhook:")) - Number(b.startsWith("webhook:")),
    )) {
      busy.add(lane);
      const worker = send(batch)
        .finally(() => busy.delete(lane))
        .then(schedule);
      workers.add(worker);
      const finished = () => workers.delete(worker);
      void worker.then(finished, () => {
        finished();
        options.warn("Could not checkpoint notification deliveries");
      });
    }
  }

  // Only collection and checkpointing serialize. A wake during a pass requests the
  // next pass, and simultaneous wakes share it. Each finished lane flushes its own
  // results even while a different destination is still awaiting a response.
  let writer = Promise.resolve();
  let queued: Promise<void> | undefined;
  function schedule(): Promise<void> {
    if (queued) return queued;
    queued = writer.then(() => {
      queued = undefined;
      return pass();
    });
    writer = queued.catch(() => {
      projection = makeProjection();
      projectionCursor = undefined;
    });
    return queued;
  }

  async function idle() {
    while (workers.size) await Promise.all([...workers]);
  }
  return {
    wake: schedule,
    async poll() {
      await schedule();
      await idle();
    },
    async stop() {
      stopping = true;
      await writer;
      await idle();
      // A previous checkpoint may have failed. Retry any outstanding outcomes.
      if (completed.size) await schedule();
    },
  };
}
