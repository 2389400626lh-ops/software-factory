import type { SessionEvent } from "@agentrail/contracts";

type SessionSubscription = { tail: readonly SessionEvent[]; close(): void };
export interface LiveSessionRing {
  subscribe(
    leaseId: string,
    event: (value: SessionEvent) => void,
    end: () => void,
  ): SessionSubscription;
}

/** Select the active lease and subscribe in the same turn so its end cannot be missed. */
export function sessionFromRing(
  ring: LiveSessionRing,
  activeLease: (runId: string) => string | undefined,
) {
  return (runId: string, signal: AbortSignal) => {
    let unsubscribe: (() => void) | undefined;
    return new ReadableStream<SessionEvent>(
      {
        start(controller) {
          const id = activeLease(runId);
          if (id === undefined || signal.aborted) {
            controller.close();
            return;
          }
          const end = () => {
            unsubscribe?.();
            controller.close();
          };
          function enqueue(event: SessionEvent) {
            if ((controller.desiredSize ?? 0) <= 0) {
              unsubscribe?.();
              controller.error(new Error("live session reader fell behind"));
              return;
            }
            controller.enqueue(event);
          }
          const subscription = ring.subscribe(id, enqueue, end);
          unsubscribe = () => {
            subscription.close();
            signal.removeEventListener("abort", end);
            unsubscribe = undefined;
          };
          signal.addEventListener("abort", end, { once: true });
          for (const event of subscription.tail) enqueue(event);
        },
        cancel() {
          unsubscribe?.();
        },
      },
      { highWaterMark: 1000 },
    );
  };
}
