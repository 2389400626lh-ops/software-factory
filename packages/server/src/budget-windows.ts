import type { BudgetsResponse, BudgetWindowView, SpendScope } from "@agentrail/contracts";
import { utcDayWindow, utcMonthWindow } from "../../budgets/src/spend.ts";
import type { BudgetBook, SpendDelta } from "../../workflow/src/contract.ts";

/** A configured limit. Factory and workflow limits belong to one repository. */
export type BudgetLimit = Pick<BudgetWindowView, "scope" | "limitUsd" | "window"> & {
  repo?: string;
};
export type BudgetSnapshot = { book: BudgetBook; limits: readonly BudgetLimit[] };

function covers(
  scope: SpendScope,
  repo: string | undefined,
  item: Pick<SpendDelta, "repo" | "groups" | "workflow">,
) {
  switch (scope.kind) {
    case "workflow":
      return repo === item.repo && scope.name === item.workflow;
    case "factory":
      return repo === item.repo;
    case "group":
      return item.groups.includes(scope.id);
    case "team":
      return true;
  }
}
const micros = (n: number) => Math.round(Math.max(0, n) * 1_000_000);
export function budgetWindows({ book, limits }: BudgetSnapshot, now: number): BudgetsResponse {
  const bounds = { daily: utcDayWindow(now), monthly: utcMonthWindow(now) };
  const spend = { daily: book.spend(bounds.daily), monthly: book.spend(bounds.monthly) };
  const reservations = book.reservations();
  const windows = limits.map(({ scope, repo, window, limitUsd }) => {
    const { start, end } = bounds[window];
    const spent = spend[window].reduce(
      (sum, d) => sum + (covers(scope, repo, d) ? micros(d.usd) : 0),
      0,
    );
    let holders = 0,
      held = 0;
    for (const r of reservations) {
      if (!covers(scope, repo, r)) continue;
      const remaining = micros(r.usd) - micros(r.spentUsd);
      if (remaining > 0) {
        holders++;
        held += remaining;
      }
    }
    return {
      scope,
      window,
      limitUsd,
      from: new Date(start).toISOString(),
      to: new Date(end).toISOString(),
      spentUsd: spent / 1_000_000,
      reservedUsd: held / 1_000_000,
      holders,
    };
  });
  return { at: new Date(now).toISOString(), windows };
}
