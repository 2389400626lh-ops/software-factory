import type { EventEnvelope, EventId, FactoryEvent, LedgerEntry } from "@agentrail/contracts";
import { entriesOf, type LedgerOptions } from "./entries.ts";
import { pickEntry } from "./merge.ts";
import { appliesToLedger, applyLedger, reduceLedger } from "./reduce.ts";
import { initialLedgerState, type LedgerState, own, type WorkItemFacts } from "./state.ts";

/** A live event consumer. Apply each event once, in log order. */
export interface LedgerIndex {
  apply(event: EventEnvelope): void;
  entries(options?: LedgerOptions): LedgerEntry[];
}

export function createIncrementalLedger(): LedgerIndex {
  const state = initialLedgerState();
  return {
    apply(event) {
      applyLedger(state, event, true);
    },
    entries(options) {
      return entriesOf(state, options);
    },
  };
}

// Work metadata can come from intake on a run stream and classification on a work
// stream. These clocks preserve the reducer's precedence even when rows arrive reversed.
type Stamp = Pick<EventEnvelope, "id" | "hlc">;
type ClassStamp = Stamp & { source: "intake" | "classification" };
type WorkOrder = { created?: Stamp; classStamp?: ClassStamp };

export type StreamLedgerOptions = LedgerOptions & {
  /** Append order for competing writes to one work item from different streams. Defaults to HLC. */
  compareEventOrder?: (left: EventId, right: EventId) => number;
};

function preferClass(
  next: ClassStamp | undefined,
  prev: ClassStamp | undefined,
  compare: (a: Stamp, b: Stamp) => number,
): boolean {
  if (!next) return false;
  if (!prev) return true;
  if (next.source !== prev.source) return next.source === "classification";
  return next.source === "classification" ? compare(next, prev) > 0 : compare(next, prev) < 0;
}
export type LedgerStreamRow = LedgerState & { workOrder: Record<string, WorkOrder> };

export const ledgerStreamProjection = {
  perStream: true,
  initial: { ...initialLedgerState(), workOrder: {} } as LedgerStreamRow,
  appliesTo: appliesToLedger,
  reduce(row: LedgerStreamRow, envelope: EventEnvelope): LedgerStreamRow {
    const facts = reduceLedger(row, envelope);
    if (facts === row) return row;
    const event = envelope as FactoryEvent;
    let workOrder = row.workOrder;
    if (event.type === "work_item.created" || event.type === "work_item.classified") {
      const created = event.type === "work_item.created";
      const id = created ? event.payload.workItem.id : event.payload.workItemId;
      const order = { ...own(workOrder, id) };
      const stamp = { id: event.id, hlc: event.hlc };
      if (created) {
        order.created = stamp;
        if (event.payload.workItem.class !== undefined)
          order.classStamp ??= { source: "intake", ...stamp };
      } else if (event.payload.class !== undefined) {
        order.classStamp = { source: "classification", ...stamp };
      }
      workOrder = { ...workOrder, [id]: order };
    }
    return { ...facts, workOrder };
  },
} as const;

/** Join distinct physical stream rows (in any order) to produce sorted entries. */
export function entriesFromStreams(
  rows: Iterable<LedgerStreamRow>,
  options: StreamLedgerOptions = {},
): LedgerEntry[] {
  const state = initialLedgerState();
  // Null prototypes keep arbitrary catalog keys safe while collecting the read model.
  state.runs = Object.create(null);
  state.workItems = Object.create(null);
  state.imported = Object.create(null);
  const orders = new Map<string, WorkOrder>();
  const compare = (a: Stamp, b: Stamp) =>
    options.compareEventOrder?.(a.id, b.id) ?? (a.hlc < b.hlc ? -1 : a.hlc > b.hlc ? 1 : 0);
  for (const row of rows) {
    Object.assign(state.runs, row.runs);
    for (const entry of Object.values(row.imported)) {
      const prior = state.imported[entry.id];
      state.imported[entry.id] = prior ? pickEntry(prior, entry) : entry;
    }
    for (const [id, item] of Object.entries(row.workItems)) {
      const prev = state.workItems[id];
      const order = own(row.workOrder, id) ?? {};
      const prior = orders.get(id);
      if (!prev || !prior) {
        state.workItems[id] = item;
        orders.set(id, order);
        continue;
      }
      const latest =
        order.created && (!prior.created || compare(order.created, prior.created) > 0)
          ? item
          : prev;
      // Explicit classification wins. With intake alone, the first supplied class sticks.
      const takeClass = preferClass(order.classStamp, prior.classStamp, compare);
      const source = takeClass ? item : prev;
      const next: WorkItemFacts = {
        ...latest,
        events: prev.events + item.events,
        updatedMs: Math.max(prev.updatedMs, item.updatedMs),
      };
      if (source.class !== undefined) next.class = source.class;
      state.workItems[id] = next;
      const created = (latest === item ? order : prior).created;
      const classStamp = (takeClass ? order : prior).classStamp;
      orders.set(id, {
        ...(created === undefined ? {} : { created }),
        ...(classStamp === undefined ? {} : { classStamp }),
      });
    }
  }
  return entriesOf(state, options);
}
