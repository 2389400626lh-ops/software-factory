/**
 * Guarded bulk approve (docs/architecture-plan.md §5.10): only rows from the same template,
 * low tier, with every gate passing. Each row must also be one the person could approve alone.
 */
import { exclusionFor } from "./approval.ts";
import type { ExclusionRule, Principal, RunSummary } from "./types.ts";

export type BulkRow = Pick<
  RunSummary,
  "id" | "template" | "risk" | "state" | "gates" | "requesterId" | "startedById" | "lastPusherId"
> & { eligibleApproverIds?: readonly string[] };

export type BulkCheck =
  | { ok: true; ids: string[] }
  | { ok: false; reasons: string[]; rowProblems: Record<string, string[]> };

/** Every gate passed: none failing, none pending, and no advisory findings to read first. */
export const allGatesPass = (g: BulkRow["gates"]): boolean =>
  g.total > 0 && g.passed === g.total && g.failing === 0 && g.advisoryFindings === 0;

const DEFAULT_EXCLUDE: ExclusionRule[] = ["requester", "run_starter", "agent", "last_pusher"];

export function checkBulkApprove(
  rows: readonly BulkRow[],
  user: Pick<Principal, "id" | "kind">,
): BulkCheck {
  const reasons: string[] = [];
  const rowProblems: Record<string, string[]> = {};
  const flag = (id: string, problem: string) => {
    rowProblems[id] ??= [];
    rowProblems[id].push(problem);
  };

  if (rows.length === 0) return { ok: false, reasons: ["Select at least one run"], rowProblems };

  const templates = new Set(rows.map((r) => `${r.template.name}@v${r.template.version}`));
  if (templates.size > 1) {
    reasons.push(`Rows come from ${templates.size} templates; bulk approve needs one template`);
  }

  for (const r of rows) {
    if (r.state !== "awaiting_approval") flag(r.id, "not waiting for approval");
    if (r.risk !== "low") flag(r.id, `${r.risk} risk; only low risk can be bulk approved`);
    if (!allGatesPass(r.gates)) {
      flag(
        r.id,
        r.gates.advisoryFindings > 0 && r.gates.failing === 0
          ? "has advisory findings to read"
          : `gates ${r.gates.passed}/${r.gates.total}`,
      );
    }
    const excluded = exclusionFor(user, r, { exclude: DEFAULT_EXCLUDE });
    if (excluded !== null) flag(r.id, `you are the ${excluded.replace("_", " ")}`);
    else if (r.eligibleApproverIds !== undefined && !r.eligibleApproverIds.includes(user.id)) {
      flag(r.id, "you aren't an approver");
    }
  }

  const bad = Object.keys(rowProblems).length;
  if (bad > 0) reasons.push(`${bad} of ${rows.length} selected can't be bulk approved`);
  if (reasons.length > 0) return { ok: false, reasons, rowProblems };
  return { ok: true, ids: rows.map((r) => r.id) };
}
