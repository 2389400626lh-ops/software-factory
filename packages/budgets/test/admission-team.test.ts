import type { BudgetAdmissionInput, SpendDelta } from "@agentrail/workflow";
import { describe, expect, it } from "vitest";
import { admit, sameScope } from "../src/index.ts";

/**
 * Wave 4 (ADR-0019 §6, P2-40a): the team-wide scope, checked last over every run on the
 * coordinator, and the windows an over-budget retry admits a run past.
 */
const NOON = Date.parse("2026-11-25T12:00:00.000Z");
const delta = (
  id: string,
  usd: number,
  repo: string,
  workflow = "dev.issue-to-pr",
): SpendDelta => ({
  id,
  runId: `r_${id}`,
  workflow,
  repo,
  groups: [],
  usd,
  at: NOON - 3_600_000,
});

const base: BudgetAdmissionInput = {
  workflow: "dev.issue-to-pr",
  repo: "acme/web",
  groups: [],
  spend: [],
  reservations: [],
  expectedUsd: 5,
  now: NOON,
};

describe("the team scope", () => {
  it("counts every run's spend, whatever its repository or workflow", () => {
    const input: BudgetAdmissionInput = {
      ...base,
      team: { daily: { max_cost_usd: 20 } },
      spend: [delta("a", 8, "acme/api"), delta("b", 8, "other/repo", "docs.fix")],
    };
    expect(admit(input)).toMatchObject({
      ok: false,
      scope: { kind: "team" },
      window: "daily",
      limitUsd: 20,
      spentUsd: 16,
    });
    expect(admit({ ...input, expectedUsd: 4 })).toEqual({
      ok: true,
      reservation: { usd: 4, scopes: [{ kind: "team" }] },
    });
  });

  it("counts every open reservation", () => {
    const input: BudgetAdmissionInput = {
      ...base,
      team: { monthly: { max_cost_usd: 10 } },
      reservations: [
        {
          runId: "r_other",
          workflow: "docs.fix",
          repo: "other/repo",
          groups: [],
          usd: 7,
          spentUsd: 1,
          at: NOON,
        },
      ],
    };
    expect(admit(input)).toMatchObject({
      ok: false,
      scope: { kind: "team" },
      window: "monthly",
      reservedUsd: 6,
    });
  });

  it("is checked after the workflow, group and repository scopes", () => {
    const full: BudgetAdmissionInput = {
      ...base,
      factory: { daily: { max_cost_usd: 1 } },
      team: { daily: { max_cost_usd: 1 } },
    };
    expect(admit(full)).toMatchObject({ ok: false, scope: { kind: "factory" } });
    const { factory: _factory, ...teamOnly } = full;
    expect(admit(teamOnly)).toMatchObject({ ok: false, scope: { kind: "team" } });
  });

  it("is absent without a team budget", () => {
    expect(admit({ ...base, team: {} })).toEqual({ ok: true, reservation: { usd: 5, scopes: [] } });
    expect(admit(base)).toEqual({ ok: true, reservation: { usd: 5, scopes: [] } });
  });
});

describe("an over-budget retry's windows", () => {
  const twoWindows: BudgetAdmissionInput = {
    ...base,
    groups: [
      {
        id: "platform",
        members: [],
        repos: ["acme/*"],
        budgets: { daily: { maxCostUsd: 4 }, monthly: { maxCostUsd: 4 } },
      },
    ],
  };

  it("admits past exactly the overridden window, and the next window still refuses", () => {
    expect(admit(twoWindows)).toMatchObject({ ok: false, window: "daily" });
    const pastDaily = admit({
      ...twoWindows,
      overridden: [{ scope: { kind: "group", id: "platform" }, window: "daily" }],
    });
    expect(pastDaily).toMatchObject({
      ok: false,
      scope: { kind: "group", id: "platform" },
      window: "monthly",
    });
    const pastBoth = admit({
      ...twoWindows,
      overridden: [
        { scope: { kind: "group", id: "platform" }, window: "daily" },
        { scope: { kind: "group", id: "platform" }, window: "monthly" },
      ],
    });
    // The run still reserves against the scope it was admitted past.
    expect(pastBoth).toEqual({
      ok: true,
      reservation: { usd: 5, scopes: [{ kind: "group", id: "platform" }] },
    });
  });

  it("doesn't carry an override to another scope with the same window", () => {
    const input: BudgetAdmissionInput = {
      ...twoWindows,
      team: { daily: { max_cost_usd: 1 } },
      overridden: [
        { scope: { kind: "group", id: "platform" }, window: "daily" },
        { scope: { kind: "group", id: "platform" }, window: "monthly" },
        { scope: { kind: "group", id: "another" }, window: "daily" },
      ],
    };
    expect(admit(input)).toMatchObject({ ok: false, scope: { kind: "team" }, window: "daily" });
  });

  it("compares scopes by kind and name", () => {
    expect(sameScope({ kind: "team" }, { kind: "team" })).toBe(true);
    expect(sameScope({ kind: "factory" }, { kind: "team" })).toBe(false);
    expect(sameScope({ kind: "group", id: "a" }, { kind: "group", id: "b" })).toBe(false);
    expect(sameScope({ kind: "workflow", name: "w" }, { kind: "workflow", name: "w" })).toBe(true);
  });
});
