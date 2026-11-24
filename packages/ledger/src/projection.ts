/**
 * The ledger as a packages/core projection.
 *
 * It is one global row, not per stream: an entry joins a run's stream with its work item's stream
 * (task kind, labels, requester), and imported entries arrive on a stream of their own. Core's
 * per-stream projections only ever see one stream. The row holds facts, not entries; entries are
 * derived on read with `entriesOf`, so the row is the same whichever way streams interleave.
 *
 * Plug it into a Domain as `projections: { ledger: ledgerProjection }`, then read it with
 * `entriesOf((await engine.projections(anyStream)).ledger)`. `engine.replay()` rebuilds it.
 */

import type { EventEnvelope, LedgerEntry } from "@agentrail/contracts";
import { entriesOf, type LedgerOptions } from "./entries.ts";
import { appliesToLedger, reduceLedger } from "./reduce.ts";
import { initialLedgerState, type LedgerState } from "./state.ts";

export const ledgerProjection = {
  initial: initialLedgerState(),
  appliesTo: appliesToLedger,
  reduce: reduceLedger,
} as const satisfies {
  perStream?: boolean;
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
