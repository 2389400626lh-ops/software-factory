/**
 * The coordinator's live sessions (ADR-0020 §5, P2-48 wiring P2-41's ring and P2-47's route):
 * ONE in-memory ring of each lease's last 1,000 harness events, and `runSession`'s stream over it.
 *
 * The route needs the run's live agent lease synchronously (`sessionFromRing`), and neither the
 * dispatcher nor the engine has a synchronous lookup, so this keeps one: a lease becomes its run's
 * live one when it is opened (`open`, at grant) or appends events, and stops being it when it ends.
 *
 * Until P2-40b builds the coordinator's `sessionEvents` handler, nothing appends, so every stream
 * ends at once. P2-40b appends to `ring` in that handler, calls `open` when an agent lease is
 * granted and `end` in every transaction that ends one.
 */
import { sessionFromRing } from "@agentrail/server";
import { createSessionEventRing } from "../../workflow/src/worker-session.ts";

type BaseRing = ReturnType<typeof createSessionEventRing>;

export type LiveSessions = {
  /** The ring, with `open`: what the coordinator's session handler writes. */
  ring: BaseRing & {
    /** The run's live agent lease, from its grant, before its first event. */
    open(lease: { runId: string; leaseId: string }): void;
  };
  /** The run's live agent lease, or undefined. */
  activeLease(runId: string): string | undefined;
  /** The server's `wave4.session`. */
  session: ReturnType<typeof sessionFromRing>;
};

export function liveSessions(now?: () => number): LiveSessions {
  const base = createSessionEventRing(now);
  /** Each run's live agent lease: the newest opened or appended. */
  const byRun = new Map<string, string>();
  const ring: LiveSessions["ring"] = {
    ...base,
    open({ runId, leaseId }) {
      byRun.set(runId, leaseId);
    },
    append(lease, events) {
      byRun.set(lease.runId, lease.leaseId);
      return base.append(lease, events);
    },
    end(leaseId) {
      for (const [runId, held] of byRun) if (held === leaseId) byRun.delete(runId);
      base.end(leaseId);
    },
  };
  const activeLease = (runId: string) => byRun.get(runId);
  return { ring, activeLease, session: sessionFromRing(ring, activeLease) };
}
