import type { LedgerEntry } from "@agentrail/contracts";
import { type Finding, type FindingsWindow, mineFindings } from "@agentrail/ledger";
import { isMetaProposal, proposalKind } from "./proposal.ts";

/** Trusted provenance graph. Each ledger run has a root keyed by runId.
 * Parents include every contributing run, artifact and classified derivative. */
export type Lineage = ReadonlyMap<
  string,
  { classification: "unrestricted" | "restricted"; parents: readonly string[] }
>;
export function eligibleEntries(entries: readonly LedgerEntry[], lineage: Lineage) {
  const safe = new Map<string, boolean>();
  function allowed(id: string): boolean {
    if (safe.has(id)) return safe.get(id) === true;
    safe.set(id, false); // Unknown ancestry and cycles are ineligible.
    const node = lineage.get(id);
    if (
      node?.classification !== "unrestricted" ||
      !Array.isArray(node.parents) ||
      !node.parents.every(allowed)
    )
      return false;
    safe.set(id, true);
    return true;
  }
  return entries.filter((e) => allowed(e.runId));
}

export function mineMetaFindings(
  entries: readonly LedgerEntry[],
  lineage: Lineage,
  window: FindingsWindow,
) {
  return mineFindings(eligibleEntries(entries, lineage), window);
}

export interface Rejection {
  target: string;
  reason: string;
  at: number;
  retryAfter: number;
}
export function rejectProposal(
  target: string,
  reason: string,
  at: number,
  cooldownMs: number,
): Rejection {
  if (
    !proposalKind(target) ||
    !reason.trim() ||
    !Number.isSafeInteger(at) ||
    !Number.isSafeInteger(cooldownMs) ||
    cooldownMs < 1 ||
    !Number.isSafeInteger(at + cooldownMs)
  )
    throw Error("Invalid rejection");
  return { target, reason, at, retryAfter: at + cooldownMs };
}
/** Only the sanitized findings cross the proposer boundary. One rejected target
 * suppresses its future proposals through the independently stored cooldown. */
export function mineProposals(input: {
  entries: readonly LedgerEntry[];
  lineage: Lineage;
  window: FindingsWindow;
  now: number;
  rejections: readonly Rejection[];
  propose: (findings: readonly Finding[]) => unknown;
}) {
  const report = mineMetaFindings(input.entries, input.lineage, input.window);
  const evidence = new Set(report.findings.map((f) => f.id));
  const proposals = input.propose(report.findings);
  if (
    !Number.isSafeInteger(input.now) ||
    !Array.isArray(proposals) ||
    proposals.length > 3 ||
    !proposals.every(isMetaProposal) ||
    new Set(proposals.map((p) => p.target)).size !== proposals.length ||
    !proposals.every((p) => evidence.has(p.findingId))
  )
    return { ok: false as const, error: "invalid-proposal-batch" };
  const cooling = new Set(
    input.rejections
      .filter((r) => !Number.isFinite(r.retryAfter) || r.retryAfter > input.now)
      .map((r) => r.target),
  );
  return { ok: true as const, proposals: proposals.filter((p) => !cooling.has(p.target)), report };
}
