/**
 * Spend windows and admission (ADR-0019 §6) as the screens say them: whose window it is, how full,
 * why a run didn't fit, and who may start it over budget.
 *
 * Pure: no I/O, no React.
 */
import type {
  AccessAction,
  BudgetBlock,
  BudgetWindowView,
  NodeView,
  SpendScope,
} from "@agentrail/contracts";
import { isReplica, may, replicaText, type Viewer } from "./access.ts";
import { MIN_REASON } from "./decisions.ts";

/** Dollars to the cent: a budget's numbers are compared to the cent, so they are shown so. */
export const usd = (n: number) => `$${n.toFixed(2)}`;

/** A spend scope in words: "the group demo/web", "the workflow dev.docs", "the repository". */
export function scopeName(scope: SpendScope, groups?: ReadonlyMap<string, string>): string {
  switch (scope.kind) {
    case "workflow":
      return `the workflow ${scope.name}`;
    case "group": {
      const name = groups?.get(scope.id);
      return name && name !== scope.id
        ? `the group ${name} (${scope.id})`
        : `the group ${scope.id}`;
    }
    case "factory":
      return "the repository";
    case "team":
      return "the team";
  }
}

export const windowName = (w: "daily" | "monthly") => (w === "daily" ? "daily" : "monthly");

/**
 * Who may admit a run past this scope's window (`retry` with `overBudget`): its owner. A group's or
 * the team's window is the admins' (`team_policy.manage`); a workflow's or the repository's own is
 * the maintainers' (`runs.act_any`).
 */
export function scopeOwner(scope: SpendScope): AccessAction {
  return scope.kind === "group" || scope.kind === "team" ? "team_policy.manage" : "runs.act_any";
}

/** Whose move it is, in words. */
export const scopeOwnerText = (scope: SpendScope): string =>
  scopeOwner(scope) === "team_policy.manage" ? "an admin" : "a maintainer";

/** The block's sentence, from its numbers (the server's own sentence is preferred when it sent one). */
export function budgetSentence(b: BudgetBlock, groups?: ReadonlyMap<string, string>): string {
  const name = scopeName(b.scope, groups);
  const Name = name.charAt(0).toUpperCase() + name.slice(1);
  const whose = {
    workflow: "workflow's",
    group: "group's",
    factory: "repository's",
    team: "team's",
  }[b.scope.kind];
  const who = scopeOwner(b.scope) === "team_policy.manage" ? "An admin" : "A maintainer";
  return `${Name}'s ${windowName(b.window)} budget is ${usd(b.limitUsd)}: ${usd(b.spentUsd)} is spent and open runs hold ${usd(b.reservedUsd)}, so this run's estimate of ${usd(b.expectedUsd)} doesn't fit. ${who} can raise the ${whose} budget, or start the run over budget.`;
}

/** What is left in the window before this run, never below zero. */
export const budgetLeft = (b: Pick<BudgetBlock, "limitUsd" | "spentUsd" | "reservedUsd">) =>
  Math.max(0, +(b.limitUsd - b.spentUsd - b.reservedUsd).toFixed(2));

/**
 * May this viewer start the run over budget? The refusing scope's owner only, on a node that takes
 * actions. Solo mode: the owner may do everything.
 */
export function mayStartOverBudget(
  viewer: Viewer,
  node: NodeView | undefined,
  block: Pick<BudgetBlock, "scope">,
): boolean {
  return !isReplica(node) && may(viewer, scopeOwner(block.scope));
}

/** Why the viewer can't start it over budget. */
export function whyNotOverBudget(
  node: NodeView | undefined,
  block: Pick<BudgetBlock, "scope">,
): string {
  if (isReplica(node)) return replicaText(node);
  const who = scopeOwner(block.scope) === "team_policy.manage" ? "an admin" : "a maintainer";
  return `Only ${who} can start a run past ${scopeName(block.scope)}'s budget: it's that window's owner's call`;
}

/** The reason an override must carry, as a waiver's: at least this many characters. */
export const OVER_BUDGET_MIN = MIN_REASON;

export function overBudgetProblem(reason: string): string | undefined {
  const n = reason.trim().length;
  return n >= OVER_BUDGET_MIN
    ? undefined
    : `Say why in at least ${OVER_BUDGET_MIN} characters (${n} so far): it is recorded with the override`;
}

/* ------------------------------------------------------------------ the windows */

export type WindowRow = {
  key: string;
  scope: string;
  window: "daily" | "monthly";
  limitUsd: number;
  spentUsd: number;
  reservedUsd: number;
  leftUsd: number;
  /** Spent and held, as a share of the limit (0..1, may pass 1) */
  used: number;
  state: "ok" | "near" | "full";
  holders: number;
  /** "$588.40 spent · $9.20 held by 3 runs · $2.40 left of $600.00" */
  text: string;
};

/** A window is "near" from this share of its limit on. */
export const NEAR_SHARE = 0.8;

export function windowRow(w: BudgetWindowView, groups?: ReadonlyMap<string, string>): WindowRow {
  const left = budgetLeft(w);
  const used = w.limitUsd > 0 ? (w.spentUsd + w.reservedUsd) / w.limitUsd : 1;
  const holders = `${w.holders} ${w.holders === 1 ? "run" : "runs"}`;
  return {
    key: `${JSON.stringify(w.scope)}:${w.window}:${w.from}`,
    scope: scopeName(w.scope, groups),
    window: w.window,
    limitUsd: w.limitUsd,
    spentUsd: w.spentUsd,
    reservedUsd: w.reservedUsd,
    leftUsd: left,
    used,
    state: left <= 0 ? "full" : used >= NEAR_SHARE ? "near" : "ok",
    holders: w.holders,
    text: `${usd(w.spentUsd)} spent · ${usd(w.reservedUsd)} held by ${holders} · ${usd(left)} left of ${usd(w.limitUsd)}`,
  };
}

/** The windows in admission's order: workflow, group, repository, team; daily before monthly. */
export function windowRows(
  windows: readonly BudgetWindowView[],
  groups?: ReadonlyMap<string, string>,
): WindowRow[] {
  const order: Record<SpendScope["kind"], number> = { workflow: 0, group: 1, factory: 2, team: 3 };
  return [...windows]
    .sort(
      (a, b) =>
        order[a.scope.kind] - order[b.scope.kind] ||
        scopeName(a.scope).localeCompare(scopeName(b.scope)) ||
        (a.window === b.window ? 0 : a.window === "daily" ? -1 : 1),
    )
    .map((w) => windowRow(w, groups));
}
