/**
 * The budgets route's windows are `@agentrail/budgets`' (P2-49): the server adapts `factory up`'s
 * snapshot and keeps no arithmetic of its own, so what the route shows is what admission checks.
 */
import type { Budgets, Group } from "@agentrail/contracts";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { budgetWindows as admissionWindows, admit } from "../../budgets/src/index.ts";
import { utcMonthWindow } from "../../budgets/src/spend.ts";
import type { BudgetReservation, SpendDelta } from "../../workflow/src/contract.ts";
import { type BudgetSnapshot, budgetWindows } from "../src/budget-windows.ts";

const NOW = Date.parse("2026-11-27T12:00:00.000Z");
const DAY = 86_400_000;

const usd = fc.integer({ min: 0, max: 5_000 }).map((c) => c / 100);
const workflow = fc.constantFrom("build", "docs");
const repo = fc.constantFrom("acme/app", "acme/web");
const groups = fc.subarray(["app", "web"]);
const spendItem = fc.record({
  runId: fc.constantFrom("r_a", "r_b", "r_c"),
  workflow,
  repo,
  groups,
  usd,
  // From the start of last month to tomorrow: some fall outside each window.
  at: fc.integer({ min: NOW - 40 * DAY, max: NOW + DAY }),
}) as fc.Arbitrary<SpendDelta>;
const reservation = fc
  .record({ runId: fc.constantFrom("r_a", "r_b"), workflow, repo, groups, usd, spentUsd: usd })
  .map((r) => r as unknown as BudgetReservation);
const limit = fc.option(fc.record({ max_cost_usd: usd }), { nil: undefined });
const budgets: fc.Arbitrary<Budgets> = fc
  .record({ daily: limit, monthly: limit, build: fc.record({ daily: limit, monthly: limit }) })
  .map(({ daily, monthly, build }) => ({
    ...(daily ? { daily } : {}),
    ...(monthly ? { monthly } : {}),
    workflows: {
      build: {
        ...(build.daily ? { daily: build.daily } : {}),
        ...(build.monthly ? { monthly: build.monthly } : {}),
      },
    },
  }));

/** A book like the engine's: `spend` gives a window's deltas, `reservations` the open ones. */
const book = (spend: SpendDelta[], reservations: BudgetReservation[]) => ({
  spend: (w: { start: number; end: number }) =>
    spend.filter((d) => d.at >= w.start && d.at < w.end),
  reservations: () => reservations,
});

describe("the budgets route's windows (P2-49)", () => {
  it("are @agentrail/budgets' for one repository, whatever the book holds", () => {
    fc.assert(
      fc.property(
        fc.array(spendItem, { maxLength: 12 }),
        fc.array(reservation, { maxLength: 4 }),
        budgets,
        (spend, reservations, factory) => {
          const snapshot: BudgetSnapshot = {
            book: book(spend, reservations) as BudgetSnapshot["book"],
            repositories: [{ repo: "acme/app", budgets: factory }],
            groups: [{ id: "app", budgets: { daily: { maxCostUsd: 3 } } }],
            team: { monthly: { max_cost_usd: 40 } },
          };
          const month = utcMonthWindow(NOW);
          expect(budgetWindows(snapshot, NOW).windows).toEqual(
            admissionWindows({
              repo: "acme/app",
              factory,
              groups: snapshot.groups as Group[],
              team: { monthly: { max_cost_usd: 40 } },
              spend: spend.filter((d) => d.at >= month.start && d.at < month.end),
              reservations,
              now: NOW,
            }),
          );
        },
      ),
    );
  });

  it("show a window full exactly when admission refuses a run in it", () => {
    const spend = [
      { runId: "r_a", workflow: "build", repo: "acme/app", groups: ["app"], usd: 2.5, at: NOW - 1 },
    ] as SpendDelta[];
    const snapshot: BudgetSnapshot = {
      book: book(spend, []) as BudgetSnapshot["book"],
      repositories: [{ repo: "acme/app", budgets: { daily: { max_cost_usd: 3 } } }],
      groups: [],
    };
    const factory = budgetWindows(snapshot, NOW).windows.find((w) => w.scope.kind === "factory");
    expect(factory).toMatchObject({ window: "daily", limitUsd: 3, spentUsd: 2.5 });
    const refused = admit({
      workflow: "build",
      repo: "acme/app",
      factory: { daily: { max_cost_usd: 3 } },
      groups: [],
      spend,
      reservations: [],
      now: NOW,
      expectedUsd: 1,
    } as never);
    expect(refused).toMatchObject({ ok: false, scope: { kind: "factory" }, window: "daily" });
  });

  it("list the shared groups' and team's windows once across repositories, each repository's own", () => {
    const snapshot: BudgetSnapshot = {
      book: book([], []) as BudgetSnapshot["book"],
      repositories: [
        { repo: "acme/app", budgets: { daily: { max_cost_usd: 3 } } },
        { repo: "acme/web", budgets: { daily: { max_cost_usd: 4 } } },
      ],
      groups: [{ id: "app", budgets: { daily: { maxCostUsd: 1 } } }],
      team: { daily: { max_cost_usd: 9 } },
    };
    expect(budgetWindows(snapshot, NOW).windows.map((w) => [w.scope.kind, w.limitUsd])).toEqual([
      ["group", 1],
      ["factory", 3],
      ["team", 9],
      ["factory", 4],
    ]);
  });
});
