/**
 * The budgets route's windows (`TEAM_API_ROUTES.budgets`, P2-47): what `factory up` reads in one
 * go (`BudgetSnapshot`: the budget book and the configured limits), shown through
 * `@agentrail/budgets`' `budgetWindows` (P2-49). That is built on the same scope checks as
 * admission (`scopeChecks`, `admit`), so the route lists the windows the next admission checks,
 * in the order it checks them, with the same arithmetic. This file only adapts the snapshot.
 *
 * A snapshot may name several repositories: each gets its workflow and factory windows; the
 * groups' and the team's windows, which every repository shares, are listed once.
 */
import type {
  Budgets,
  BudgetsResponse,
  BudgetWindowView,
  Group,
  TeamBudgets,
} from "@agentrail/contracts";
import { utcMonthWindow } from "../../budgets/src/spend.ts";
import { budgetWindows as windowsOf } from "../../budgets/src/windows.ts";
import type { BudgetBook } from "../../workflow/src/contract.ts";

/** A single consistent read of the book and the configured windows. */
export type BudgetSnapshot = {
  book: BudgetBook;
  repositories: readonly { repo?: string; budgets: Budgets }[];
  groups: readonly Pick<Group, "id" | "budgets">[];
  team?: TeamBudgets;
};

export function budgetWindows(snapshot: BudgetSnapshot, now: number): BudgetsResponse {
  const { book } = snapshot;
  // This month's spend covers today's: `budgetWindows` reads each window's own part of it.
  const spend = book.spend(utcMonthWindow(now));
  const reservations = book.reservations();
  const repositories = snapshot.repositories.length > 0 ? snapshot.repositories : [{}];
  const windows: BudgetWindowView[] = [];
  repositories.forEach((r: { repo?: string; budgets?: Budgets }, i) => {
    const shared = i === 0;
    windows.push(
      ...windowsOf({
        ...(r.repo === undefined ? {} : { repo: r.repo }),
        ...(r.budgets === undefined ? {} : { factory: r.budgets }),
        groups: shared ? (snapshot.groups as Group[]) : [],
        ...(shared && snapshot.team !== undefined ? { team: snapshot.team } : {}),
        spend,
        reservations,
        now,
      }),
    );
  });
  return { at: new Date(now).toISOString(), windows };
}
