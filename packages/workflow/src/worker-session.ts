import type { SessionEvent } from "@agentrail/contracts";
import type { HarnessEvent } from "@agentrail/harness";
import type { GuidanceDelivery, LiveGuidance, LiveSession } from "./contract.ts";

const batchSize = 64;
const batchWindowMs = 1_000;

type Timers = { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void };

export function createWorkerSession(options: {
  sendEvents?(events: HarnessEvent[]): Promise<unknown>;
  /** True when the coordinator has recorded the outcomes or the lease has ended. */
  sendGuidance?(delivered: GuidanceDelivery[]): Promise<boolean>;
  timers?: Timers;
}) {
  const timers = options.timers ?? {
    set: (fn, ms) => setTimeout(fn, ms),
    clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
  let events: HarnessEvent[] = [];
  let eventTimer: unknown;
  let busy = false;
  let finished = false;
  const known = new Set<string>();
  let queued: LiveGuidance[] = [];
  let listener: ((guide: LiveGuidance) => void) | undefined;
  const outcomes = new Map<string, GuidanceDelivery>();
  const delivered = new Set<string>();
  let recording: Promise<boolean> | undefined;

  function flushEvents() {
    if (eventTimer !== undefined) timers.clear(eventTimer);
    eventTimer = undefined;
    if (!events.length || !options.sendEvents) return;
    const batch = events;
    events = [];
    busy = true;
    void options
      .sendEvents(batch)
      .catch(() => {})
      .finally(() => {
        busy = false;
      });
  }

  function offer() {
    if (!listener) return;
    const waiting = queued;
    queued = [];
    for (const guide of waiting) listener?.(guide);
  }

  function record() {
    if (!options.sendGuidance || !outcomes.size) return recording;
    if (!recording) {
      const batch = [...outcomes.values()].slice(0, batchSize);
      recording = options
        .sendGuidance(batch)
        .then(
          (accepted) => {
            if (accepted) for (const outcome of batch) outcomes.delete(outcome.id);
            return accepted;
          },
          () => false,
        )
        .finally(() => {
          recording = undefined;
        });
    }
    return recording;
  }

  const hooks: Omit<LiveSession, "preview"> = {
    onGuidance(fn) {
      listener = fn;
      offer();
      return () => {
        if (listener === fn) listener = undefined;
      };
    },
    delivered(delivery) {
      if (finished || !known.has(delivery.id) || delivered.has(delivery.id)) return;
      delivered.add(delivery.id);
      outcomes.set(delivery.id, delivery);
      void record();
    },
  };
  return {
    ...hooks,
    onEvent(event: HarnessEvent) {
      if (finished || busy || !options.sendEvents) return;
      events.push(event);
      if (events.length >= batchSize) flushEvents();
      else eventTimer ??= timers.set(flushEvents, batchWindowMs);
    },
    receive(guidance: readonly LiveGuidance[]) {
      if (finished) return;
      for (const guide of guidance) {
        if (known.has(guide.id)) continue;
        known.add(guide.id);
        queued.push(guide);
      }
      offer();
      void record();
    },
    async finish() {
      finished = true;
      listener = undefined;
      queued = [];
      flushEvents();
      // Outcome reports need a short chance to land before the attempt's terminal report.
      if (!outcomes.size) return;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let waiting = true;
      try {
        await Promise.race([
          (async () => {
            await recording;
            while (waiting && outcomes.size && (await record())) {
              /* drain acknowledged batches */
            }
          })(),
          new Promise<void>((resolve) => {
            timeout = setTimeout(resolve, 2_000);
          }),
        ]);
      } finally {
        waiting = false;
        clearTimeout(timeout);
      }
    },
  };
}

type Lease = Pick<SessionEvent, "runId" | "stage" | "leaseId">;
const maxTailBytes = 16 * 1024 * 1024;
const maxTailEvents = 1_000;

/** Bounded FIFO shared by lease history and unread live-session streams. */
export function sessionEventQueue() {
  const items: { value: SessionEvent; bytes: number }[] = [];
  let bytes = 0;
  function shift() {
    const item = items.shift();
    if (item) bytes -= item.bytes;
    return item?.value;
  }
  return {
    push(value: SessionEvent) {
      const size = Buffer.byteLength(JSON.stringify(value));
      items.push({ value, bytes: size });
      bytes += size;
      while (bytes > maxTailBytes || items.length > maxTailEvents) shift();
    },
    shift,
    get length() {
      return items.length;
    },
    snapshot: () => items.map(({ value }) => value),
  };
}

type Subscriber = { event(value: SessionEvent): void; end(): void };

/** The coordinator's volatile live-stream store. Call end from every lease teardown path. */
export function createSessionEventRing(now = Date.now) {
  const leases = new Map<
    string,
    {
      tail: ReturnType<typeof sessionEventQueue>;
      seq: number;
      subscribers: Set<Subscriber>;
    }
  >();

  function entry(leaseId: string) {
    let held = leases.get(leaseId);
    if (!held) {
      held = { tail: sessionEventQueue(), seq: 0, subscribers: new Set() };
      leases.set(leaseId, held);
    }
    return held;
  }

  return {
    append(lease: Lease, events: readonly HarnessEvent[]) {
      if (!events.length) return 0;
      const held = entry(lease.leaseId);
      const at = new Date(now()).toISOString();
      const batch = events.map((event) => ({ ...lease, event, at, seq: ++held.seq }));
      for (const value of batch) held.tail.push(value);
      for (const subscriber of [...held.subscribers]) {
        for (const value of batch) {
          if (!held.subscribers.has(subscriber)) break;
          try {
            subscriber.event(value);
          } catch {
            held.subscribers.delete(subscriber);
          }
        }
      }
      return batch.length;
    },
    subscribe(leaseId: string, event: Subscriber["event"], end: Subscriber["end"]) {
      const held = entry(leaseId);
      const subscriber = { event, end };
      held.subscribers.add(subscriber);
      return {
        tail: held.tail.snapshot(),
        close: () => held.subscribers.delete(subscriber),
      };
    },
    end(leaseId: string) {
      const held = leases.get(leaseId);
      if (!held) return;
      leases.delete(leaseId);
      for (const subscriber of held.subscribers) {
        try {
          subscriber.end();
        } catch {
          /* an abandoned response cannot block teardown */
        }
      }
      held.subscribers.clear();
    },
  };
}

export type SessionEventRing = ReturnType<typeof createSessionEventRing>;
