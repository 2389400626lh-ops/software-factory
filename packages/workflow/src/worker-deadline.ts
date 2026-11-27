/**
 * A worker's own lease deadline, on two clocks (ADR-0014 "Heartbeats and the worker's own
 * deadline", M1). The worker stops an attempt when either passes, so a laptop that slept past its
 * lease (macOS pauses the monotonic clock, not the wall clock) stops at once on waking, and a wall
 * clock set back is still bounded by the monotonic one. The coordinator's grants lapse at the
 * lease's expiry on their own clocks anyway; this keeps the worker from working on in vain.
 *
 * - The first deadline is the first send of the claim id that returned the assignment plus
 *   `ttlMs`, or the send of the answering request plus `remainingMs`, whichever is earlier, each
 *   less the margin. The coordinator started the lease after the first send, so the worker's
 *   deadline is never later than the coordinator's.
 * - A renewal reply that arrives before the deadline moves it to that renewal's send time plus
 *   `ttlMs`, less the margin, or plus the reply's own `ttlMs` when that is less: near the
 *   attempt's hard cap a renewal gives less than the TTL (ADR-0018), and the worker's deadline
 *   stays within it. Only replies to the latest-sent renewal count, so replies arriving out of
 *   order can't move it back, and one arriving after the deadline revives nothing.
 */

/** A moment on both clocks: the wall clock and this process's monotonic clock, in ms. */
export type Instant = { wall: number; mono: number };

export type WorkerClocks = { wall(): number; monotonic(): number };

export const instant = (clocks: WorkerClocks): Instant => ({
  wall: clocks.wall(),
  mono: clocks.monotonic(),
});

/**
 * The margin: the larger of 2 s and a tenth of the TTL (ADR-0014), but never more than half the
 * TTL, so a short TTL (tests use one second) still leaves the worker time to work.
 */
export function leaseMargin(ttlMs: number): number {
  return Math.min(Math.max(2000, Math.floor(ttlMs / 10)), Math.floor(ttlMs / 2));
}

export function leaseDeadline(
  lease: { ttlMs: number; remainingMs: number },
  firstSend: Instant,
  answerSend: Instant,
  marginMs = leaseMargin(lease.ttlMs),
) {
  const ttl = lease.ttlMs;
  let deadline: Instant = {
    wall: Math.min(firstSend.wall + ttl, answerSend.wall + lease.remainingMs) - marginMs,
    mono: Math.min(firstSend.mono + ttl, answerSend.mono + lease.remainingMs) - marginMs,
  };
  const sent = new Map<number, Instant>();
  let latest = 0;
  const passed = (at: Instant) => at.wall >= deadline.wall || at.mono >= deadline.mono;
  return {
    /** Whether either clock has reached the deadline. */
    passed,
    /** The time left on the clock with less of it (negative once passed). */
    left: (at: Instant) => Math.min(deadline.wall - at.wall, deadline.mono - at.mono),
    /** A renewal goes out now; its reply is matched by the number returned. */
    sent(at: Instant): number {
      latest += 1;
      sent.set(latest, at);
      for (const n of sent.keys()) if (n < latest) sent.delete(n);
      return latest;
    },
    /**
     * A renewal reply arrived at `at`, giving `grantedMs` (the reply's `ttlMs`; default the
     * TTL). Returns whether it moved the deadline.
     */
    renewed(n: number, at: Instant, grantedMs = ttl): boolean {
      const sentAt = sent.get(n);
      if (n !== latest || sentAt === undefined || passed(at)) return false;
      const gives = Number.isFinite(grantedMs) ? Math.min(ttl, Math.max(0, grantedMs)) : ttl;
      deadline = { wall: sentAt.wall + gives - marginMs, mono: sentAt.mono + gives - marginMs };
      return true;
    },
    get deadline(): Instant {
      return { ...deadline };
    },
  };
}

export type LeaseDeadline = ReturnType<typeof leaseDeadline>;
