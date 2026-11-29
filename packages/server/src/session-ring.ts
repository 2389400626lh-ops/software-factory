import type { SessionEvent } from "@agentrail/contracts";
import { sessionEventQueue } from "../../workflow/src/worker-session.ts";

type SessionSubscription = { tail: readonly SessionEvent[]; close(): void };
export interface LiveSessionRing {
  subscribe(
    leaseId: string,
    event: (value: SessionEvent) => void,
    end: () => void,
  ): SessionSubscription;
}

/**
 * Which agent leases of a run are live: one for a run's own attempt, one per running branch of its
 * fanout (ADR-0020 §5).
 */
export interface LiveLeases {
  /** The run's live agent leases, oldest first. */
  leases(runId: string): readonly string[];
  /**
   * Calls `opened` with each lease that becomes live for the run from now on (a branch leased after
   * the stream opened), synchronously, before its first event is delivered. Returns the unwatch.
   */
  watch?(runId: string, opened: (leaseId: string) => void): () => void;
}

/**
 * The run's live session: every live lease's retained tail, oldest first, then their live events,
 * each naming its stage and branch. Leases are selected and subscribed in the same turn so an end
 * cannot be missed; a lease that becomes live later joins; the stream ends when the last ends.
 */
export function sessionFromRing(ring: LiveSessionRing, live: LiveLeases) {
  return (runId: string, signal: AbortSignal) => {
    const ids = live.leases(runId);
    if (ids.length === 0 || signal.aborted) return undefined;
    let stop: (() => void) | undefined;
    const pending = sessionEventQueue();
    let reading = false;
    let ended = false;
    return new ReadableStream<SessionEvent>(
      {
        start(controller) {
          const subscriptions = new Map<string, SessionSubscription>();
          let done = false;
          let unwatch: (() => void) | undefined;
          const detach = () => {
            if (done) return false;
            done = true;
            for (const subscription of subscriptions.values()) subscription.close();
            subscriptions.clear();
            unwatch?.();
            signal.removeEventListener("abort", close);
            return true;
          };
          function close() {
            if (detach()) controller.close();
          }
          function enqueue(event: SessionEvent) {
            if (done) return;
            if (reading) {
              reading = false;
              controller.enqueue(event);
            } else {
              pending.push(event);
            }
          }
          const join = (leaseId: string): readonly SessionEvent[] => {
            if (done || subscriptions.has(leaseId)) return [];
            const subscription = ring.subscribe(leaseId, enqueue, () => {
              subscriptions.get(leaseId)?.close();
              subscriptions.delete(leaseId);
              // Another branch still live keeps the run's stream open.
              if (subscriptions.size === 0 && detach()) {
                ended = true;
                if (!pending.length) controller.close();
              }
            });
            subscriptions.set(leaseId, subscription);
            return subscription.tail;
          };
          stop = detach;
          signal.addEventListener("abort", close, { once: true });
          unwatch = live.watch?.(runId, (leaseId) => {
            for (const event of join(leaseId)) enqueue(event);
          });
          // Each lease's tail is in order; across leases, by when the coordinator received them.
          const tails = ids.flatMap(join);
          if (ids.length > 1) tails.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
          for (const event of tails) enqueue(event);
        },
        pull(controller) {
          const event = pending.shift();
          if (event) controller.enqueue(event);
          else reading = true;
          if (ended && !pending.length) controller.close();
        },
        cancel() {
          stop?.();
        },
      },
      // Keep unread events in the droppable FIFO. A pull means a reader is waiting.
      { highWaterMark: 0 },
    );
  };
}
