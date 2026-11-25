/**
 * Spend against the run's budgets (`RunDetailResponse.limits`, from `run.created.limits`): cost,
 * wall-clock minutes (the engine's time budget counts from the run's creation, waits included)
 * and gate retries. A run whose server sent no limits shows none.
 */
import type { RunDetail } from "./types.ts";

export type LimitState = "ok" | "near" | "over";

export type LimitRow = {
  id: "cost" | "time" | "retries";
  label: string;
  /** "$4.10 of $6.00" */
  text: string;
  /** Spent over the limit, 0 to 1 and beyond */
  ratio: number;
  state: LimitState;
};

/** At or past this share of a limit, a row warns. */
export const NEAR = 0.8;

const stateOf = (ratio: number): LimitState =>
  ratio >= 1 ? "over" : ratio >= NEAR ? "near" : "ok";
const usd = (n: number) => `$${n.toFixed(2)}`;

export function limitRows(
  run: Pick<RunDetail, "limits" | "costUsd" | "wallMinutes" | "gateRetriesUsed">,
): LimitRow[] {
  const l = run.limits;
  if (!l) return [];
  const out: LimitRow[] = [];
  if (l.maxCostUsd !== undefined && l.maxCostUsd > 0) {
    const ratio = run.costUsd / l.maxCostUsd;
    out.push({
      id: "cost",
      label: "Cost",
      text: `${usd(run.costUsd)} of ${usd(l.maxCostUsd)}`,
      ratio,
      state: stateOf(ratio),
    });
  }
  if (l.maxMinutes !== undefined && l.maxMinutes > 0) {
    const ratio = run.wallMinutes / l.maxMinutes;
    out.push({
      id: "time",
      label: "Wall-clock time",
      text: `${run.wallMinutes} of ${l.maxMinutes} min`,
      ratio,
      state: stateOf(ratio),
    });
  }
  if (l.maxGateRetries !== undefined) {
    const used = run.gateRetriesUsed ?? 0;
    const ratio = l.maxGateRetries === 0 ? (used > 0 ? 1 : 0) : used / l.maxGateRetries;
    out.push({
      id: "retries",
      label: "Gate retries",
      text: `${used} of ${l.maxGateRetries} used`,
      ratio,
      // Using the last retry isn't over the limit: one more failure would be
      state:
        used > l.maxGateRetries
          ? "over"
          : used === l.maxGateRetries && used > 0
            ? "near"
            : stateOf(ratio),
    });
  }
  return out;
}

/** The header's one line: cost and time against their limits, when the run has them. */
export function limitsLine(
  run: Pick<RunDetail, "limits" | "costUsd" | "wallMinutes" | "gateRetriesUsed">,
): { text: string; state: LimitState } | undefined {
  const rows = limitRows(run).filter((r) => r.id !== "retries");
  if (rows.length === 0) return undefined;
  const worst = rows.some((r) => r.state === "over")
    ? "over"
    : rows.some((r) => r.state === "near")
      ? "near"
      : "ok";
  return { text: rows.map((r) => r.text).join(" · "), state: worst };
}
