export type Json = unknown;
export type Rec = Record<string, unknown>;

export function isRec(v: unknown): v is Rec {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

/** True for a string that contains a `{{ ... }}` template. */
export function hasTemplate(s: string): boolean {
  return /\{\{[\s\S]*?\}\}/.test(s);
}

/** The expressions inside `{{ ... }}` in a string. */
export function templateExpressions(s: string): string[] {
  const out: string[] = [];
  for (const m of s.matchAll(/\{\{([\s\S]*?)\}\}/g)) out.push((m[1] ?? "").trim());
  return out;
}

/** Visits every string leaf with its path from the root. */
export function walkStrings(
  value: unknown,
  visit: (path: Array<string | number>, s: string) => void,
  path: Array<string | number> = [],
): void {
  if (typeof value === "string") {
    visit(path, value);
  } else if (Array.isArray(value)) {
    value.forEach((v, i) => {
      walkStrings(v, visit, [...path, i]);
    });
  } else if (isRec(value)) {
    for (const [k, v] of Object.entries(value)) walkStrings(v, visit, [...path, k]);
  }
}

/**
 * Matches a path against a pattern. A segment `*` matches any one segment, and `**` matches any
 * number of segments (including none).
 */
export function matchPath(
  pattern: readonly string[],
  path: ReadonlyArray<string | number>,
): boolean {
  const go = (pi: number, xi: number): boolean => {
    if (pi === pattern.length) return xi === path.length;
    const seg = pattern[pi] as string;
    if (seg === "**") {
      for (let k = xi; k <= path.length; k++) if (go(pi + 1, k)) return true;
      return false;
    }
    if (xi === path.length) return false;
    if (seg === "*" || seg === String(path[xi])) return go(pi + 1, xi + 1);
    return false;
  };
  return go(0, 0);
}

/** The closest known name, if it is within `max` edits, so it is a likely typo. */
export function suggest(key: string, names: readonly string[], max: number): string | undefined {
  let best: string | undefined;
  let bestDistance = max + 1;
  for (const name of names) {
    if (name === key) continue;
    const d = distance(key, name);
    if (d < bestDistance) {
      best = name;
      bestDistance = d;
    }
  }
  return best;
}

export function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0] as number;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = row[j] as number;
      row[j] = Math.min(
        (row[j] as number) + 1,
        (row[j - 1] as number) + 1,
        prev + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      prev = tmp;
    }
  }
  return row[b.length] as number;
}
