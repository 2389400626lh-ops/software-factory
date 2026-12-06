import { randomUUID } from "node:crypto";
import type { AutoEffectOutcome } from "./index.ts";

type OutcomeRows = {
  get(bucket: "checkpoint", key: string): Promise<string | undefined>;
  put(bucket: "checkpoint", key: string, value: string): Promise<void>;
};

/** Use a durable broker store independent of the authority connection. Its writer transactions
 * serialize across processes. Every broker recovering this outbox must use the same store.
 * Reconciliation returns absent only after proving the earlier submission cannot still land.
 * An unresolved or unreachable effector throws and leaves the attempt pending.
 */
export function createAutonomyOutcomeJournal<T>(
  store: { transaction<R>(work: (tx: OutcomeRows) => Promise<R>): Promise<R> },
  reconcile: (key: string) => Promise<{ accepted: true; value: T } | { accepted: false }>,
) {
  return async function settleOnce(
    key: string,
    work: () => Promise<AutoEffectOutcome<T>>,
  ): Promise<AutoEffectOutcome<T>> {
    const row = JSON.stringify(["autonomy-effect", key]);
    const attempt = randomUUID();
    const ticket = await store.transaction(async (tx) => {
      const prior = await tx.get("checkpoint", row);
      if (prior !== undefined && !prior.startsWith("pending:"))
        return { done: JSON.parse(prior) as AutoEffectOutcome<T> };
      // An overtaking retry claims the ticket. Only the original ticket may skip reconciliation.
      const fresh = prior === undefined;
      await tx.put("checkpoint", row, `pending:${attempt}`);
      return { fresh };
    });
    if (ticket.done) return ticket.done;
    return store.transaction(async (tx) => {
      const prior = await tx.get("checkpoint", row);
      if (prior === undefined) throw Error("missing effect attempt");
      if (!prior.startsWith("pending:")) return JSON.parse(prior) as AutoEffectOutcome<T>;
      if (prior !== `pending:${attempt}`) throw Error("superseded effect attempt");
      const previous = ticket.fresh ? undefined : await reconcile(key);
      const outcome = previous?.accepted
        ? { type: "effect.submitted" as const, value: previous.value }
        : await work();
      await tx.put("checkpoint", row, JSON.stringify(outcome));
      return outcome;
    });
  };
}
