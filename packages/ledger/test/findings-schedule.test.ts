/**
 * The weekly findings schedule's window and report id (P2-44): a window is the last whole week,
 * Monday to Monday in UTC, and its id names the window, so a retried or repeated run in the same
 * window is the same report.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { completedWeek, findingsReportId, weekStartMs } from "../src/index.ts";

const DAY = 86_400_000;
const WEEK = 7 * DAY;
const utc = (iso: string) => Date.parse(iso);

describe("completedWeek", () => {
  it("is the week before the Monday on or before now, from Monday 00:00 UTC to the next Monday", () => {
    // 2026-11-27 is a Friday; the Monday before it is 2026-11-23.
    expect(completedWeek(utc("2026-11-27T10:00:00.000Z"))).toEqual({
      from: "2026-11-16T00:00:00.000Z",
      to: "2026-11-23T00:00:00.000Z",
    });
  });

  it("at exactly a Monday 00:00 UTC, the week that just ended is complete", () => {
    expect(completedWeek(utc("2026-11-23T00:00:00.000Z"))).toEqual({
      from: "2026-11-16T00:00:00.000Z",
      to: "2026-11-23T00:00:00.000Z",
    });
  });

  it("one millisecond before that Monday, the week before is still the one reported", () => {
    expect(completedWeek(utc("2026-11-23T00:00:00.000Z") - 1)).toEqual({
      from: "2026-11-09T00:00:00.000Z",
      to: "2026-11-16T00:00:00.000Z",
    });
  });

  it("is always seven days long and starts on a Monday", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 4_102_444_800_000 }), (now) => {
        const w = completedWeek(now);
        const from = Date.parse(w.from);
        const to = Date.parse(w.to);
        expect(to - from).toBe(WEEK);
        expect(new Date(from).getUTCDay()).toBe(1);
        expect(new Date(from).getUTCHours()).toBe(0);
        expect(to).toBeLessThanOrEqual(now);
        expect(to + WEEK).toBeGreaterThan(now);
      }),
    );
  });

  it("gives the same window for every instant in the same week", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 4_102_444_800_000 }),
        fc.nat({ max: WEEK - 1 }),
        (now, offset) => {
          const start = weekStartMs(now);
          expect(completedWeek(start + offset)).toEqual(completedWeek(start));
        },
      ),
    );
  });
});

describe("findingsReportId", () => {
  it("names the window by its dates, as the example report does", () => {
    expect(
      findingsReportId({ from: "2026-11-16T00:00:00.000Z", to: "2026-11-23T00:00:00.000Z" }),
    ).toBe("findings_2026-11-16_2026-11-23");
  });

  it("is the same for the same window, and differs between windows", () => {
    const a = completedWeek(utc("2026-11-27T10:00:00.000Z"));
    const b = completedWeek(utc("2026-11-27T23:59:00.000Z"));
    const next = completedWeek(utc("2026-11-30T00:00:00.000Z"));
    expect(findingsReportId(a)).toBe(findingsReportId(b));
    expect(findingsReportId(next)).not.toBe(findingsReportId(a));
  });
});
