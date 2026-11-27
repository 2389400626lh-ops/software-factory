import type { EventId, Principal } from "@agentrail/contracts";
import type {
  DeliveryResult,
  NotificationRoute,
  WebhookAttemptResult,
  WebhookDelivery,
  WebhookSender,
} from "@agentrail/notify";
import type { PolicyBook, ReadModelSource } from "@agentrail/server";
import type { DirectoryView } from "@agentrail/workflow";
import { type Destinations, type Job, notificationCollection } from "./up-people-collection.ts";
import { privateState } from "./up-people-state.ts";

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
  destinations?: Destinations;
  discardedDeadLetters?: number;
  active?: Record<string, string[]>;
  pending: Pending[];
  deadLetters?: DeadLetter[];
};
type Outcome = { result: WebhookAttemptResult; startedAt: number; at: number };
const deadLetterLimit = 256;
const day = 24 * 60 * 60 * 1000;

function destination(job: Job) {
  return job.kind === "webhook"
    ? `webhook:${job.destination}`
    : `${job.channel}:${job.notification.userId}`;
}

export async function peopleOutbox(options: {
  path: string;
  slackEnabled: boolean;
  backfill?: boolean;
  source: Pick<ReadModelSource, "events" | "head"> & { sync?: () => Promise<number> };
  owner: Principal;
  policies?: PolicyBook;
  directory: () => DirectoryView | Promise<DirectoryView>;
  routes: readonly NotificationRoute[];
  webhooks: Map<string, WebhookSender>;
  notify: (job: Extract<Job, { kind: "inbox" }>) => Promise<DeliveryResult>;
  now: () => number;
  warn: (message: string) => void;
}) {
  const file = privateState<State>(options.path, () => ({ destinations: {}, pending: [] }));
  const collection = notificationCollection(options);
  let cached: State | undefined;
  function read() {
    cached ??= file.read();
    return cached;
  }

  // Older checkpoints identify destinations only in their pending, failed and
  // active rows. Preserve their progress wherever the old file supplies evidence.
  function migrate(state: State) {
    const destinations: Destinations = {};
    const cursor = state.cursor ?? null;
    for (const row of state.pending) {
      const job = row.job;
      destinations[job.kind === "webhook" ? `webhook:${job.destination}` : job.channel] = {
        cursor,
      };
    }
    for (const row of state.deadLetters ?? [])
      destinations[`webhook:${row.destination}`] = { cursor };
    for (const [run, keys] of Object.entries(state.active ?? {})) {
      for (const key of keys) {
        const channel = JSON.parse(key)[3];
        if (channel !== "slack" && channel !== "web_push") continue;
        destinations[channel] ??= { cursor };
        const dest = destinations[channel];
        dest.active ??= {};
        dest.active[run] ??= [];
        dest.active[run].push(key);
      }
    }
    delete state.active;
    delete state.cursor;
    state.destinations = destinations;
    return destinations;
  }
  function prune(state: State) {
    const excess = (state.deadLetters?.length ?? 0) - deadLetterLimit;
    if (excess <= 0) return false;
    state.deadLetters?.sort((a, b) => a.failedAt - b.failedAt).splice(0, excess);
    state.discardedDeadLetters = (state.discardedDeadLetters ?? 0) + excess;
    return true;
  }
  const initial = read();
  const legacy = !initial.destinations;
  const registered = await collection.register(initial.destinations ?? migrate(initial));
  if (prune(initial) || registered || legacy) file.write(initial);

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
    const state = read();
    const head = stopping ? undefined : await options.source.head();
    const collected =
      head &&
      (await collection.collect(state.destinations ?? {}, head, (job) => {
        state.pending.push({ job, attempt: 0, due: 0 });
      }));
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
    if (collected || groups.size || completed.size) {
      prune(state);
      file.write(state);
    }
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
      // Recover from partial collection or a failed checkpoint at the durable cut.
      cached = undefined;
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
