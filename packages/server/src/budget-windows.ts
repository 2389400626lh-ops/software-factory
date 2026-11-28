import type {
  Budgets,
  BudgetsResponse,
  BudgetWindowView,
  Group,
  SpendScope,
  TeamBudgets,
} from "@agentrail/contracts";
import { utcDayWindow, utcMonthWindow } from "../../budgets/src/spend.ts";
import type { BudgetBook, SpendDelta } from "../../workflow/src/contract.ts";

/** A configured limit. Factory and workflow limits belong to one repository. */
type BudgetLimit = Pick<BudgetWindowView, "scope" | "limitUsd" | "window"> & {
  repo?: string;
};
/** A single consistent read of the book and the configured windows. */
export type BudgetSnapshot = {
  book: BudgetBook;
  repositories: readonly { repo?: string; budgets: Budgets }[];
  groups: readonly Pick<Group, "id" | "budgets">[];
  team?: TeamBudgets;
};

function configuredLimits({ repositories, groups, team }: BudgetSnapshot): BudgetLimit[] {
  const limits: BudgetLimit[] = [];
  function add(scope: SpendScope, daily?: number, monthly?: number, repo?: string) {
    for (const window of ["daily", "monthly"] as const) {
      const limitUsd = window === "daily" ? daily : monthly;
      if (limitUsd !== undefined)
        limits.push({ scope, window, limitUsd, ...(repo !== undefined && { repo }) });
    }
  }
  for (const { repo, budgets } of repositories) {
    for (const [name, workflow] of Object.entries(budgets.workflows ?? {}))
      add(
        { kind: "workflow", name },
        workflow.daily?.max_cost_usd,
        workflow.monthly?.max_cost_usd,
        repo,
      );
    add({ kind: "factory" }, budgets.daily?.max_cost_usd, budgets.monthly?.max_cost_usd, repo);
  }
  for (const { id, budgets } of groups)
    add({ kind: "group", id }, budgets?.daily?.maxCostUsd, budgets?.monthly?.maxCostUsd);
  add({ kind: "team" }, team?.daily?.max_cost_usd, team?.monthly?.max_cost_usd);
  return limits;
}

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
export function budgetWindows(snapshot: BudgetSnapshot, now: number): BudgetsResponse {
  const { book } = snapshot;
  const limits = configuredLimits(snapshot);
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
