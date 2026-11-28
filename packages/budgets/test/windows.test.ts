import type { BudgetReservation, SpendDelta } from "@agentrail/workflow";
import { describe, expect, it } from "vitest";
import { admit, budgetWindows } from "../src/index.ts";

/**
 * The spend windows the budgets route shows (P2-40a for P2-47's `TEAM_API_ROUTES.budgets`):
 * every window with a limit, with the same arithmetic as admission.
 */
const NOON = Date.parse("2026-11-25T12:00:00.000Z");
const delta = (usd: number, extra: Partial<SpendDelta> = {}): SpendDelta => ({
  id: `d${usd}`,
  runId: "r_done",
  workflow: "dev.issue-to-pr",
  repo: "acme/web",
  groups: ["platform"],
  usd,
  at: NOON - 3_600_000,
  ...extra,
});
const open: BudgetReservation = {
  runId: "r_open",
  workflow: "dev.issue-to-pr",
  repo: "acme/web",
  groups: ["platform"],
  usd: 5,
  spentUsd: 1.5,
  at: NOON,
};

describe("budgetWindows", () => {
  const input = {
    repo: "acme/web",
    factory: {
      daily: { max_cost_usd: 30 },
      workflows: { "dev.issue-to-pr": { monthly: { max_cost_usd: 100 } } },
    },
    groups: [
      { id: "platform", members: [], repos: ["acme/*"], budgets: { daily: { maxCostUsd: 20 } } },
    ],
    team: { monthly: { max_cost_usd: 500 } },
    spend: [delta(2), delta(4, { id: "other", repo: "other/repo", groups: [] })],
    reservations: [open],
    now: NOON,
  };

  it("lists every window with a limit, in admission's order, with what is spent and held", () => {
    expect(budgetWindows(input)).toEqual([
      {
        scope: { kind: "workflow", name: "dev.issue-to-pr" },
        window: "monthly",
        from: "2026-11-01T00:00:00.000Z",
        to: "2026-12-01T00:00:00.000Z",
        limitUsd: 100,
        spentUsd: 2,
        reservedUsd: 3.5,
        holders: 1,
      },
      {
        scope: { kind: "group", id: "platform" },
        window: "daily",
        from: "2026-11-25T00:00:00.000Z",
        to: "2026-11-26T00:00:00.000Z",
        limitUsd: 20,
        spentUsd: 2,
        reservedUsd: 3.5,
        holders: 1,
      },
      {
        scope: { kind: "factory" },
        window: "daily",
        from: "2026-11-25T00:00:00.000Z",
        to: "2026-11-26T00:00:00.000Z",
        limitUsd: 30,
        spentUsd: 2,
        reservedUsd: 3.5,
        holders: 1,
      },
      {
        scope: { kind: "team" },
        window: "monthly",
        from: "2026-11-01T00:00:00.000Z",
        to: "2026-12-01T00:00:00.000Z",
        limitUsd: 500,
        spentUsd: 6,
        reservedUsd: 3.5,
        holders: 1,
      },
    ]);
  });

  it("agrees with admission on what a window holds", () => {
    const refused = admit({
      workflow: "dev.issue-to-pr",
      repo: "acme/web",
      groups: input.groups,
      spend: input.spend,
      reservations: input.reservations,
      expectedUsd: 15,
      now: NOON,
    });
    const group = budgetWindows(input).find((w) => w.scope.kind === "group");
    expect(refused).toMatchObject({
      ok: false,
      spentUsd: group?.spentUsd,
      reservedUsd: group?.reservedUsd,
    });
  });

  it("is empty with no limits", () => {
    expect(budgetWindows({ groups: [], spend: [], reservations: [], now: NOON })).toEqual([]);
  });
});
