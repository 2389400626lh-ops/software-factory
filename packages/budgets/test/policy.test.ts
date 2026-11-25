import type { Limits, Usage } from "@agentrail/contracts";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { budgetPolicy } from "../src/index.ts";

describe("budgetPolicy", () => {
  const policy = budgetPolicy();
  const t0 = Date.parse("2026-11-24T10:00:00.000Z");

  describe("status boundaries and fields", () => {
    it("handles empty spend and no limits", () => {
      const status = policy.status({}, [], t0, t0 + 120_000);
      expect(status).toEqual({ spentUsd: 0, elapsedMs: 120_000 });
      expect(status.exceeded).toBeUndefined();
      expect(policy.remaining({}, status)).toEqual({});
    });

    it("is exact on the max_cost_usd boundary", () => {
      const limits: Limits = { max_cost_usd: 2.5 };

      const below = policy.status(limits, [{ costUsd: 1.25 }, { costUsd: 1.24 }], t0, t0 + 1000);
      expect(below).toEqual({ spentUsd: 2.49, limitUsd: 2.5, elapsedMs: 1000 });
      expect(below.exceeded).toBeUndefined();
      expect(policy.remaining(limits, below).maxCostUsd).toBeCloseTo(0.01, 10);

      const exact = policy.status(limits, [{ costUsd: 1.25 }, { costUsd: 1.25 }], t0, t0 + 1000);
      expect(exact).toEqual({
        spentUsd: 2.5,
        limitUsd: 2.5,
        elapsedMs: 1000,
        exceeded: "cost",
      });
      expect(policy.remaining(limits, exact)).toEqual({ maxCostUsd: 0 });

      const over = policy.status(limits, [{ costUsd: 3.0 }], t0, t0 + 1000);
      expect(over.exceeded).toBe("cost");
      expect(policy.remaining(limits, over)).toEqual({ maxCostUsd: 0 });
    });

    it("is exact on the max_minutes boundary", () => {
      const limits: Limits = { max_minutes: 30 };
      const limitMs = 30 * 60_000;

      const below = policy.status(limits, [], t0, t0 + limitMs - 1);
      expect(below).toEqual({ spentUsd: 0, elapsedMs: limitMs - 1, limitMs });
      expect(below.exceeded).toBeUndefined();
      expect(policy.remaining(limits, below).maxMinutes).toBeCloseTo(1 / 60_000, 10);

      const exact = policy.status(limits, [], t0, t0 + limitMs);
      expect(exact).toEqual({
        spentUsd: 0,
        elapsedMs: limitMs,
        limitMs,
        exceeded: "time",
      });
      expect(policy.remaining(limits, exact)).toEqual({ maxMinutes: 0 });

      const over = policy.status(limits, [], t0, t0 + limitMs + 60_000);
      expect(over.exceeded).toBe("time");
      expect(policy.remaining(limits, over)).toEqual({ maxMinutes: 0 });
    });

    it("is exact on the max_hours boundary including fractional hours", () => {
      const limits: Limits = { max_hours: 1.5 };
      const limitMs = 90 * 60_000;

      const mid = policy.status(limits, [], t0, t0 + 30 * 60_000);
      expect(mid).toEqual({ spentUsd: 0, elapsedMs: 30 * 60_000, limitMs });
      expect(policy.remaining(limits, mid)).toEqual({ maxMinutes: 60 });

      const exact = policy.status(limits, [], t0, t0 + limitMs);
      expect(exact.exceeded).toBe("time");
      expect(policy.remaining(limits, exact)).toEqual({ maxMinutes: 0 });
    });

    it("takes the stricter limit when both max_minutes and max_hours are set", () => {
      const limits: Limits = { max_minutes: 45, max_hours: 2 };
      const status = policy.status(limits, [], t0, t0 + 45 * 60_000);
      expect(status.limitMs).toBe(45 * 60_000);
      expect(status.exceeded).toBe("time");
      expect(policy.remaining(limits, status)).toEqual({ maxMinutes: 0 });
    });

    it("reports cost when both cost and time limits are reached simultaneously", () => {
      const limits: Limits = { max_cost_usd: 5, max_minutes: 10 };
      const status = policy.status(limits, [{ costUsd: 5 }], t0, t0 + 10 * 60_000);
      expect(status.exceeded).toBe("cost");
      expect(policy.remaining(limits, status)).toEqual({ maxCostUsd: 0, maxMinutes: 0 });
    });

    it("caps remaining by a tighter per-stage limit when status already carries run limits", () => {
      const runLimits: Limits = { max_cost_usd: 10, max_minutes: 60 };
      const runStatus = policy.status(runLimits, [{ costUsd: 6 }], t0, t0 + 20 * 60_000);
      // Run has $4 and 40m left; stage caps at $2 and 15m.
      expect(policy.remaining({ max_cost_usd: 2, max_minutes: 15 }, runStatus)).toEqual({
        maxCostUsd: 2,
        maxMinutes: 15,
      });
      // Stage cap looser than remaining run budget: run remaining wins.
      expect(policy.remaining({ max_cost_usd: 8, max_minutes: 50 }, runStatus)).toEqual({
        maxCostUsd: 4,
        maxMinutes: 40,
      });
    });

    it("supports remaining when status has no limit fields set", () => {
      const rem = policy.remaining(
        { max_cost_usd: 10, max_minutes: 20 },
        { spentUsd: 3.5, elapsedMs: 5 * 60_000 },
      );
      expect(rem).toEqual({ maxCostUsd: 6.5, maxMinutes: 15 });
    });

    it("clamps clock skew and sanitizes negative or non-finite inputs", () => {
      const skewed = policy.status(
        { max_cost_usd: 5, max_minutes: 10 },
        [
          { costUsd: -2 },
          { costUsd: Number.NaN },
          { costUsd: Number.POSITIVE_INFINITY },
          { costUsd: 1.5 },
        ],
        t0,
        t0 - 5000,
      );
      expect(skewed).toEqual({
        spentUsd: 1.5,
        limitUsd: 5,
        elapsedMs: 0,
        limitMs: 600_000,
      });
      expect(policy.remaining({ max_cost_usd: 5, max_minutes: 10 }, skewed)).toEqual({
        maxCostUsd: 3.5,
        maxMinutes: 10,
      });
    });
  });

  describe("property tests", () => {
    const finDouble = fc.double({ min: 0, max: 10_000, noNaN: true, noDefaultInfinity: true });
    const usageArb: fc.Arbitrary<Usage> = fc.record({ costUsd: finDouble });
    const limitsArb: fc.Arbitrary<Limits> = fc
      .record({
        max_cost_usd: fc.option(finDouble, { nil: undefined }),
        max_minutes: fc.option(fc.integer({ min: 1, max: 10_000 }), { nil: undefined }),
        max_hours: fc.option(
          fc.double({ min: 0.01, max: 500, noNaN: true, noDefaultInfinity: true }),
          { nil: undefined },
        ),
      })
      .map(
        (r): Limits => ({
          ...(r.max_cost_usd === undefined ? {} : { max_cost_usd: r.max_cost_usd }),
          ...(r.max_minutes === undefined ? {} : { max_minutes: r.max_minutes }),
          ...(r.max_hours === undefined ? {} : { max_hours: r.max_hours }),
        }),
      );

    it("more spend never increases remaining cost", () => {
      fc.assert(
        fc.property(
          limitsArb,
          fc.array(usageArb, { maxLength: 10 }),
          fc.array(usageArb, { minLength: 1, maxLength: 5 }),
          fc.integer({ min: 0, max: 1_000_000_000 }),
          (limits, baseSpent, extraSpent, elapsedMs) => {
            const before = policy.status(limits, baseSpent, t0, t0 + elapsedMs);
            const after = policy.status(limits, [...baseSpent, ...extraSpent], t0, t0 + elapsedMs);

            expect(after.spentUsd).toBeGreaterThanOrEqual(before.spentUsd);

            const remBefore = policy.remaining(limits, before);
            const remAfter = policy.remaining(limits, after);
            if (remBefore.maxCostUsd !== undefined && remAfter.maxCostUsd !== undefined) {
              expect(remAfter.maxCostUsd).toBeLessThanOrEqual(remBefore.maxCostUsd);
              expect(remAfter.maxCostUsd).toBeGreaterThanOrEqual(0);
              expect(Number.isFinite(remAfter.maxCostUsd)).toBe(true);
            }
          },
        ),
      );
    });

    it("more elapsed time never increases remaining minutes", () => {
      fc.assert(
        fc.property(
          limitsArb,
          fc.array(usageArb, { maxLength: 5 }),
          fc.integer({ min: 0, max: 100_000_000 }),
          fc.integer({ min: 0, max: 100_000_000 }),
          (limits, spent, dt1, dtExtra) => {
            const earlier = policy.status(limits, spent, t0, t0 + dt1);
            const later = policy.status(limits, spent, t0, t0 + dt1 + dtExtra);

            const remEarlier = policy.remaining(limits, earlier);
            const remLater = policy.remaining(limits, later);
            if (remEarlier.maxMinutes !== undefined && remLater.maxMinutes !== undefined) {
              expect(remLater.maxMinutes).toBeLessThanOrEqual(remEarlier.maxMinutes);
              expect(remLater.maxMinutes).toBeGreaterThanOrEqual(0);
              expect(Number.isFinite(remLater.maxMinutes)).toBe(true);
            }
          },
        ),
      );
    });

    it("always produces finite non-negative status and exact boundary flags", () => {
      fc.assert(
        fc.property(
          limitsArb,
          fc.array(usageArb, { maxLength: 10 }),
          fc.integer({ min: -100_000, max: 1_000_000_000 }),
          (limits, spent, deltaMs) => {
            const status = policy.status(limits, spent, t0, t0 + deltaMs);
            expect(Number.isFinite(status.spentUsd)).toBe(true);
            expect(status.spentUsd).toBeGreaterThanOrEqual(0);
            expect(Number.isFinite(status.elapsedMs)).toBe(true);
            expect(status.elapsedMs).toBeGreaterThanOrEqual(0);

            if (status.limitUsd !== undefined && status.spentUsd >= status.limitUsd) {
              expect(status.exceeded).toBe("cost");
            } else if (status.limitMs !== undefined && status.elapsedMs >= status.limitMs) {
              expect(status.exceeded).toBe("time");
            } else {
              expect(status.exceeded).toBeUndefined();
            }
          },
        ),
      );
    });
  });
});
