/**
 * The coordinator's live sessions (ADR-0020 §5, P2-48 wiring P2-41's ring and P2-47's route):
 * ONE in-memory ring of each lease's last 1,000 harness events, and `runSession`'s stream over it.
 *
 * The route needs the run's live agent leases synchronously (`sessionFromRing`), and neither the
 * dispatcher nor the engine has a synchronous lookup, so this keeps one: a lease becomes one of its
 * run's live leases when it is opened (`open`, at grant) or appends events, and stops being one
 * when it ends. A run has one live lease for its own attempt, or one per running branch of its
 * fanout (P2-F78): the stream carries all of them, and ending one branch's lease leaves the others.
 *
 * The coordinator's `sessionEvents` handler appends to `ring`, calls `open` when an agent lease is
 * granted, and `end` in every transaction that ends one.
 */
import { sessionFromRing } from "@agentrail/server";
import { createSessionEventRing } from "../../workflow/src/worker-session.ts";

type BaseRing = ReturnType<typeof createSessionEventRing>;

export type LiveSessions = {
  /** The ring, with `open`: what the coordinator's session handler writes. */
  ring: BaseRing & {
    /** One of the run's live agent leases, from its grant, before its first event. */
    open(lease: { runId: string; leaseId: string }): void;
  };
  /** The run's live agent leases, oldest first: one per running fanout branch. */
  activeLeases(runId: string): readonly string[];
  /** The run's newest live agent lease, or undefined. */
  activeLease(runId: string): string | undefined;
  /** The server's `wave4.session`. */
  session: ReturnType<typeof sessionFromRing>;
};

export function liveSessions(now?: () => number): LiveSessions {
  const base = createSessionEventRing(now);
  /** Each run's live agent leases, in the order they became live. */
  const byRun = new Map<string, Set<string>>();
  /** Each live lease's run. */
  const runOf = new Map<string, string>();
  /** Open streams waiting for a run's next lease. */
  const watchers = new Map<string, Set<(leaseId: string) => void>>();

  const live = (runId: string, leaseId: string) => {
    if (runOf.get(leaseId) === runId) return;
    runOf.set(leaseId, runId);
    const held = byRun.get(runId) ?? new Set<string>();
    byRun.set(runId, held);
    held.add(leaseId);
    for (const opened of [...(watchers.get(runId) ?? [])]) opened(leaseId);
  };

  const ring: LiveSessions["ring"] = {
    ...base,
    open({ runId, leaseId }) {
      live(runId, leaseId);
    },
    append(lease, events) {
      // Live before the events are delivered, so an open stream subscribes and gets them.
      live(lease.runId, lease.leaseId);
      return base.append(lease, events);
    },
    end(leaseId) {
      const runId = runOf.get(leaseId);
      if (runId !== undefined) {
        runOf.delete(leaseId);
        const held = byRun.get(runId);
        held?.delete(leaseId);
        if (held?.size === 0) byRun.delete(runId);
      }
      base.end(leaseId);
    },
  };
  const activeLeases = (runId: string) => [...(byRun.get(runId) ?? [])];
  const activeLease = (runId: string) => activeLeases(runId).at(-1);
  const watch = (runId: string, opened: (leaseId: string) => void) => {
    const held = watchers.get(runId) ?? new Set<(leaseId: string) => void>();
    watchers.set(runId, held);
    held.add(opened);
    return () => {
      held.delete(opened);
      if (held.size === 0 && watchers.get(runId) === held) watchers.delete(runId);
    };
  };
  return {
    ring,
    activeLeases,
    activeLease,
    session: sessionFromRing(ring, { leases: activeLeases, watch }),
  };
}
