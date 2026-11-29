import { type LedgerEntry, validateRef } from "@agentrail/contracts";

/** The Action-only JSONL row carries the verified commit between separate workflow jobs. */
export type ActionLedgerEntry = LedgerEntry & { verifiedHeadSha?: string };

export function actionLedgerEntry(
  entry: LedgerEntry,
  verifiedHeadSha?: unknown,
): ActionLedgerEntry {
  if (verifiedHeadSha === undefined) return entry;
  const sha = validateRef<string>("common.schema.json#/$defs/GitSha", verifiedHeadSha);
  if (!entry.verifyOnly || !sha.ok) throw Error("Invalid verifiedHeadSha on Action ledger entry");
  return { ...entry, verifiedHeadSha: sha.value };
}
