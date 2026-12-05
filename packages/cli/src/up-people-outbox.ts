import { randomBytes } from "node:crypto";
import type { EventId, Principal } from "@agentrail/contracts";
import type {
  DeliveryResult,
  NotificationRoute,
  WebhookAttemptResult,
  WebhookDelivery,
  WebhookSender,
} from "@agentrail/notify";
import { type PolicyBook, type ReadModelSource, resolveEscalationRef } from "@agentrail/server";
import {
  type MessageRef,
  PERMANENT_AUTH_ERRORS,
  type SlackApiResult,
  type SlackApprovalVote,
} from "@agentrail/slack";
import type { DirectoryView, EffectAmbiguityMs, Result } from "@agentrail/workflow";
import {
  type Destinations,
  type Job,
  notificationCollection,
  type OpaqueRefRecord,
} from "./up-people-collection.ts";
import { privateState } from "./up-people-state.ts";

type InboxJob = Extract<Job, { kind: "inbox" }>;
type OutboxJob = Job | { kind: "slack_vote"; vote: SlackApprovalVote };
type SlackPost = { channel: string; oldest: number };
type Pending = {
  job: OutboxJob;
  attempt: number;
  due: number;
  key?: string;
  firstAttemptAt?: number;
  slackPost?: "unsent" | SlackPost;
  lookupFailures?: number;
  voteRecorded?: true;
  unsettled?: { code: "outcome_unknown"; error: string; at: number };
};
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
  opaqueKey?: string;
  opaqueRefs?: Record<string, OpaqueRefRecord>;
  pending: Pending[];
  deadLetters?: DeadLetter[];
};
type Attempt = { result: WebhookAttemptResult; lookupFailed?: true };
type Outcome = Attempt & { startedAt: number; at: number };
const deadLetterLimit = 256;
const day = 24 * 60 * 60 * 1000;
const ambiguityMs: EffectAmbiguityMs = 120_000;
// History timestamps come from Slack. Allow for the clock skew ADR-0018 permits.
const historySkewMs = 5 * 60_000;

function destination(job: OutboxJob) {
  if (job.kind === "webhook") return `webhook:${job.destination}`;
  if (job.kind === "slack_vote") return `slack_vote:${job.vote.card.channel}:${job.vote.card.ts}`;
  return `${job.channel}:${job.notification.userId}`;
}

function slackDelivery(result: SlackApiResult<unknown>): WebhookAttemptResult {
  if (result.ok) return { ok: true };
  return {
    ok: false,
    error: { code: result.error },
    retryable:
      [
        "network",
        "ratelimited",
        "internal_error",
        "fatal_error",
        "service_unavailable",
        "request_timeout",
        "http_408",
        "invalid_response",
        "unknown",
        "no_ts",
      ].includes(result.error) || /^http_5/.test(result.error),
    ...(result.retryAfterMs === undefined ? {} : { retryAfterMs: result.retryAfterMs }),
  };
}

function refusedLookup(error: string) {
  return (
    PERMANENT_AUTH_ERRORS.has(error) ||
    [
      "missing_scope",
      "channel_not_found",
      "not_in_channel",
      "access_denied",
      "http_401",
      "http_403",
    ].includes(error)
  );
}

function retryVote(code: string) {
  return code === "unavailable" || code === "act_failed";
}

export async function peopleOutbox(options: {
  path: string;
  backfill?: boolean;
  source: Pick<ReadModelSource, "events" | "head"> & { sync?: () => Promise<number> };
  owner: Principal;
  policies?: PolicyBook;
  directory: () => DirectoryView | Promise<DirectoryView>;
  routes: readonly NotificationRoute[];
  webhooks: Map<string, WebhookSender>;
  notify: (job: InboxJob) => Promise<DeliveryResult>;
  slack?: {
    resolve(job: InboxJob): Promise<SlackApiResult<string | undefined>>;
    lookup(
      channel: string,
      key: string,
      oldest: number,
    ): Promise<SlackApiResult<MessageRef | undefined>>;
    post(job: InboxJob, channel: string, key: string): Promise<SlackApiResult<MessageRef>>;
    recordVote(vote: SlackApprovalVote): Promise<Result<void>>;
    updateVote(vote: SlackApprovalVote): Promise<SlackApiResult<void>>;
  };
  now: () => number;
  monotonic?: () => number;
  warn: (message: string) => void;
}) {
  const monotonic = options.monotonic ?? (() => performance.now());
  const started = monotonic();
  const file = privateState<State>(options.path, () => ({
    destinations: {},
    opaqueKey: randomBytes(32).toString("hex"),
    opaqueRefs: {},
    pending: [],
  }));
  let cached: State | undefined;
  function read() {
    cached ??= file.read();
    return cached;
  }
  const initial = read();
  let keyAdded = false;
  if (!initial.opaqueKey) {
    initial.opaqueKey = randomBytes(32).toString("hex");
    keyAdded = true;
  }
  const pendingRefs = new Map<string, OpaqueRefRecord>();
  const collection = notificationCollection({
    ...options,
    slackEnabled: !!options.slack,
    opaqueKey: initial.opaqueKey,
    recordRef(ref, target) {
      pendingRefs.set(ref, target);
    },
  });

  // Older checkpoints identify destinations only in their pending, failed and
  // active rows. Preserve their progress wherever the old file supplies evidence.
  function migrate(state: State) {
    const destinations: Destinations = {};
    const cursor = state.cursor ?? null;
    for (const row of state.pending) {
      const job = row.job;
      if (job.kind === "slack_vote") continue;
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
  const legacy = !initial.destinations;
  const registered = await collection.register(initial.destinations ?? migrate(initial));
  let refsAdded = false;
  if (pendingRefs.size) {
    initial.opaqueRefs ??= {};
    for (const [ref, target] of pendingRefs) {
      initial.opaqueRefs[ref] = target;
      refsAdded = true;
    }
    pendingRefs.clear();
  }
  const startupWarnings: string[] = [];
  // An older reservation could already have posted without metadata. Hold it for review.
  for (const row of initial.pending) {
    if (
      row.job.kind === "inbox" &&
      row.job.channel === "slack" &&
      row.attempt > 0 &&
      row.slackPost === undefined &&
      !row.unsettled
    ) {
      markUnsettled(row, "legacy_slack_post", options.now(), startupWarnings);
    }
  }
  if (prune(initial) || registered || legacy || keyAdded || refsAdded || startupWarnings.length)
    file.write(initial);
  for (const warning of startupWarnings) options.warn(warning);

  const busy = new Set<string>();
  const workers = new Set<Promise<void>>();
  const completed = new Map<string, Outcome>();
  const holds = new Map<string, number>();
  const voting = new Map<string, Promise<Result<void>>>();
  let stopping = false;

  function markUnsettled(row: Pending, error: string, at: number, warnings: string[]) {
    row.key ??= crypto.randomUUID();
    row.unsettled = { code: "outcome_unknown", error, at };
    warnings.push(
      `Slack delivery ${row.key} needs review (${error}); see the unsettled row in ${options.path}`,
    );
  }

  async function postSlack(
    row: Reserved,
    job: InboxJob,
    slack: NonNullable<typeof options.slack>,
  ): Promise<Attempt> {
    const previous = row.slackPost === "unsent" ? undefined : row.slackPost;
    if (previous) {
      const found = await slack
        .lookup(previous.channel, row.key, previous.oldest)
        .catch(() => ({ ok: false as const, error: "network" }));
      if (!found.ok) {
        const result = {
          ok: false as const,
          error: { code: found.error },
          retryable: !refusedLookup(found.error),
          ...("retryAfterMs" in found && { retryAfterMs: found.retryAfterMs }),
        };
        return { result, lookupFailed: true };
      }
      if (found.value) return { result: { ok: true } };
    }
    const target = await slack.resolve(job);
    if (!target.ok) return { result: slackDelivery(target) };
    const channel = target.value;
    // A changed binding can cancel this delivery, but can never redirect a possible resend.
    if (!channel || (previous && channel !== previous.channel)) return { result: { ok: true } };
    await write((state) => {
      const current = state.pending.find((r) => r.key === row.key);
      if (!current) throw Error("Missing Slack reservation");
      current.slackPost = previous ?? {
        channel,
        oldest: Math.max(0, options.now() - historySkewMs),
      };
      delete current.lookupFailures;
      return true;
    });
    try {
      return { result: slackDelivery(await slack.post(job, channel, row.key)) };
    } finally {
      // A failed response can leave the provider committing the post. Reconcile after the hold.
      holds.set(row.key, monotonic() + ambiguityMs);
    }
  }

  async function attempt(row: Reserved): Promise<Attempt> {
    const { job } = row;
    if (job.kind === "slack_vote") {
      if (!options.slack) return { result: channelUnavailable };
      if (!row.voteRecorded) {
        const vote = await recordVote(job.vote);
        if (!vote.ok) {
          return {
            result: {
              ok: false,
              error: { code: vote.error.code },
              retryable: retryVote(vote.error.code),
            },
          };
        }
      }
      return { result: slackDelivery(await options.slack.updateVote(job.vote)) };
    }
    if (job.kind === "inbox") {
      if (job.channel !== "slack") return { result: await options.notify(job) };
      if (options.slack) return postSlack(row, job, options.slack);
      return {
        result: { ...channelUnavailable, retryable: false },
        ...(row.slackPost && row.slackPost !== "unsent" && { lookupFailed: true as const }),
      };
    }
    const sender = options.webhooks.get(job.destination);
    if (!sender)
      return { result: { ok: false, error: { code: "destination_removed" }, retryable: false } };
    return { result: await sender.attempt(job.delivery, row.attempt) };
  }
  const channelUnavailable = {
    ok: false,
    error: { code: "channel_unconfigured" },
    retryable: true,
  } as const;

  // One in-flight request per destination. Network waits never hold the checkpoint writer.
  async function send(batch: Reserved[]) {
    for (const row of batch) {
      if (stopping) break;
      const startedAt = options.now();
      let outcome: Attempt;
      try {
        outcome = await attempt(row);
      } catch {
        outcome = {
          result: { ok: false, error: { code: "notification_transport" }, retryable: true },
        };
      }
      completed.set(row.key, { startedAt, at: options.now(), ...outcome });
    }
  }

  function keep(
    state: State,
    row: Pending,
    { startedAt, at, result, lookupFailed }: Outcome,
    warnings: string[],
  ) {
    if (result.ok) {
      if (row.key) holds.delete(row.key);
      return false;
    }
    const { job } = row;
    // A row can wait behind other requests after its batch is reserved. Its retry
    // window starts when the first send actually begins.
    row.firstAttemptAt ??= startedAt;
    // Even a receiver's configuration error can be repaired within the retry window.
    if (lookupFailed) {
      row.lookupFailures = (row.lookupFailures ?? 0) + 1;
      if (!result.retryable || row.lookupFailures >= 3) {
        markUnsettled(row, result.error.code, at, warnings);
        if (row.key) holds.delete(row.key);
        return true;
      }
    }
    const retry =
      result.retryable || (job.kind === "webhook" && result.error.code === "webhook_http");
    if (retry && (job.kind !== "webhook" || at - row.firstAttemptAt < day)) {
      const delay = result.retryAfterMs ?? 1000 * 2 ** Math.min(row.attempt - 1, 6);
      row.due = at + (lookupFailed ? delay : Math.min(60_000, delay));
      return true;
    }
    if (row.key) holds.delete(row.key);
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
    let flushedRefs = false;
    if (pendingRefs.size) {
      state.opaqueRefs ??= {};
      for (const [ref, target] of pendingRefs) {
        state.opaqueRefs[ref] = target;
        flushedRefs = true;
      }
      pendingRefs.clear();
    }
    const warnings: string[] = [];
    state.pending = state.pending.filter((row) => {
      const outcome = row.key && completed.get(row.key);
      return !outcome || keep(state, row, outcome, warnings);
    });
    const groups = new Map<string, Reserved[]>();
    const now = options.now();
    const monoNow = monotonic();
    const voteLanes = new Set<string>();
    if (!stopping) {
      for (const row of state.pending) {
        const lane = destination(row.job);
        if (row.job.kind === "slack_vote") {
          if (voteLanes.has(lane)) continue;
          voteLanes.add(lane);
        }
        if (row.unsettled || row.due > now || busy.has(lane)) continue;
        if (row.key && voting.has(row.key)) continue;
        if (
          row.slackPost &&
          row.slackPost !== "unsent" &&
          monoNow < (holds.get(row.key ?? "") ?? started + ambiguityMs)
        )
          continue;
        const batch = groups.get(lane) ?? [];
        row.key ??= crypto.randomUUID();
        if (row.job.kind === "inbox" && row.job.channel === "slack") row.slackPost ??= "unsent";
        row.attempt++;
        batch.push({ ...row, key: row.key });
        groups.set(lane, batch);
      }
    }
    if (collected || flushedRefs || groups.size || completed.size) {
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
  function serialize<T>(work: () => T | Promise<T>): Promise<T> {
    const next = writer.then(work);
    writer = next.then(
      () => {},
      () => {
        // Recover from partial collection or a failed checkpoint at the durable cut.
        cached = undefined;
      },
    );
    return next;
  }
  function write(change: (state: State) => boolean) {
    return serialize(() => {
      const state = read();
      if (change(state)) file.write(state);
    });
  }
  function schedule(): Promise<void> {
    if (queued) return queued;
    queued = serialize(() => {
      queued = undefined;
      return pass();
    });
    return queued;
  }

  // The people checkpoint and the event store are separate. Write the intent first, then
  // use the coordinator's action receipt to settle a crash on either side of the vote.
  function recordVote(vote: SlackApprovalVote): Promise<Result<void>> {
    const inFlight = voting.get(vote.key);
    if (inFlight) return inFlight;
    const slack = options.slack;
    if (!slack) throw Error("Slack votes require a configured Slack app");
    let recorded = false;
    const result = write((state) => {
      const row = state.pending.find((r) => r.key === vote.key);
      if (row) {
        recorded = !!row.voteRecorded;
        return false;
      }
      state.pending.push({ job: { kind: "slack_vote", vote }, key: vote.key, attempt: 0, due: 0 });
      return true;
    })
      .then(async (): Promise<Result<void>> => {
        if (recorded) return { ok: true, value: undefined };
        const answer = await slack.recordVote(vote);
        if (!answer.ok && retryVote(answer.error.code)) return answer;
        await write((state) => {
          const row = state.pending.find((r) => r.key === vote.key);
          if (!row) throw Error("Missing Slack vote reservation");
          if (answer.ok) row.voteRecorded = true;
          else state.pending = state.pending.filter((r) => r !== row);
          return true;
        });
        return answer;
      })
      .finally(() => voting.delete(vote.key));
    voting.set(vote.key, result);
    return result;
  }

  async function resolveOpaqueRef(ref: string, rights: Parameters<typeof resolveEscalationRef>[1]) {
    return resolveEscalationRef(ref, rights, async (r) => {
      const row = read().opaqueRefs?.[r];
      return row ? { runId: row.runId, approvalId: row.itemId } : undefined;
    });
  }

  async function idle() {
    while (workers.size) await Promise.all([...workers]);
  }
  return {
    recordVote,
    resolveOpaqueRef,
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
