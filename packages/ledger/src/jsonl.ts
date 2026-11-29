/**
 * JSONL export and import. One entry per line, keys sorted, lines sorted by entry id, ending in a
 * newline: the same entries always give the same bytes. This is how a GitHub Action run hands its
 * ledger records to a laptop.
 */

import {
  type LedgerEntry,
  type ValidationIssue,
  validate,
  validateRef,
} from "@agentrail/contracts";
import { entryIdFor } from "./entries.ts";
import { canonicalJson, compareEntries, conflicts, mergeEntries, sortById } from "./merge.ts";

/**
 * True when an entry's id is the one derived from its run id. Import merges by entry id, so an
 * entry carrying another run's id (a stale exporter, a hand edit) would replace an unrelated
 * entry or duplicate its own run (P1-R1a LED-01).
 */
export const hasDerivedId = (entry: Pick<LedgerEntry, "id" | "runId">): boolean =>
  entry.id === entryIdFor(entry.runId);

/** Serializes entries. Entries sharing an id are merged first, so the file has one line per id. */
export function exportJsonl(entries: readonly LedgerEntry[]): string {
  const merged = mergeEntries(entries);
  return merged.map((entry) => `${canonicalJson(entry)}\n`).join("");
}

export type ParseProblem = {
  /** 1-based line number. */
  readonly line: number;
  readonly message: string;
  readonly issues?: readonly ValidationIssue[];
};

export type ParseResult = {
  readonly entries: LedgerEntry[];
  readonly problems: ParseProblem[];
};

/** Parses a JSONL file. Blank lines are skipped; a bad line is reported and skipped, never fatal. */
export function parseJsonl(text: string): ParseResult {
  const entries: LedgerEntry[] = [];
  const problems: ParseProblem[] = [];
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = index + 1;
    if (raw.trim() === "") {
      return;
    }
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch (error) {
      problems.push({ line, message: `not JSON: ${(error as Error).message}` });
      return;
    }
    // The Action export carries its verified commit across jobs. Keep the store's
    // LedgerEntry representation independent of this optional transport field.
    if (value && typeof value === "object" && "verifiedHeadSha" in value) {
      const { verifiedHeadSha, ...row } = value;
      if (
        !("verifyOnly" in row && row.verifyOnly === true) ||
        !validateRef("common.schema.json#/$defs/GitSha", verifiedHeadSha).ok
      ) {
        problems.push({ line, message: "Invalid verifiedHeadSha on Action ledger entry" });
        return;
      }
      value = row;
    }
    const result = validate("LedgerEntry", value);
    if (!result.ok) {
      problems.push({ line, message: "not a valid LedgerEntry", issues: result.errors });
      return;
    }
    if (!hasDerivedId(result.value)) {
      problems.push({
        line,
        message: `entry id ${result.value.id} does not belong to run ${result.value.runId} (expected ${entryIdFor(result.value.runId)})`,
      });
      return;
    }
    entries.push(result.value);
  });
  return { entries, problems };
}

export type ImportConflict = {
  readonly id: string;
  readonly version: number;
  /** Which side won: the entry already in the ledger, or the incoming one. */
  readonly kept: "current" | "incoming";
};

export type ImportReport = {
  /** Ids new to the ledger. */
  readonly added: string[];
  /** Ids whose entry the incoming one replaced, with both versions. */
  readonly replaced: { id: string; from: number; to: number }[];
  /** Ids where the ledger already had this entry or a later one. */
  readonly unchanged: string[];
  /**
   * Same id and version, different content: resolved by the total order (README, "Import"), and
   * listed here so a person can look. Includes conflicts inside the incoming set itself.
   */
  readonly conflicts: ImportConflict[];
  /** Incoming entries whose id is not the one derived from their run id; never imported. */
  readonly rejected: { id: string; runId: string }[];
};

export type ImportPlan = {
  /** The ledger after the import, sorted by id. */
  readonly entries: LedgerEntry[];
  /**
   * The incoming entries that changed the ledger, sorted by id. Append one
   * `ledger.entry_imported` event for each (`importFacts`); nothing else needs recording.
   */
  readonly changed: LedgerEntry[];
  readonly report: ImportReport;
};

/**
 * Plans importing `incoming` into a ledger that holds `current`. Pure and idempotent: planning the
 * result again changes nothing, and the order of `incoming` does not matter.
 */
export function planImport(
  current: readonly LedgerEntry[],
  incoming: readonly LedgerEntry[],
): ImportPlan {
  const conflictList: ImportConflict[] = [];
  const rejected: { id: string; runId: string }[] = [];
  const winners = new Map<string, LedgerEntry>();
  for (const entry of incoming) {
    if (!hasDerivedId(entry)) {
      rejected.push({ id: entry.id, runId: entry.runId });
      continue;
    }
    const seen = winners.get(entry.id);
    if (!seen) {
      winners.set(entry.id, entry);
      continue;
    }
    if (conflicts(seen, entry)) {
      conflictList.push({ id: entry.id, version: entry.version, kept: "incoming" });
    }
    winners.set(entry.id, compareEntries(seen, entry) >= 0 ? seen : entry);
  }

  const byId = new Map(mergeEntries(current).map((entry) => [entry.id, entry]));
  const added: string[] = [];
  const replaced: { id: string; from: number; to: number }[] = [];
  const unchanged: string[] = [];
  const changed: LedgerEntry[] = [];
  for (const entry of sortById([...winners.values()])) {
    const existing = byId.get(entry.id);
    if (!existing) {
      added.push(entry.id);
      changed.push(entry);
      byId.set(entry.id, entry);
      continue;
    }
    const order = compareEntries(entry, existing);
    if (conflicts(existing, entry)) {
      conflictList.push({
        id: entry.id,
        version: entry.version,
        kept: order > 0 ? "incoming" : "current",
      });
    }
    if (order > 0) {
      replaced.push({ id: entry.id, from: existing.version, to: entry.version });
      changed.push(entry);
      byId.set(entry.id, entry);
    } else {
      unchanged.push(entry.id);
    }
  }
  conflictList.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return {
    entries: sortById([...byId.values()]),
    changed,
    report: { added, replaced, unchanged, conflicts: conflictList, rejected },
  };
}

/** The `ledger.entry_imported` facts to append for an import plan's changed entries. */
export function importFacts(
  changed: readonly LedgerEntry[],
  file?: { readonly name?: string; readonly digest?: string },
): {
  type: "ledger.entry_imported";
  typeVersion: 1;
  payload: { entry: LedgerEntry; file?: string; fileDigest?: string };
}[] {
  return changed.map((entry) => ({
    type: "ledger.entry_imported",
    typeVersion: 1,
    payload: {
      entry,
      ...(file?.name === undefined ? {} : { file: file.name }),
      ...(file?.digest === undefined ? {} : { fileDigest: file.digest }),
    },
  }));
}
