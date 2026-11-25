import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type Cron, nextDue, parseCron, previousDue } from "../src/cron.ts";

const at = (iso: string) => Date.parse(iso);
const iso = (ms: number | undefined) => (ms === undefined ? undefined : new Date(ms).toISOString());
function cron(expression: string): Cron {
  const parsed = parseCron(expression);
  if (!parsed.ok) throw Error(parsed.error);
  return parsed.value;
}
/** An independent check of one minute against the fields. */
function matches(c: Cron, t: number) {
  const d = new Date(t);
  const day = c.days.has(d.getUTCDate());
  const weekday = c.weekdays.has(d.getUTCDay());
  // A leading star selects AND; its step still restricts the set of matching dates.
  const dayOk = c.eitherDay ? day || weekday : day && weekday;
  return (
    c.minutes.has(d.getUTCMinutes()) &&
    c.hours.has(d.getUTCHours()) &&
    c.months.has(d.getUTCMonth() + 1) &&
    dayOk
  );
}
function dues(expression: string, from: string, count: number) {
  const c = cron(expression);
  const out: (string | undefined)[] = [];
  let t: number | undefined = at(from);
  for (let i = 0; i < count && t !== undefined; i++) {
    t = nextDue(c, t);
    out.push(iso(t));
  }
  return out;
}

describe("parseCron", () => {
  it("reads numbers, ranges, lists, steps, names and macros", () => {
    const c = cron("*/15 9-17/4 1,15 jan-mar MON-fri");
    expect([...c.minutes]).toEqual([0, 15, 30, 45]);
    expect([...c.hours]).toEqual([9, 13, 17]);
    expect([...c.days]).toEqual([1, 15]);
    expect([...c.months]).toEqual([1, 2, 3]);
    expect([...c.weekdays]).toEqual([1, 2, 3, 4, 5]);
    expect([...cron("5/20 * * * *").minutes]).toEqual([5, 25, 45]);
    expect([...cron("0 0 * * 7").weekdays]).toEqual([0]);
    expect([...cron("@weekly").weekdays]).toEqual([0]);
    expect(cron("@hourly").minutes.size).toBe(1);
  });

  it("rejects malformed expressions with the reason", () => {
    const errors = [
      "* * * *",
      "60 * * * *",
      "* 24 * * *",
      "* * 0 * *",
      "* * * 13 *",
      "* * * * 8",
      "*/0 * * * *",
      "5-1 * * * *",
      "a * * * *",
      "1-2-3 * * * *",
      "0 0 30 2 *",
      "@often",
    ].map((e) => {
      const parsed = parseCron(e);
      return parsed.ok ? "ok" : parsed.error;
    });
    expect(errors).toEqual([
      'cron "* * * *" needs five fields (minute hour day month weekday)',
      'cron "60 * * * *": invalid minute "60" (0-59)',
      'cron "* 24 * * *": invalid hour "24" (0-23)',
      'cron "* * 0 * *": invalid day of month "0" (1-31)',
      'cron "* * * 13 *": invalid month "13" (1-12)',
      'cron "* * * * 8": invalid day of week "8" (0-7)',
      'cron "*/0 * * * *": invalid step in minute "*/0"',
      'cron "5-1 * * * *": invalid minute "5-1" (0-59)',
      'cron "a * * * *": invalid minute "a" (0-59)',
      'cron "1-2-3 * * * *": invalid minute "1-2-3"',
      'cron "0 0 30 2 *" is never due',
      'cron "@often" needs five fields (minute hour day month weekday)',
    ]);
  });
});

describe("due times (UTC)", () => {
  it("steps through minutes, hours, days and months", () => {
    expect(dues("*/20 * * * *", "2026-11-25T12:39:30Z", 3)).toEqual([
      "2026-11-25T12:40:00.000Z",
      "2026-11-25T13:00:00.000Z",
      "2026-11-25T13:20:00.000Z",
    ]);
    expect(dues("0 6 * * 1", "2026-11-25T12:00:00Z", 2)).toEqual([
      "2026-11-30T06:00:00.000Z",
      "2026-12-07T06:00:00.000Z",
    ]);
    expect(dues("30 23 31 * *", "2026-11-01T00:00:00Z", 2)).toEqual([
      "2026-12-31T23:30:00.000Z",
      "2027-01-31T23:30:00.000Z",
    ]);
    expect(dues("0 0 29 2 *", "2026-01-01T00:00:00Z", 1)).toEqual(["2028-02-29T00:00:00.000Z"]);
  });

  it("is strictly after the given time", () => {
    expect(dues("0 * * * *", "2026-11-25T12:00:00Z", 1)).toEqual(["2026-11-25T13:00:00.000Z"]);
  });

  it("matches either day field when both are restricted, as Vixie cron does", () => {
    // The 1st of the month or any Friday.
    expect(dues("0 0 1 * fri", "2026-11-25T00:00:00Z", 3)).toEqual([
      "2026-11-27T00:00:00.000Z",
      "2026-12-01T00:00:00.000Z",
      "2026-12-04T00:00:00.000Z",
    ]);
    // A step in the day field still counts as unrestricted.
    expect(dues("0 0 */1 * fri", "2026-11-25T00:00:00Z", 1)).toEqual(["2026-11-27T00:00:00.000Z"]);
  });

  it("finds the latest due time at or before a time", () => {
    const c = cron("0 6 * * 1");
    expect(iso(previousDue(c, at("2026-11-25T12:00:00Z")))).toBe("2026-11-23T06:00:00.000Z");
    expect(iso(previousDue(c, at("2026-11-23T06:00:00Z")))).toBe("2026-11-23T06:00:00.000Z");
    expect(iso(previousDue(cron("0 0 1 jan *"), at("2026-11-25T00:00:00Z")))).toBe(
      "2026-01-01T00:00:00.000Z",
    );
  });

  it("agrees with a minute-by-minute scan", () => {
    const field = (max: number, min = 0) =>
      fc.oneof(
        fc.constant("*"),
        fc.integer({ min, max }).map(String),
        fc
          .tuple(fc.integer({ min, max }), fc.integer({ min, max }))
          .map(([a, b]) => `${Math.min(a, b)}-${Math.max(a, b)}`),
        fc.integer({ min: 1, max: 9 }).map((n) => `*/${n}`),
      );
    const expression = fc
      .tuple(field(59), field(23), field(31, 1), field(12, 1), field(7))
      .map((f) => f.join(" "));
    const start = fc.integer({ min: at("2020-01-01T00:00:00Z"), max: at("2030-01-01T00:00:00Z") });
    fc.assert(
      fc.property(expression, start, (text, from) => {
        const parsed = parseCron(text);
        if (!parsed.ok) return; // never due
        const c = parsed.value;
        const next = nextDue(c, from);
        if (next === undefined) throw Error(`no due time for ${text}`);
        expect(next).toBeGreaterThan(from);
        expect(next % 60_000).toBe(0);
        expect(matches(c, next)).toBe(true);
        expect(previousDue(c, next)).toBe(next);
        // Nothing due in between: previousDue skips back past `from`, and a minute-by-minute
        // scan of the last two days before `next` finds no match.
        expect(previousDue(c, next - 1) ?? 0).toBeLessThanOrEqual(from);
        const scanFrom = Math.max(
          Math.floor(from / 60_000) * 60_000 + 60_000,
          next - 2 * 86_400_000,
        );
        for (let t = scanFrom; t < next; t += 60_000) expect(matches(c, t)).toBe(false);
      }),
      { numRuns: 150 },
    );
  });
});
