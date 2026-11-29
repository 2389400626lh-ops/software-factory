import {
  createWorkIntake,
  type RejectionNotice,
  type WorkIntakePollOptions,
} from "@agentrail/intake";
import type { EffectAmbiguityMs } from "@agentrail/workflow";
import { privateState } from "./up-people-state.ts";

const ambiguityMs: EffectAmbiguityMs = 120_000;
const hour = 3_600_000;
const day = 24 * hour;

type Pending = RejectionNotice & { startedAt: number; failures: number; nextAttemptAt: number };
type ReplyState = {
  pending: Pending[];
  expired: { deliveryId: string; expiredAt: number }[];
};

function firstAttempt(notice: RejectionNotice, startedAt: number): Pending {
  return { ...notice, startedAt, failures: 0, nextAttemptAt: 0 };
}

/** Rejection replies can outlive the issue observation that produced them. A row means the
 * comment may already be at the forge. Its effector looks for the delivery's hidden marker. */
export function intakeWithReplies({
  repliesPath,
  monotonic,
  ...options
}: WorkIntakePollOptions & {
  repliesPath: string;
  monotonic(): number;
  notifyRejected(notice: RejectionNotice): Promise<void>;
}) {
  const now = options.now ?? Date.now;
  const openedAt = now();
  const file = privateState<ReplyState | RejectionNotice[]>(repliesPath, () => ({
    pending: [],
    expired: [],
  }));
  const stored = file.read();
  // F99 rows have no first-attempt time. Give them one retry window starting at upgrade.
  let state: ReplyState = Array.isArray(stored)
    ? {
        pending: stored.map((notice) => firstAttempt(notice, openedAt)),
        expired: [],
      }
    : stored;
  if (Array.isArray(stored) && stored.length) file.write(state);
  const started = monotonic();
  const retryAt = new Map(
    state.pending.map((row) => [
      row.deliveryId,
      started + Math.min(hour, Math.max(ambiguityMs, row.nextAttemptAt - openedAt)),
    ]),
  );
  let closing = false;
  let recovering: Promise<void> | undefined;

  function save(pending: Pending[], expired = state.expired) {
    const next = { pending, expired };
    file.write(next);
    state = next;
  }

  function expire(row: Pending) {
    const { deliveryId, repo, number } = row;
    save(
      state.pending.filter((r) => r.deliveryId !== deliveryId),
      [...state.expired, { deliveryId, expiredAt: now() }],
    );
    retryAt.delete(deliveryId);
    options.onError(
      `Could not notify the requester of ${repo}#${number} within 24 hours; stopped delivery ${deliveryId}`,
    );
  }

  async function deliver(row: Pending) {
    try {
      await options.notifyRejected(row);
      save(state.pending.filter((r) => r.deliveryId !== row.deliveryId));
      retryAt.delete(row.deliveryId);
    } catch {
      const at = now();
      if (at >= row.startedAt + day) {
        expire(row);
        return;
      }
      const delay = Math.min(hour, ambiguityMs * 2 ** row.failures);
      retryAt.set(row.deliveryId, monotonic() + delay);
      const retry = {
        ...row,
        failures: row.failures + 1,
        nextAttemptAt: Math.min(at + delay, row.startedAt + day),
      };
      save(state.pending.map((r) => (r.deliveryId === row.deliveryId ? retry : r)));
    }
  }

  const intake = createWorkIntake({
    ...options,
    async notifyRejected(notice) {
      const known = (row: { deliveryId: string }) => row.deliveryId === notice.deliveryId;
      if (state.pending.some(known) || state.expired.some(known)) return;
      const row = firstAttempt(notice, now());
      save([...state.pending, row]);
      await deliver(row);
    },
  });

  async function retryDue() {
    // A replayed observation can advance its cursor during the hold. The saved row still
    // drives the lookup, even if the issue is never returned by another scan.
    for (const notice of state.pending) {
      if (closing) return;
      const due = retryAt.get(notice.deliveryId);
      if (due === undefined) continue;
      if (now() >= notice.startedAt + day) expire(notice);
      else if (monotonic() >= due) await deliver(notice);
    }
  }

  return {
    async poll() {
      if (closing) return;
      await intake.poll();
      // A slow marker lookup for an older delivery must leave intake free to notify new issues.
      if (!closing && !recovering) {
        recovering = retryDue()
          .catch(() => options.onError("Could not retry pending intake rejection replies"))
          .finally(() => {
            recovering = undefined;
          });
      }
    },
    async close() {
      closing = true;
      await intake.close();
      await recovering;
    },
  };
}
