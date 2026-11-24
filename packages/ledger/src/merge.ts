/**
 * Merging entries that share an id. The rule is a total order on entries; the merge keeps the
 * greatest. A maximum under a total order is commutative, associative and idempotent, so any
 * number of overlapping files, imported in any order, any number of times, gives one result.
 */

import type { LedgerEntry } from "@agentrail/contracts";

/** JSON with object keys sorted at every level: one spelling per value. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeys);
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const child = (value as Record<string, unknown>)[key];
      if (child !== undefined) {
        Object.defineProperty(out, key, {
          value: sortKeys(child),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
    return out;
  }
  return value;
}

/** 0 while pending; 1 once decided; 2 once reverted, which can only follow an acceptance. */
export function finality(entry: LedgerEntry): number {
  const value = entry.outcome.value;
  return value === "pending" ? 0 : value === "reverted" ? 2 : 1;
}

/**
 * Orders two entries with the same id: more final outcome first, then higher version, then later
 * `updatedAt`, then the canonical JSON text, so that two different entries never tie.
 * Returns a negative number when `a` loses, positive when `a` wins, 0 when they are identical.
 */
export function compareEntries(a: LedgerEntry, b: LedgerEntry): number {
  return (
    finality(a) - finality(b) ||
    a.version - b.version ||
    Date.parse(a.updatedAt) - Date.parse(b.updatedAt) ||
    compareText(canonicalJson(a), canonicalJson(b))
  );
}

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The entry that wins under `compareEntries`. */
export function pickEntry(a: LedgerEntry, b: LedgerEntry): LedgerEntry {
  return compareEntries(a, b) >= 0 ? a : b;
}

/** True when the two entries share an id and version but differ: a real conflict to report. */
export function conflicts(a: LedgerEntry, b: LedgerEntry): boolean {
  return a.version === b.version && canonicalJson(a) !== canonicalJson(b);
}

/** One entry per id, the winner of each, sorted by id. */
export function mergeEntries(...lists: ReadonlyArray<readonly LedgerEntry[]>): LedgerEntry[] {
  const byId = new Map<string, LedgerEntry>();
  for (const list of lists) {
    for (const entry of list) {
      const current = byId.get(entry.id);
      byId.set(entry.id, current ? pickEntry(current, entry) : entry);
    }
  }
  return sortById([...byId.values()]);
}

export function sortById(entries: LedgerEntry[]): LedgerEntry[] {
  return entries.sort((a, b) => compareText(a.id, b.id));
}
