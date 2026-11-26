import type { Group } from "@agentrail/contracts";
import type {
  BudgetAdmission,
  BudgetAdmissionInput,
  BudgetReservation,
  SpendDelta,
} from "@agentrail/workflow";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  admit,
  budgetPolicy,
  openReservation,
  type RunStart,
  recordSpend,
  release,
} from "../src/index.ts";

const WORKFLOW = "dev.issue-to-pr";
const REPO = "acme/infra";
const iso = (value: string) => Date.parse(value);

/** A spend delta in `WORKFLOW` on `REPO`, unless the test says otherwise. */
const spend = (
  id: string,
  usd: number,
  at: string,
  extra: Partial<Pick<SpendDelta, "repo" | "workflow" | "groups" | "runId">> = {},
): SpendDelta => ({
  id,
  runId: extra.runId ?? "r_done",
  workflow: extra.workflow ?? WORKFLOW,
  repo: extra.repo ?? REPO,
  groups: extra.groups ?? [],
  usd,
  at: iso(at),
});

const group = (id: string, budgets: Group["budgets"]): Group => ({
  id,
  members: [],
  repos: ["acme/*"],
  ...(budgets === undefined ? {} : { budgets }),
});

const NOON = "2026-11-25T12:00:00.000Z";

/** A run starting at noon UTC on 25 Nov 2026 under a 10 USD daily workflow limit. */
const base: BudgetAdmissionInput = {
  workflow: WORKFLOW,
  repo: REPO,
  factory: { workflows: { [WORKFLOW]: { daily: { max_cost_usd: 10 } } } },
  groups: [],
  spend: [],
  reservations: [],
  expectedUsd: 5,
  now: iso(NOON),
};

const okOf = (result: BudgetAdmission) => {
  if (!result.ok) throw new Error(`expected admission, refused by ${result.window}`);
  return result;
};

describe("BudgetPolicy.admit", () => {
  it("is part of the standard policy", () => {
    expect(budgetPolicy().admit).toBe(admit);
  });

  describe("UTC day and month boundaries", () => {
    it("counts only spend inside the UTC day: a delta at 23:59:59.999 belongs to yesterday", () => {
      const input = {
        ...base,
        spend: [spend("e1", 9.5, "2026-11-24T23:59:59.999Z")],
        expectedUsd: 5,
      };
      expect(okOf(admit(input)).reservation).toEqual({
        usd: 5,
        scopes: [{ kind: "workflow", name: WORKFLOW }],
      });
    });

    it("counts a delta at 00:00:00.000 in the new day, and refuses on it", () => {
      const result = admit({
        ...base,
        now: iso("2026-11-25T00:00:00.000Z"),
        spend: [spend("e2", 6, "2026-11-25T00:00:00.000Z")],
      });
      expect(result).toEqual({
        ok: false,
        scope: { kind: "workflow", name: WORKFLOW },
        window: "daily",
        limitUsd: 10,
        spentUsd: 6,
        reservedUsd: 0,
      });
    });

    it("excludes a delta at the end of the day, which is the next day's", () => {
      const result = admit({
        ...base,
        now: iso("2026-11-25T23:30:00.000Z"),
        spend: [spend("e3", 8, "2026-11-26T00:00:00.000Z")],
        expectedUsd: 5,
      });
      expect(okOf(result).ok).toBe(true);
    });

    it("counts a monthly window per calendar month, so 30 Nov does not carry into 1 Dec", () => {
      const monthly = {
        ...base,
        factory: { monthly: { max_cost_usd: 10 } },
        expectedUsd: 5,
      } satisfies BudgetAdmissionInput;

      const lastOfNovember = admit({
        ...monthly,
        now: iso("2026-11-30T23:59:59.999Z"),
        spend: [spend("m1", 9, "2026-11-30T12:00:00.000Z")],
      });
      expect(lastOfNovember).toMatchObject({
        ok: false,
        window: "monthly",
        spentUsd: 9,
      });

      const firstOfDecember = admit({
        ...monthly,
        now: iso("2026-12-01T00:00:00.000Z"),
        spend: [spend("m2", 9, "2026-11-30T23:59:59.999Z")],
      });
      expect(okOf(firstOfDecember).ok).toBe(true);
    });

    it("rolls the monthly window over the year end", () => {
      const result = admit({
        ...base,
        factory: { monthly: { max_cost_usd: 10 } },
        now: iso("2027-01-01T00:00:00.000Z"),
        spend: [spend("y1", 9, "2026-12-31T23:00:00.000Z")],
      });
      expect(okOf(result).ok).toBe(true);
    });
  });

  describe("a run that crosses midnight", () => {
    // Admitted at 22:00 UTC on 24 Nov with a 10 USD estimate. It has spent 4 before midnight and
    // 3 after it, so at 00:30 on 25 Nov it still holds 10 - 7 = 3 of its reservation.
    const crossing = {
      runId: "r_cross",
      workflow: WORKFLOW,
      repo: REPO,
      groups: [],
      usd: 10,
      spentUsd: 7,
      at: iso("2026-11-24T22:00:00.000Z"),
    } satisfies BudgetReservation;
    const spentBefore = spend("c1", 4, "2026-11-24T22:30:00.000Z", { runId: "r_cross" });
    const spentAfter = spend("c2", 3, "2026-11-25T00:10:00.000Z", { runId: "r_cross" });
    const atHalfPastMidnight = {
      ...base,
      now: iso("2026-11-25T00:30:00.000Z"),
      spend: [spentBefore, spentAfter],
      reservations: [crossing],
    } satisfies BudgetAdmissionInput;

    it("counts yesterday's part of the run against yesterday only", () => {
      const result = admit({ ...atHalfPastMidnight, expectedUsd: 0 });
      // Today's spend is 3; the reservation holds 3 more; the 4 spent yesterday is not counted.
      expect(okOf(result).ok).toBe(true);
      const refused = admit({ ...atHalfPastMidnight, expectedUsd: 4.01 });
      expect(refused).toEqual({
        ok: false,
        scope: { kind: "workflow", name: WORKFLOW },
        window: "daily",
        limitUsd: 10,
        spentUsd: 3,
        reservedUsd: 3,
      });
    });

    it("admits a run that fits exactly beside the crossing run's remaining hold", () => {
      expect(okOf(admit({ ...atHalfPastMidnight, expectedUsd: 4 })).reservation.usd).toBe(4);
    });

    it("keeps the crossing run's remaining hold in the monthly window too", () => {
      const result = admit({
        ...atHalfPastMidnight,
        factory: { monthly: { max_cost_usd: 12 } },
        expectedUsd: 3,
      });
      // Month to date: 4 + 3 spent, and 3 still held: 7 + 3 + 3 = 13 > 12.
      expect(result).toEqual({
        ok: false,
        scope: { kind: "factory" },
        window: "monthly",
        limitUsd: 12,
        spentUsd: 7,
        reservedUsd: 3,
      });
    });
  });

  describe("two admissions against one remaining limit", () => {
    const runA: RunStart = {
      runId: "r_a",
      workflow: WORKFLOW,
      repo: REPO,
      groups: [],
      at: iso(NOON),
    };

    it("refuses the second, which sees the first's reservation", () => {
      const first = okOf(admit({ ...base, expectedUsd: 6 }));
      const held = openReservation(runA, first);
      expect(held).toEqual({
        runId: "r_a",
        workflow: WORKFLOW,
        repo: REPO,
        groups: [],
        usd: 6,
        spentUsd: 0,
        at: iso(NOON),
      });

      const second = admit({ ...base, expectedUsd: 6, reservations: [held] });
      expect(second).toEqual({
        ok: false,
        scope: { kind: "workflow", name: WORKFLOW },
        window: "daily",
        limitUsd: 10,
        spentUsd: 0,
        reservedUsd: 6,
      });
    });

    it("admits the second when it fits beside the first's reservation", () => {
      const held = openReservation(runA, okOf(admit({ ...base, expectedUsd: 6 })));
      expect(okOf(admit({ ...base, expectedUsd: 4, reservations: [held] })).ok).toBe(true);
    });

    it("sees a reservation shrink as its run spends, not a second hold", () => {
      const held = openReservation(runA, okOf(admit({ ...base, expectedUsd: 6 })));
      const spentTwo = spend("a1", 2, NOON, { runId: "r_a" });
      const reservations = recordSpend([held], [spentTwo]);

      // 2 spent + 4 still held: 6 of 10 is taken, so 4 more fits and 4.01 does not.
      const withSpend = { ...base, spend: [spentTwo], reservations };
      expect(okOf(admit({ ...withSpend, expectedUsd: 4 })).ok).toBe(true);
      expect(admit({ ...withSpend, expectedUsd: 4.01 })).toMatchObject({
        ok: false,
        spentUsd: 2,
        reservedUsd: 4,
      });
    });

    it("releases a finished run's hold, so the next run may start", () => {
      const held = openReservation(runA, okOf(admit({ ...base, expectedUsd: 6 })));
      const blocked = admit({ ...base, expectedUsd: 6, reservations: [held] });
      expect(blocked.ok).toBe(false);

      // The run ends having spent 2 (its usage is still in the windows); it holds nothing now.
      const spentTwo = spend("a2", 2, NOON, { runId: "r_a" });
      const afterRelease = release(recordSpend([held], [spentTwo]), "r_a");
      expect(afterRelease).toEqual([]);
      expect(okOf(admit({ ...base, spend: [spentTwo], expectedUsd: 8 })).ok).toBe(true);
    });

    it("leaves other runs' reservations alone when one is released", () => {
      const other = openReservation(
        { ...runA, runId: "r_b", at: iso(NOON) },
        okOf(admit({ ...base, expectedUsd: 3 })),
      );
      const mine = openReservation(runA, okOf(admit({ ...base, expectedUsd: 6 })));
      expect(release([mine, other], "r_a")).toEqual([other]);
    });
  });

  describe("the scope order", () => {
    const everyWindowFull = {
      ...base,
      factory: {
        daily: { max_cost_usd: 5 },
        workflows: { [WORKFLOW]: { daily: { max_cost_usd: 5 } } },
      },
      groups: [group("platform", { daily: { maxCostUsd: 5 } })],
      spend: [spend("o1", 6, NOON, { groups: ["platform"] })],
      expectedUsd: 1,
    } satisfies BudgetAdmissionInput;

    it("reports the workflow first when every scope would be exceeded", () => {
      expect(admit(everyWindowFull)).toMatchObject({
        scope: { kind: "workflow", name: WORKFLOW },
      });
    });

    it("reports the group before the factory when the workflow has no limit", () => {
      const result = admit({
        ...everyWindowFull,
        factory: { daily: { max_cost_usd: 5 } },
      });
      expect(result).toMatchObject({ scope: { kind: "group", id: "platform" } });
    });

    it("reports the factory when only it would be exceeded", () => {
      const result = admit({
        ...everyWindowFull,
        factory: { daily: { max_cost_usd: 5 } },
        groups: [],
      });
      expect(result).toMatchObject({ scope: { kind: "factory" } });
    });

    it("checks the daily window before the monthly one in the same scope", () => {
      const result = admit({
        ...base,
        factory: { daily: { max_cost_usd: 5 }, monthly: { max_cost_usd: 5 } },
        spend: [spend("d1", 6, NOON)],
      });
      expect(result).toMatchObject({ scope: { kind: "factory" }, window: "daily" });
    });

    it("refuses on the monthly window alone when only it is exceeded", () => {
      const result = admit({
        ...base,
        factory: { daily: { max_cost_usd: 100 }, monthly: { max_cost_usd: 5 } },
        spend: [spend("m3", 6, "2026-11-02T09:00:00.000Z")],
      });
      expect(result).toMatchObject({ window: "monthly", spentUsd: 6 });
    });
  });

  describe("several groups", () => {
    const platform = group("platform", { daily: { maxCostUsd: 10 } });
    const data = group("data", { monthly: { maxCostUsd: 20 } });
    const ownedBoth: BudgetAdmissionInput = {
      workflow: WORKFLOW,
      repo: REPO,
      now: iso(NOON),
      reservations: [],
      groups: [platform, data],
      spend: [
        // A data-only run: counts for data, not for platform.
        spend("g1", 15, "2026-11-03T10:00:00.000Z", { groups: ["data"] }),
        // Another repository the platform group owns: counts for platform.
        spend("g2", 4, NOON, { repo: "acme/other", groups: ["platform"] }),
        // Counts for both groups, once each.
        spend("g3", 1, NOON, { groups: ["platform", "data"] }),
        // A delta with no groups (recorded before the repository had an owner) counts for none.
        spend("g4", 50, NOON, { groups: [] }),
      ],
      expectedUsd: 5,
    };

    it("admits a run that fits in every group it belongs to", () => {
      expect(okOf(admit({ ...ownedBoth, expectedUsd: 4 })).reservation.scopes).toEqual([
        { kind: "group", id: "platform" },
        { kind: "group", id: "data" },
      ]);
    });

    it("refuses a run that is over one group and fits in the other, naming that group", () => {
      // platform: 4 + 1 + 5 = 10, which is not over 10; data: 16 + 5 = 21, over 20.
      expect(admit({ ...ownedBoth, expectedUsd: 5 })).toEqual({
        ok: false,
        scope: { kind: "group", id: "data" },
        window: "monthly",
        limitUsd: 20,
        spentUsd: 16,
        reservedUsd: 0,
      });
    });

    it("counts a group's deltas by the groups they were recorded with", () => {
      // The same run in the data group alone: platform's spend isn't its concern.
      const onlyData = { ...ownedBoth, groups: [data] };
      expect(okOf(admit({ ...onlyData, expectedUsd: 4 })).ok).toBe(true);
    });

    it("gives the group's reservations the same weight as its spend", () => {
      const held: BudgetReservation = {
        runId: "r_other",
        workflow: "docs.refresh",
        repo: "acme/web",
        groups: ["platform"],
        usd: 5,
        spentUsd: 0,
        at: iso(NOON),
      };
      // platform: 4 + 1 spent, 5 held: 10 + 1 more would be over.
      expect(admit({ ...ownedBoth, reservations: [held], expectedUsd: 1 })).toEqual({
        ok: false,
        scope: { kind: "group", id: "platform" },
        window: "daily",
        limitUsd: 10,
        spentUsd: 5,
        reservedUsd: 5,
      });
    });
  });

  describe("expectedUsd", () => {
    it("reserves nothing without an expectation, and lists only the scopes with limits", () => {
      const { expectedUsd: _noEstimate, ...withoutEstimate } = base;
      const result = okOf(admit(withoutEstimate));
      expect(result.reservation).toEqual({
        usd: 0,
        scopes: [{ kind: "workflow", name: WORKFLOW }],
      });
    });

    it("admits a run with nothing expected at exactly the limit, since it takes nothing over", () => {
      expect(okOf(admit({ ...base, expectedUsd: 0, spend: [spend("x1", 10, NOON)] })).ok).toBe(
        true,
      );
    });

    it("admits a run whose estimate reaches the limit exactly, and refuses one a cent over", () => {
      const spent = [spend("x2", 4, NOON)];
      expect(okOf(admit({ ...base, spend: spent, expectedUsd: 6 })).reservation.usd).toBe(6);
      expect(admit({ ...base, spend: spent, expectedUsd: 6.01 })).toMatchObject({
        ok: false,
        spentUsd: 4,
      });
    });

    it("adds in micro-dollars, so an exact decimal fit is not over the limit", () => {
      // In floating point, 0.1 + 0.2 is 0.30000000000000004: over a 0.30 limit.
      const limit = { factory: { workflows: { [WORKFLOW]: { daily: { max_cost_usd: 0.3 } } } } };
      const tenCents = [spend("c1", 0.1, NOON)];
      expect(
        okOf(admit({ ...base, ...limit, spend: tenCents, expectedUsd: 0.2 })).reservation.usd,
      ).toBe(0.2);
      // Three deltas of 0.10 fill the window exactly; a run expecting nothing still starts.
      const thirty = ["c1", "c2", "c3"].map((id) => spend(id, 0.1, NOON));
      expect(admit({ ...base, ...limit, spend: thirty, expectedUsd: 0 }).ok).toBe(true);
      // A reservation's hold counts the same way: 0.25 estimated, 0.15 spent, holds 0.10.
      const reservations: BudgetReservation[] = [
        {
          runId: "r_open",
          workflow: WORKFLOW,
          repo: REPO,
          groups: [],
          usd: 0.25,
          spentUsd: 0.15,
          at: iso(NOON),
        },
      ];
      expect(admit({ ...base, ...limit, reservations, expectedUsd: 0.2 }).ok).toBe(true);
      // Over, not at: one micro-dollar over is refused.
      expect(admit({ ...base, ...limit, spend: tenCents, expectedUsd: 0.200001 })).toMatchObject({
        ok: false,
        window: "daily",
        limitUsd: 0.3,
        spentUsd: 0.1,
        reservedUsd: 0,
      });
    });

    it("counts a NaN or negative estimate as nothing", () => {
      expect(okOf(admit({ ...base, expectedUsd: Number.NaN })).reservation.usd).toBe(0);
      expect(okOf(admit({ ...base, expectedUsd: -3 })).reservation.usd).toBe(0);
    });

    it("refuses an infinite estimate under any limit", () => {
      expect(admit({ ...base, expectedUsd: Number.POSITIVE_INFINITY }).ok).toBe(false);
    });

    it("refuses everything under a limit it can't read, even a run expecting nothing", () => {
      const result = admit({
        ...base,
        factory: { workflows: { [WORKFLOW]: { daily: { max_cost_usd: Number.NaN } } } },
        expectedUsd: 0,
      });
      expect(result).toMatchObject({ ok: false, window: "daily" });
    });

    it("admits anything when no window has a limit", () => {
      const unlimited: BudgetAdmissionInput = {
        workflow: WORKFLOW,
        repo: REPO,
        groups: [],
        spend: [spend("u1", 500, NOON)],
        reservations: [],
        expectedUsd: 1_000,
        now: iso(NOON),
      };
      expect(admit(unlimited)).toEqual({ ok: true, reservation: { usd: 1_000, scopes: [] } });
    });
  });

  describe("properties", () => {
    const DAY0 = iso("2026-11-25T00:00:00.000Z");

    it("more spend never admits what less spend refused", () => {
      const deltaArb = fc.record({
        usd: fc.double({ min: 0, max: 6, noNaN: true }),
        offset: fc.integer({ min: -2 * 86_400_000, max: 2 * 86_400_000 }),
        scope: fc.constantFrom("workflow", "group", "other"),
      });
      fc.assert(
        fc.property(
          fc.array(deltaArb, { maxLength: 8 }),
          fc.double({ min: 0.01, max: 30, noNaN: true }),
          fc.double({ min: 0, max: 12, noNaN: true }),
          fc.double({ min: 0, max: 6, noNaN: true }),
          fc.integer({ min: 0, max: 7 }),
          (deltas, limit, expectedUsd, extra, index) => {
            const toSpend = (item: (typeof deltas)[number], i: number): SpendDelta =>
              spend(`p${i}`, item.usd, new Date(DAY0 + item.offset).toISOString(), {
                workflow: item.scope === "other" ? "docs.refresh" : WORKFLOW,
                groups: item.scope === "group" ? ["platform"] : [],
              });
            const less = deltas.map(toSpend);
            // More spend: one delta grows by `extra`, or a new one is added to an empty list.
            const withMore =
              less.length === 0
                ? [spend("pm", extra, new Date(DAY0 + 60_000).toISOString())]
                : less.map((d, i) =>
                    i === index % less.length ? { ...d, usd: d.usd + extra } : d,
                  );

            const scenario = {
              ...base,
              now: DAY0 + 12 * 3_600_000,
              factory: { workflows: { [WORKFLOW]: { daily: { max_cost_usd: limit } } } },
              groups: [group("platform", { daily: { maxCostUsd: limit } })],
              expectedUsd,
            } satisfies BudgetAdmissionInput;

            const refusedWithLess = !admit({ ...scenario, spend: less }).ok;
            const admittedWithMore = admit({ ...scenario, spend: withMore }).ok;
            // Admitted with more spend implies admitted with less.
            return !(refusedWithLess && admittedWithMore);
          },
        ),
        { numRuns: 300 },
      );
    });

    it("a bigger estimate never admits what a smaller one refused", () => {
      fc.assert(
        fc.property(
          fc.double({ min: 0.01, max: 30, noNaN: true }),
          fc.double({ min: 0, max: 30, noNaN: true }),
          fc.double({ min: 0, max: 10, noNaN: true }),
          fc.double({ min: 0, max: 10, noNaN: true }),
          (limit, spentUsd, small, extra) => {
            const scenario = {
              ...base,
              factory: { workflows: { [WORKFLOW]: { daily: { max_cost_usd: limit } } } },
              spend: [spend("q1", spentUsd, NOON)],
            } satisfies BudgetAdmissionInput;
            const refusedSmall = !admit({ ...scenario, expectedUsd: small }).ok;
            const admittedBig = admit({ ...scenario, expectedUsd: small + extra }).ok;
            return !(refusedSmall && admittedBig);
          },
        ),
        { numRuns: 300 },
      );
    });
  });
});
