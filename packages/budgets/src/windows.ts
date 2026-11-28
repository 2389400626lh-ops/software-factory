/**
 * The spend windows as admission sees them now (ADR-0019 §6, P2-40a), for the budgets route
 * (`TEAM_API_ROUTES.budgets`, P2-47): every window with a limit, today's and this month's, with
 * what is spent and held in it. The same scopes, order and arithmetic as `admit`, over the same
 * budget book (`WorkflowEngine.budgetBook()`), so what the route shows is what the next
 * admission checks.
 */
import type { Budgets, BudgetWindowView, Group, TeamBudgets } from "@agentrail/contracts";
import type { BudgetReservation, SpendDelta } from "@agentrail/workflow";
import { scopeChecks } from "./admission.ts";
import { utcDayWindow, utcMonthWindow } from "./spend.ts";

export type BudgetWindowsInput = {
  /** The repository the coordinator serves ("owner/name"), for its workflow and factory windows. */
  repo?: string;
  /** Its factory.yaml `budgets`: each `workflows` entry and the repository's own limits. */
  factory?: Budgets;
  /** Every directory group with budgets (`Group.budgets`). */
  groups: Group[];
  /** The team policy's `budgets`. */
  team?: TeamBudgets;
  /** The book's spend this month and its open reservations. */
  spend: readonly SpendDelta[];
  reservations: readonly BudgetReservation[];
  now: number;
};

const MICROS = 1_000_000;
const micros = (usd: number) => Math.round((Number.isNaN(usd) || usd < 0 ? 0 : usd) * MICROS);

/** Every window with a limit, workflow windows first, then groups, factory and team. */
export function budgetWindows(input: BudgetWindowsInput): BudgetWindowView[] {
  const windows = { daily: utcDayWindow(input.now), monthly: utcMonthWindow(input.now) };
  const checks = [
    ...Object.keys(input.factory?.workflows ?? {})
      .sort()
      .flatMap((workflow) =>
        scopeChecks({
          workflow,
          ...(input.repo === undefined ? {} : { repo: input.repo }),
          ...(input.factory === undefined ? {} : { factory: input.factory }),
          groups: [],
          spend: [],
          reservations: [],
          now: input.now,
        }).filter((c) => c.scope.kind === "workflow"),
      ),
    ...scopeChecks({
      workflow: "",
      ...(input.repo === undefined ? {} : { repo: input.repo }),
      ...(input.factory === undefined ? {} : { factory: input.factory }),
      groups: input.groups,
      ...(input.team === undefined ? {} : { team: input.team }),
      spend: [],
      reservations: [],
      now: input.now,
    }).filter((c) => c.scope.kind !== "workflow"),
  ];
  const out: BudgetWindowView[] = [];
  for (const check of checks) {
    const holding = input.reservations.filter((r) => check.covers(r));
    const held = holding.map((r) => Math.max(micros(r.usd) - micros(r.spentUsd), 0));
    const reservedMicros = held.reduce((a, b) => a + b, 0);
    for (const name of ["daily", "monthly"] as const) {
      const limit = check.limits[name];
      if (limit === undefined) continue;
      const window = windows[name];
      let spent = 0;
      for (const d of input.spend)
        if (d.at >= window.start && d.at < window.end && check.covers(d)) spent += micros(d.usd);
      out.push({
        scope: check.scope,
        window: name,
        from: new Date(window.start).toISOString(),
        to: new Date(window.end).toISOString(),
        limitUsd: Number.isFinite(limit) ? limit : 0,
        spentUsd: spent / MICROS,
        reservedUsd: reservedMicros / MICROS,
        holders: held.filter((h) => h > 0).length,
      });
    }
  }
  return out;
}
