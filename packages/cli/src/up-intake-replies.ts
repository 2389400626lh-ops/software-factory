import {
  createWorkIntake,
  type RejectionNotice,
  type WorkIntakePollOptions,
} from "@agentrail/intake";
import type { EffectAmbiguityMs } from "@agentrail/workflow";
import { privateState } from "./up-people-state.ts";

const ambiguityMs: EffectAmbiguityMs = 120_000;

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
  const file = privateState<RejectionNotice[]>(repliesPath, () => []);
  let pending = file.read();
  const restartDeadline = monotonic() + ambiguityMs;
  const retryAt = new Map(pending.map((notice) => [notice.deliveryId, restartDeadline]));
  let closing = false;
  let recovering: Promise<void> | undefined;

  function save(next: RejectionNotice[]) {
    file.write(next);
    pending = next;
  }

  async function deliver(notice: RejectionNotice) {
    try {
      await options.notifyRejected(notice);
      save(pending.filter((row) => row.deliveryId !== notice.deliveryId));
      retryAt.delete(notice.deliveryId);
    } catch {
      retryAt.set(notice.deliveryId, monotonic() + ambiguityMs);
      options.onError(
        `Could not notify the requester of ${notice.repo}#${notice.number}; will retry`,
      );
    }
  }

  const intake = createWorkIntake({
    ...options,
    async notifyRejected(notice) {
      if (pending.some((row) => row.deliveryId === notice.deliveryId)) return;
      save([...pending, notice]);
      await deliver(notice);
    },
  });

  async function retryDue() {
    // A replayed observation can advance its cursor during the hold. The saved row still
    // drives the lookup, even if the issue is never returned by another scan.
    for (const notice of pending) {
      if (closing) return;
      const due = retryAt.get(notice.deliveryId);
      if (due !== undefined && monotonic() >= due) await deliver(notice);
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
