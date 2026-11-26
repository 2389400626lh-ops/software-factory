/**
 * Delivery attempts, per logical effect (ADR-0018, "Effects"). The engine records one before
 * every call to a receiver, in the transaction that claims the outbox row, and records how the
 * call ended when it learns it. So a redelivery, after a visibility timeout or a restart, knows
 * that an earlier call was made, when, and whether it is known to have ended; and a row that
 * delivers the same logical effect again (a retry, a reconciliation) continues the same count.
 *
 * The rows are local to the coordinator's store (the `attempt` bucket): they aren't part of a
 * commit. Phase 3: a standby that could take over would need them replicated.
 */
import type { StoreTransaction } from "@agentrail/store";
import type { Delivery, DeliveryAttempt } from "./domain.ts";

export async function attemptsOf(tx: StoreTransaction, effect: string): Promise<DeliveryAttempt[]> {
  const raw = await tx.get("attempt", effect);
  return raw === undefined ? [] : JSON.parse(raw);
}

/** Records the next attempt and returns what the receiver is told about it. */
export async function startAttempt(
  tx: StoreTransaction,
  effect: string,
  key: string,
  now: number,
  by: string,
): Promise<Delivery> {
  const attempts = await attemptsOf(tx, effect);
  const previous = attempts.at(-1);
  const attempt = attempts.length + 1;
  attempts.push({ attempt, key, startedAt: now, by });
  await tx.put("attempt", effect, JSON.stringify(attempts));
  return {
    effect,
    attempt,
    startedAt: now,
    ...(previous ? { previous: { ...previous, interrupted: interrupted(previous, by) } } : {}),
  };
}

/** An attempt with no recorded end, made by another engine instance: a process that stopped. */
export const interrupted = (attempt: DeliveryAttempt, by: string) =>
  attempt.endedAt === undefined && attempt.by !== by;

export async function endAttempt(
  tx: StoreTransaction,
  delivery: Pick<Delivery, "effect" | "attempt">,
  outcome: NonNullable<DeliveryAttempt["outcome"]>,
  now: number,
) {
  const attempts = await attemptsOf(tx, delivery.effect);
  const found = attempts.find((a) => a.attempt === delivery.attempt);
  if (!found || found.endedAt !== undefined) return;
  found.endedAt = now;
  found.outcome = outcome;
  await tx.put("attempt", delivery.effect, JSON.stringify(attempts));
}
