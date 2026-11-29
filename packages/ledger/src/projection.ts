/**
 * The original single-row projection. Existing domains can continue to read this row
 * with entriesOf. New domains can register ledgerStreamProjection and join rows on read.
 */

import type { EventEnvelope, LedgerEntry } from "@agentrail/contracts";
import { entriesOf, type LedgerOptions } from "./entries.ts";
import { appliesToLedger, reduceLedger } from "./reduce.ts";
import { initialLedgerState, type LedgerState } from "./state.ts";

export { ledgerStreamProjection } from "./incremental.ts";

export const ledgerProjection = {
  // A pre-timing global row needs a replay to recover the original approval windows.
  version: 1,
  initial: initialLedgerState(),
  appliesTo: appliesToLedger,
  reduce: reduceLedger,
} as const satisfies {
  perStream?: boolean;
  version?: number;
  initial: LedgerState;
  appliesTo(event: EventEnvelope): boolean;
  reduce(state: LedgerState, event: EventEnvelope): LedgerState;
};

/** Folds a whole log, in order, into the ledger state. */
export function foldLedger(
  events: Iterable<EventEnvelope>,
  state: LedgerState = initialLedgerState(),
): LedgerState {
  let current = state;
  for (const event of events) {
    current = reduceLedger(current, event);
  }
  return current;
}

/** The entries a log yields: `entriesOf(foldLedger(events))`. */
export function projectLedger(
  events: Iterable<EventEnvelope>,
  options: LedgerOptions = {},
): LedgerEntry[] {
  return entriesOf(foldLedger(events), options);
}
