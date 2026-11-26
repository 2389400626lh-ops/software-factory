/**
 * Delivery attempts of outbox rows (ADR-0018, "Effects"). The engine records one in the
 * transaction that takes a row, before the receiver is called, and the commit carries it
 * (`QueueChange` `attempt`), so a replica holds the same record. Attempt `n > 1` is a redelivery:
 * every earlier attempt may have run.
 */
import type { StoreTransaction } from "@agentrail/store";
import type { EffectAttempt } from "./commit.ts";

/** A row's attempts, oldest first. */
export async function attemptsOf(tx: StoreTransaction, key: string): Promise<EffectAttempt[]> {
  const raw = await tx.get("attempt", key);
  return raw === undefined ? [] : JSON.parse(raw);
}

export async function recordAttempt(tx: StoreTransaction, key: string, attempt: EffectAttempt) {
  const attempts = await attemptsOf(tx, key);
  attempts.push(attempt);
  await tx.put("attempt", key, JSON.stringify(attempts));
}
