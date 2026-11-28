/**
 * The team policy view and the budgets route's snapshot for `factory up` (P2-48 wiring P2-40a
 * and P2-47; ADR-0019 §2, §6).
 *
 * - `teamPolicyView`: the engine's `teamPolicy.view` over P2-47's `teamPolicy` projection row.
 * - `budgetSnapshot`: what `wave4.budgets` serves, read now: the engine's budget book,
 *   factory.yaml's `budgets` for each repository this factory serves, the directory's groups with
 *   budgets (a team's), and the team policy's `budgets`. The server turns it into windows with the
 *   same arithmetic admission uses.
 */
import type { Budgets, Group, TeamPolicyResponse } from "@agentrail/contracts";
import type { BudgetSnapshot } from "@agentrail/server";
import type { CompiledFactory, TeamPolicyView, WorkflowEngine } from "@agentrail/workflow";

/** The `teamPolicy` row of P2-47's policy domain as a `TeamPolicyView`; undefined before one. */
export function teamPolicyView(
  views: Readonly<Record<string, unknown>>,
): TeamPolicyView | undefined {
  const row = views.teamPolicy as TeamPolicyResponse | null | undefined;
  if (!row || typeof row.version !== "number") return undefined;
  return {
    version: row.version,
    ...(row.digest === undefined ? {} : { digest: row.digest }),
    ...(row.policy === undefined ? {} : { policy: row.policy }),
  };
}

/** factory.yaml's `budgets`, as the workflows were compiled with them. */
export function factoryBudgets(factory: CompiledFactory): Budgets | undefined {
  return factory.workflows.find((w) => w.budgets !== undefined)?.budgets;
}

export async function budgetSnapshot(input: {
  engine: Pick<WorkflowEngine, "budgetBook" | "teamPolicy" | "core">;
  budgets: Budgets | undefined;
  /** The repositories this factory serves ("owner/name"). */
  repos: readonly string[];
  /** A team's coordinator: groups and the team policy's budgets. */
  team: boolean;
}): Promise<BudgetSnapshot> {
  const book = await input.engine.budgetBook();
  const repositories = input.budgets
    ? input.repos.length > 0
      ? input.repos.map((repo) => ({ repo, budgets: input.budgets as Budgets }))
      : [{ budgets: input.budgets }]
    : [];
  if (!input.team) return { book, repositories, groups: [] };
  const views = (await input.engine.core.projections("directory")) as Record<string, unknown>;
  const directory = views.directory as { groups?: Group[] } | null | undefined;
  const groups = (directory?.groups ?? []).filter((g) => g.budgets !== undefined);
  const team = (await input.engine.teamPolicy())?.policy?.spec.budgets;
  return { book, repositories, groups, ...(team === undefined ? {} : { team }) };
}
