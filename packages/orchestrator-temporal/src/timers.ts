import type { TimerPurpose } from "@agentrail/contracts";
import type { StoreTransaction } from "@agentrail/store";
import {
  digestOf,
  type OrchestratorHistoryEntry,
  type OrchestratorRunSnapshot,
  type OrchestratorTimerKind,
} from "@agentrail/workflow";

const purposes: Record<OrchestratorTimerKind, TimerPurpose> = {
  sleep: "wait",
  approval: "approval_expiry",
  budget: "budget_wall_clock",
  lease: "lease_expiry",
};

/** Queue changes and the history decision are committed in the same coordinator transaction. */
export async function updateCoordinatorTimers(
  tx: StoreTransaction,
  id: string,
  event: OrchestratorHistoryEntry,
  previous?: OrchestratorRunSnapshot,
) {
  const key = (timerId: string) => `orchestrator:${digestOf([id, timerId])}`;
  switch (event.type) {
    case "timer_registered": {
      const timerId = event.timerId;
      const eventTimerId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(timerId)
        ? timerId
        : key(timerId);
      await tx.enqueue({
        kind: "timer",
        key: key(timerId),
        due: event.dueAtMs,
        body: JSON.stringify({
          executionId: id,
          timerId,
          stream: id,
          event: {
            type: "timer.fired",
            typeVersion: 1,
            payload: { timerId: eventTimerId, purpose: purposes[event.kind] },
          },
        }),
      });
      break;
    }
    case "timer_fired":
      await tx.finish("timer", key(event.timerId));
      break;
    case "completed":
      for (const timer of previous?.timers ?? [])
        if (timer.status === "pending") await tx.finish("timer", key(timer.timerId));
  }
}
