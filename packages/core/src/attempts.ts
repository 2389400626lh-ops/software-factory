/**
 * Delivery attempts of outbox rows (ADR-0018, "Effects"). The engine records one in the
 * transaction that takes a row, before the receiver is called, and the commit carries it
 * (`QueueChange` `attempt`), so a replica holds the same record. Attempt `n > 1` is a redelivery:
 * every earlier attempt may have run.
 *
 * A domain may ask for one effect in several rows, one after another (`effectKey` on the intent).
 * The rows of an effect are kept by that key, written where a row is enqueued (here and on a
 * replica, from the row's body), so a new row's delivery can find an earlier row's attempt.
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

/** The rows that deliver the effect `effectKey`, oldest first. */
export async function rowsOf(tx: StoreTransaction, effectKey: string): Promise<string[]> {
  const raw = await tx.get("effect", effectKey);
  return raw === undefined ? [] : JSON.parse(raw);
}

export async function link(tx: StoreTransaction, effectKey: string, row: string) {
  const rows = await rowsOf(tx, effectKey);
  if (rows.includes(row)) return;
  rows.push(row);
  await tx.put("effect", effectKey, JSON.stringify(rows));
}

/** The `effectKey` an outbox row's body carries, if it carries one. */
export function effectKeyOf(body: string): string | undefined {
  try {
    const key = (JSON.parse(body) as { effectKey?: unknown } | null)?.effectKey;
    return typeof key === "string" && key !== "" ? key : undefined;
  } catch {
    return undefined;
  }
}

/** The last attempt of the newest other row that delivers the same effect, if any was made. */
export async function earlierAttempt(tx: StoreTransaction, effectKey: string, row: string) {
  for (const other of (await rowsOf(tx, effectKey)).reverse()) {
    if (other === row) continue;
    const last = (await attemptsOf(tx, other)).at(-1);
    if (last) return last;
  }
  return undefined;
}

/**
 * The effect rows that were pending when a Phase 1 store was migrated. Phase 1 recorded no
 * attempts, so any of them may already have been delivered.
 */
export async function legacyEffects(tx: StoreTransaction): Promise<string[]> {
  const raw = await tx.get("clock", "legacy-effects");
  return raw === undefined ? [] : JSON.parse(raw);
}

/**
 * The effects (by `effectKey`) a Phase 1 store's history asked for, as its events' intents name
 * them now. Phase 1 may have delivered any of them, in a row it has since finished, so a row
 * that asks for one again is no first delivery.
 */
export async function legacyEffectKeys(tx: StoreTransaction): Promise<string[]> {
  const raw = await tx.get("clock", "legacy-effect-keys");
  return raw === undefined ? [] : JSON.parse(raw);
}
