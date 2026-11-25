/**
 * Standard five-field cron (minute hour day-of-month month day-of-week), always in UTC.
 *
 * Fields take `*`, numbers, ranges `a-b`, lists `a,b`, and steps `*\/n`, `a-b/n` and `a/n`
 * (from `a` to the field's end). Months take `jan`–`dec`, days of the week `sun`–`sat`, and
 * day 7 is Sunday like day 0. As in Vixie cron, when both day fields are restricted a time is
 * due when either matches. The macros `@yearly`, `@annually`, `@monthly`, `@weekly`, `@daily`,
 * `@midnight` and `@hourly` are accepted.
 */
export interface Cron {
  readonly expression: string;
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly days: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly weekdays: ReadonlySet<number>;
  /** Both day fields are restricted: either one makes a day match. */
  readonly eitherDay: boolean;
  readonly dayRestricted: boolean;
  readonly weekdayRestricted: boolean;
}

const MACROS: Record<string, string> = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
};
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
const FIELDS = [
  { name: "minute", min: 0, max: 59, names: [] as string[], offset: 0 },
  { name: "hour", min: 0, max: 23, names: [], offset: 0 },
  { name: "day of month", min: 1, max: 31, names: [], offset: 0 },
  { name: "month", min: 1, max: 12, names: MONTHS, offset: 1 },
  { name: "day of week", min: 0, max: 7, names: WEEKDAYS, offset: 0 },
];

type Field = (typeof FIELDS)[number];

function value(text: string, field: Field): number | undefined {
  const named = field.names.indexOf(text.toLowerCase());
  if (named >= 0) return named + field.offset;
  if (!/^\d{1,2}$/.test(text)) return undefined;
  const n = Number(text);
  return n >= field.min && n <= field.max ? n : undefined;
}

function parseField(text: string, field: Field): Set<number> | string {
  const out = new Set<number>();
  for (const part of text.split(",")) {
    const m = /^([^/]+)(?:\/(\d{1,2}))?$/.exec(part);
    if (!m) return `invalid ${field.name} "${part}"`;
    const [, range = "", stepText] = m;
    const step = stepText === undefined ? 1 : Number(stepText);
    if (step < 1) return `invalid step in ${field.name} "${part}"`;
    let lo: number | undefined;
    let hi: number | undefined;
    if (range === "*") {
      lo = field.min;
      hi = field.max;
    } else if (range.includes("-")) {
      const [a = "", b = "", ...rest] = range.split("-");
      if (rest.length) return `invalid ${field.name} "${part}"`;
      lo = value(a, field);
      hi = value(b, field);
    } else {
      lo = value(range, field);
      hi = stepText === undefined ? lo : field.max;
    }
    if (lo === undefined || hi === undefined || lo > hi)
      return `invalid ${field.name} "${part}" (${field.min}-${field.max})`;
    for (let n = lo; n <= hi; n += step) out.add(n);
  }
  return out;
}

export function parseCron(
  expression: string,
): { ok: true; value: Cron } | { ok: false; error: string } {
  if (typeof expression !== "string") return { ok: false, error: "cron must be a string" };
  const text = MACROS[expression.trim().toLowerCase()] ?? expression.trim();
  const parts = text.split(/\s+/);
  if (parts.length !== 5)
    return {
      ok: false,
      error: `cron "${expression}" needs five fields (minute hour day month weekday)`,
    };
  const sets: Set<number>[] = [];
  for (const [i, field] of FIELDS.entries()) {
    const parsed = parseField(parts[i] as string, field);
    if (typeof parsed === "string") return { ok: false, error: `cron "${expression}": ${parsed}` };
    sets.push(parsed);
  }
  const [minutes, hours, days, months, weekdays] = sets as [
    Set<number>,
    Set<number>,
    Set<number>,
    Set<number>,
    Set<number>,
  ];
  if (weekdays.delete(7)) weekdays.add(0);
  const dayRestricted = !parts[2]?.startsWith("*");
  const weekdayRestricted = !parts[4]?.startsWith("*");
  const cron: Cron = {
    expression,
    minutes,
    hours,
    days,
    months,
    weekdays,
    dayRestricted,
    weekdayRestricted,
    eitherDay: dayRestricted && weekdayRestricted,
  };
  // A schedule such as "0 0 30 2 *" is valid syntax but never due.
  if (nextDue(cron, Date.UTC(2000, 0, 1)) === undefined)
    return { ok: false, error: `cron "${expression}" is never due` };
  return { ok: true, value: cron };
}

function dayMatches(cron: Cron, date: Date): boolean {
  const day = cron.days.has(date.getUTCDate());
  const weekday = cron.weekdays.has(date.getUTCDay());
  if (cron.eitherDay) return day || weekday;
  return (!cron.dayRestricted || day) && (!cron.weekdayRestricted || weekday);
}

const MINUTE = 60_000;
// Leap days can be eight years apart (2096 → 2104); search a little further.
const HORIZON = 10 * 366 * 24 * 60 * MINUTE;

/** The first due time strictly after `after` (ms since the epoch), on a minute boundary. */
export function nextDue(cron: Cron, after: number): number | undefined {
  const d = new Date(Math.floor(after / MINUTE) * MINUTE + MINUTE);
  const limit = after + HORIZON;
  while (d.getTime() <= limit) {
    if (!cron.months.has(d.getUTCMonth() + 1)) {
      d.setUTCMonth(d.getUTCMonth() + 1, 1);
      d.setUTCHours(0, 0, 0, 0);
    } else if (!dayMatches(cron, d)) {
      d.setUTCDate(d.getUTCDate() + 1);
      d.setUTCHours(0, 0, 0, 0);
    } else if (!cron.hours.has(d.getUTCHours())) {
      d.setUTCHours(d.getUTCHours() + 1, 0, 0, 0);
    } else if (!cron.minutes.has(d.getUTCMinutes())) {
      d.setUTCMinutes(d.getUTCMinutes() + 1, 0, 0);
    } else return d.getTime();
  }
  return undefined;
}

/** The last due time at or before `atOrBefore`. */
export function previousDue(cron: Cron, atOrBefore: number): number | undefined {
  const d = new Date(Math.floor(atOrBefore / MINUTE) * MINUTE);
  const limit = atOrBefore - HORIZON;
  while (d.getTime() >= limit) {
    if (!cron.months.has(d.getUTCMonth() + 1)) {
      d.setUTCDate(1); // the first of this month, then step back one minute
      d.setUTCHours(0, -1, 0, 0);
    } else if (!dayMatches(cron, d)) {
      d.setUTCHours(0, -1, 0, 0);
    } else if (!cron.hours.has(d.getUTCHours())) {
      d.setUTCMinutes(-1, 0, 0);
    } else if (!cron.minutes.has(d.getUTCMinutes())) {
      d.setUTCMinutes(d.getUTCMinutes() - 1, 0, 0);
    } else return d.getTime();
  }
  return undefined;
}
