/**
 * Path globs for scopes and reservations, and whether two of them can name the same file.
 *
 * The dialect is the static gates' (`packages/gates/src/glob.ts`), narrowed to what an overlap
 * can be decided for exactly:
 *
 * - literal characters, `?` (one character) and `*` (any run of characters) inside a segment;
 * - `**` as a whole segment: any number of segments, none included;
 * - a glob that names a directory covers everything inside it, so `billing` and `billing/` mean
 *   `billing/**`.
 *
 * Character classes, `{a,b}` and `\` are refused: list two globs instead. Matching is
 * case-sensitive. Globs can come from an agent, so nothing here builds a regular expression: an
 * overlap is decided in time bounded by the product of the two globs' lengths.
 *
 * Two globs overlap only where a path a repository can hold matches both: every segment of it a
 * name that is not empty, "." or "..". `src/.?` and `src/?.` meet only on `src/..`, so they
 * don't overlap.
 */

export const PATH_LIMITS = {
  /** Longest glob, in characters. */
  globLength: 256,
  /** Most globs in one scope or reservation. */
  perList: 32,
} as const;

/** One segment: "**" for any number of path segments, or a pattern for exactly one. */
type Segment = string;
export type PathGlob = { readonly pattern: string; readonly segments: readonly Segment[] };
export type PathGlobParse = { ok: true; glob: PathGlob } | { ok: false; error: string };

export function parsePathGlob(pattern: string): PathGlobParse {
  if (typeof pattern !== "string" || pattern === "")
    return { ok: false, error: "a path glob can't be empty" };
  if (pattern.length > PATH_LIMITS.globLength)
    return { ok: false, error: `a path glob has at most ${PATH_LIMITS.globLength} characters` };
  if (/\s/.test(pattern)) return { ok: false, error: "a path glob can't contain whitespace" };
  if (pattern.includes("\0")) return { ok: false, error: "a path glob can't contain a NUL" };
  if (pattern.startsWith("/"))
    return { ok: false, error: "a path glob is relative to the repository root" };
  if (/[[\]{}\\]/.test(pattern))
    return { ok: false, error: "a path glob takes only literal characters, '?', '*' and '**'" };
  const segments: Segment[] = [];
  for (const text of pattern.split("/")) {
    if (text === "" || text === ".") continue;
    if (text === "..") return { ok: false, error: "a path glob can't leave the repository" };
    // Inside a segment "**" is the same as "*"; "**/**" is the same as "**".
    const segment = text === "**" ? text : text.replace(/\*+/g, "*");
    if (segment === "**" && segments.at(-1) === "**") continue;
    segments.push(segment);
  }
  if (segments.length === 0) return { ok: false, error: "the path glob names nothing" };
  // A glob that names a directory covers what is inside it.
  if (segments.at(-1) !== "**") segments.push("**");
  return { ok: true, glob: { pattern, segments } };
}

/** Parses a list of globs. The first error wins. */
export function parsePathGlobs(
  patterns: readonly string[],
): { ok: true; globs: PathGlob[] } | { ok: false; error: string } {
  if (!Array.isArray(patterns) || patterns.length === 0)
    return { ok: false, error: "at least one path glob is needed" };
  if (patterns.length > PATH_LIMITS.perList)
    return { ok: false, error: `at most ${PATH_LIMITS.perList} path globs` };
  if (new Set(patterns).size !== patterns.length)
    return { ok: false, error: "a path glob is listed twice" };
  const globs: PathGlob[] = [];
  for (const pattern of patterns) {
    const parsed = parsePathGlob(pattern);
    if (!parsed.ok) return { ok: false, error: `${JSON.stringify(pattern)}: ${parsed.error}` };
    globs.push(parsed.glob);
  }
  return { ok: true, globs };
}

/**
 * What the name read so far could still turn out to be: "" (0), "." (1), ".." (2), or a name a
 * repository can hold (3). Only these three texts are not names: Git refuses an empty name, "."
 * and ".." in a tree, and a pattern can't hold a "/" or a NUL.
 */
const NAMED = 3;
const after = (t: number, c: string) => (t < 2 && c === "." ? t + 1 : NAMED);
const literal = (c: string) => c !== "*" && c !== "?";

/**
 * Whether some name a repository can hold matches both segment patterns: not empty, not "." or
 * "..". Searched over the pair of positions in the two patterns and what the name is so far;
 * where both patterns take any character, a "." and one other character are the only choices
 * that differ.
 */
function segmentsMeet(a: string, b: string): boolean {
  const width = b.length + 1;
  const seen = new Uint8Array((a.length + 1) * width * 4);
  const stack: [number, number, number][] = [[0, 0, 0]];
  const visit = (i: number, j: number, t: number) => {
    const at = (i * width + j) * 4 + t;
    if (seen[at] === 0) {
      seen[at] = 1;
      stack.push([i, j, t]);
    }
  };
  for (let top = stack.pop(); top; top = stack.pop()) {
    const [i, j, t] = top;
    if (i === a.length && j === b.length && t === NAMED) return true;
    const x = a[i];
    const y = b[j];
    // A star may end here.
    if (x === "*") visit(i + 1, j, t);
    if (y === "*") visit(i, j + 1, t);
    if (x === undefined || y === undefined) continue;
    // Or both patterns take one more character: a star stays where it is.
    const i2 = x === "*" ? i : i + 1;
    const j2 = y === "*" ? j : j + 1;
    if (literal(x) && literal(y)) {
      if (x === y) visit(i2, j2, after(t, x));
    } else if (literal(x)) visit(i2, j2, after(t, x));
    else if (literal(y)) visit(i2, j2, after(t, y));
    else {
      visit(i2, j2, after(t, "."));
      visit(i2, j2, after(t, "a"));
    }
  }
  return false;
}

/** Whether some path is matched by both globs. */
export function globsOverlap(a: PathGlob, b: PathGlob): boolean {
  const left = a.segments;
  const right = b.segments;
  const width = right.length + 1;
  const memo = new Int8Array((left.length + 1) * width);
  const go = (i: number, j: number): boolean => {
    if (i === left.length && j === right.length) return true;
    const at = i * width + j;
    if (memo[at] !== 0) return memo[at] === 1;
    const x = left[i];
    const y = right[j];
    let result: boolean;
    if (x === "**") result = go(i + 1, j) || (j < right.length && go(i, j + 1));
    else if (y === "**") result = go(i, j + 1) || (i < left.length && go(i + 1, j));
    else if (x === undefined || y === undefined) result = false;
    else result = segmentsMeet(x, y) && go(i + 1, j + 1);
    memo[at] = result ? 1 : -1;
    return result;
  };
  return go(0, 0);
}

export type PathOverlap = { mine: string; theirs: string };

/**
 * The pairs of globs, one from each list, that can name the same file. A glob that doesn't
 * parse is taken to overlap everything: an unreadable reservation must not look free.
 */
export function pathsOverlap(mine: readonly string[], theirs: readonly string[]): PathOverlap[] {
  const parse = (pattern: string) => {
    const parsed = parsePathGlob(pattern);
    return parsed.ok ? parsed.glob : undefined;
  };
  const right = theirs.map((pattern) => ({ pattern, glob: parse(pattern) }));
  const out: PathOverlap[] = [];
  for (const pattern of mine) {
    const glob = parse(pattern);
    for (const other of right)
      if (!glob || !other.glob || globsOverlap(glob, other.glob))
        out.push({ mine: pattern, theirs: other.pattern });
  }
  return out;
}
