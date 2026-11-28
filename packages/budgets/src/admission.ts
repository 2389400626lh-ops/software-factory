/**
 * `BudgetPolicy.admit` (P2-08): whether a run may start under its spend windows.
 *
 * Three kinds of scope, checked in this order, each daily then monthly:
 *
 * 1. the workflow: the repository's factory.yaml `budgets.workflows[name]`, over that repository's
 *    runs of the workflow;
 * 2. each group owning the repository, its `budgets`, over the runs of every repository the group
 *    owns (a delta counts for the groups it was recorded with);
 * 3. the repository's factory.yaml `budgets.daily` / `budgets.monthly`;
 * 4. Wave 4 (ADR-0019): the pinned team policy's `budgets`, over every run on the coordinator
 *    (`{ kind: "team" }`, last).
 *
 * A window holds its spend deltas in the window (`[start, end)`, UTC) plus what every open
 * reservation still holds: `max(usd - spentUsd, 0)` for each reservation in the scope, whatever
 * day it was admitted, since the run is still open. A run starts when `held + expectedUsd` is not
 * over the limit (`>`): a run may fill a window to its limit exactly, and a run expecting nothing
 * may start at the limit. (`status` counts a run's own limit as reached at `>=`; admission refuses
 * only a start that would go over.)
 *
 * The check adds and compares whole micro-dollars (millionths of a US dollar), not floating-point
 * dollars, so a run that fills a window exactly fits: $0.10 spent plus $0.20 expected is not over
 * a $0.30 limit. Each amount (a delta, a reservation's estimate and spend, the expected cost, the
 * limit) is rounded to the nearest micro-dollar once, before any sum (`toMicros`).
 *
 * An over-budget retry (ADR-0019 §6) names the windows a person admitted the run past
 * (`overridden`): each is skipped for that one window only. The reservation still counts the
 * scope (it holds against the overridden window too, so the next run sees it), and every other
 * window is checked as usual.
 *
 * Pure. The engine makes it atomic (P2-40): it runs inside the transaction that starts the run,
 * and records what `admit` returns with `openReservation`.
 */

import type {
  BudgetAdmission,
  BudgetAdmissionInput,
  BudgetReservation,
  BudgetScope,
  SpendDelta,
} from "@agentrail/workflow";
import { type UtcWindow, utcDayWindow, utcMonthWindow } from "./spend.ts";

type WindowName = "daily" | "monthly";

/** One scope to check: its limits, and which deltas and reservations it covers. */
export type ScopeCheck = {
  scope: BudgetScope;
  limits: Record<WindowName, number | undefined>;
  covers(item: { repo?: string; workflow: string; groups: readonly string[] }): boolean;
};

/**
 * Admission fails closed: NaN and negative amounts count as 0, and an infinite amount stays
 * infinite, so it is over any limit. (`nonNegUsd` in spend.ts drops infinite recorded costs, as
 * `policy.ts` does; an amount asked for here is never dropped.)
 */
function atLeastZero(value: number): number {
  return Number.isNaN(value) || value < 0 ? 0 : value;
}

/**
 * A limit as the check uses it. A limit that is not a number of at least 0 is kept as NaN, which
 * refuses every run in its window: the schema allows only positive limits, so an unreadable one
 * must not admit anything.
 */
function limitValue(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  return Number.isNaN(value) || value < 0 ? Number.NaN : value;
}

/** One millionth of a US dollar: the unit admission adds and compares in. */
const MICROS_PER_USD = 1_000_000;

/**
 * Dollars as whole micro-dollars, rounded to the nearest (half away from zero for the amounts
 * here, which are at least 0). Infinity stays Infinity and NaN stays NaN.
 */
function toMicros(usd: number): number {
  return Math.round(usd * MICROS_PER_USD);
}

const fromMicros = (micros: number): number => micros / MICROS_PER_USD;

function hasOwnKey<T extends object>(record: T | undefined, key: string): boolean {
  return record !== undefined && Object.hasOwn(record, key);
}

/** The scopes to check, in order: workflow, each group in the order given, factory, team. */
export function scopeChecks(input: BudgetAdmissionInput): ScopeCheck[] {
  const checks: ScopeCheck[] = [];
  const workflowBudget = hasOwnKey(input.factory?.workflows, input.workflow)
    ? input.factory?.workflows?.[input.workflow]
    : undefined;
  checks.push({
    scope: { kind: "workflow", name: input.workflow },
    limits: {
      daily: limitValue(workflowBudget?.daily?.max_cost_usd),
      monthly: limitValue(workflowBudget?.monthly?.max_cost_usd),
    },
    covers: (item) => item.workflow === input.workflow && item.repo === input.repo,
  });

  for (const group of input.groups) {
    checks.push({
      scope: { kind: "group", id: group.id },
      limits: {
        daily: limitValue(group.budgets?.daily?.maxCostUsd),
        monthly: limitValue(group.budgets?.monthly?.maxCostUsd),
      },
      covers: (item) => item.groups.includes(group.id),
    });
  }

  checks.push({
    scope: { kind: "factory" },
    limits: {
      daily: limitValue(input.factory?.daily?.max_cost_usd),
      monthly: limitValue(input.factory?.monthly?.max_cost_usd),
    },
    covers: (item) => item.repo === input.repo,
  });

  if (input.team !== undefined)
    checks.push({
      scope: { kind: "team" },
      limits: {
        daily: limitValue(input.team.daily?.max_cost_usd),
        monthly: limitValue(input.team.monthly?.max_cost_usd),
      },
      covers: () => true,
    });
  return checks;
}

/** Whether two scopes name the same window owner. */
export function sameScope(a: BudgetScope, b: BudgetScope): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "workflow") return a.name === (b as { name: string }).name;
  if (a.kind === "group") return a.id === (b as { id: string }).id;
  return true;
}

function overriddenWindow(input: BudgetAdmissionInput, scope: BudgetScope, window: WindowName) {
  return (input.overridden ?? []).some((o) => o.window === window && sameScope(o.scope, scope));
}

/**
 * What a reservation holds against a window, in micro-dollars: its estimate less what the run has
 * spent since.
 */
function heldMicros(reservation: BudgetReservation): number {
  return atLeastZero(
    toMicros(atLeastZero(reservation.usd)) - toMicros(atLeastZero(reservation.spentUsd)),
  );
}

/** The deltas in `window` that `covers` admits, summed, in micro-dollars. */
function spentMicrosIn(
  spend: readonly SpendDelta[],
  covers: ScopeCheck["covers"],
  window: UtcWindow,
) {
  let total = 0;
  for (const delta of spend) {
    if (delta.at < window.start || delta.at >= window.end) continue;
    if (!covers(delta)) continue;
    total += toMicros(atLeastZero(delta.usd));
  }
  return total;
}

/**
 * Admits or refuses a run starting at `input.now`. Returns the first window (scope order, then
 * daily before monthly) the run would take over its limit, or the reservation to record.
 *
 * The reservation's `scopes` are the scopes with a limit for this run, not its membership: the
 * groups its hold and spend count under are `input.groups`, every group owning the repository,
 * limited or not, which the caller records beside it (`budget.reserved.groups`, P2-R1b 4) and
 * `openReservation` keeps. A group without a limit now may gain one while the run is open.
 */
export function admit(input: BudgetAdmissionInput): BudgetAdmission {
  const expectedUsd = atLeastZero(input.expectedUsd ?? 0);
  const expectedMicros = toMicros(expectedUsd);
  const windows: Record<WindowName, UtcWindow> = {
    daily: utcDayWindow(input.now),
    monthly: utcMonthWindow(input.now),
  };
  const checks = scopeChecks(input);

  for (const check of checks) {
    let reservedMicros = 0;
    for (const reservation of input.reservations) {
      if (check.covers(reservation)) reservedMicros += heldMicros(reservation);
    }

    for (const name of ["daily", "monthly"] as const) {
      const limitUsd = check.limits[name];
      if (limitUsd === undefined) continue;
      if (overriddenWindow(input, check.scope, name)) continue;
      const spentMicros = spentMicrosIn(input.spend, check.covers, windows[name]);
      if (
        Number.isNaN(limitUsd) ||
        spentMicros + reservedMicros + expectedMicros > toMicros(limitUsd)
      ) {
        return {
          ok: false,
          scope: check.scope,
          window: name,
          limitUsd,
          spentUsd: fromMicros(spentMicros),
          reservedUsd: fromMicros(reservedMicros),
        };
      }
    }
  }

  const scopes = checks
    .filter((check) => check.limits.daily !== undefined || check.limits.monthly !== undefined)
    .map((check) => check.scope);
  return { ok: true, reservation: { usd: expectedUsd, scopes } };
}

/** The run that an admission starts. */
export type RunStart = {
  runId: string;
  workflow: string;
  repo?: string;
  groups: readonly string[];
  /** When it was admitted (ms since the epoch). */
  at: number;
};

/**
 * The reservation an admitted run records. It holds the admission's `usd` until its spend
 * reaches it, and is removed with `release` when the run ends.
 */
export function openReservation(
  run: RunStart,
  admission: Extract<BudgetAdmission, { ok: true }>,
): BudgetReservation {
  return {
    runId: run.runId,
    workflow: run.workflow,
    ...(run.repo === undefined ? {} : { repo: run.repo }),
    groups: [...run.groups],
    usd: admission.reservation.usd,
    spentUsd: 0,
    at: run.at,
  };
}

/**
 * Adds each delta to its run's reservation (`spentUsd`). Pass each delta once: the reservation
 * keeps no ids. Deltas of runs with no open reservation change nothing.
 */
export function recordSpend(
  reservations: readonly BudgetReservation[],
  deltas: readonly SpendDelta[],
): BudgetReservation[] {
  const spentByRun = new Map<string, number>();
  for (const delta of deltas) {
    spentByRun.set(delta.runId, (spentByRun.get(delta.runId) ?? 0) + delta.usd);
  }
  return reservations.map((reservation) => {
    const added = spentByRun.get(reservation.runId);
    return added === undefined
      ? reservation
      : { ...reservation, spentUsd: reservation.spentUsd + atLeastZero(added) };
  });
}

/** Removes a finished run's reservation: it holds nothing once the run ends. */
export function release(
  reservations: readonly BudgetReservation[],
  runId: string,
): BudgetReservation[] {
  return reservations.filter((reservation) => reservation.runId !== runId);
}
