import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  globsOverlap,
  PATH_LIMITS,
  parsePathGlob,
  parsePathGlobs,
  pathsOverlap,
} from "../src/index.ts";
import { glob } from "./helpers.ts";

const overlap = (a: string, b: string) => pathsOverlap([a], [b]).length === 1;

describe("path globs", () => {
  it("decides whether two globs can name the same file", () => {
    const cases: [string, string, boolean][] = [
      ["billing/**", "billing/api/invoice.ts", true],
      ["billing", "billing/api/**", true],
      ["billing/", "billing", true],
      ["billing/**", "auth/**", false],
      ["billing/*.ts", "billing/api/x.ts", false],
      ["billing/*.ts", "billing/invoice.ts", true],
      ["billing/*.ts", "billing/*.md", false],
      ["billing/inv*", "billing/*ice.ts", true],
      ["**/test/**", "billing/src", true],
      ["**/*.md", "docs/**", true],
      // "src/a.ts" may be a directory, and then "src/a.ts/x.md" is in both.
      ["**/*.md", "src/a.ts", true],
      ["*.md", "src/a.ts", false],
      ["src/?.ts", "src/ab.ts", false],
      ["src/?.ts", "src/a.ts", true],
      ["a/**/z", "a/z", true],
      ["a/**/z", "a/b/c/z/more", true],
      ["a/b", "a/bc", false],
    ];
    for (const [a, b, expected] of cases) {
      expect([a, b, overlap(a, b)]).toEqual([a, b, expected]);
      expect([b, a, overlap(b, a)]).toEqual([b, a, expected]);
    }
  });

  it("refuses what it can't decide an overlap for, and what leaves the repository", () => {
    for (const pattern of [
      "",
      "/abs",
      "a b",
      "src/{a,b}",
      "src/[ab].ts",
      "a\\*",
      "../x",
      ".",
      "a/../b",
    ])
      expect([pattern, parsePathGlob(pattern).ok]).toEqual([pattern, false]);
    expect(parsePathGlob("x".repeat(PATH_LIMITS.globLength + 1)).ok).toBe(false);
    expect(parsePathGlob("x".repeat(PATH_LIMITS.globLength)).ok).toBe(true);
    expect(parsePathGlobs([]).ok).toBe(false);
    expect(parsePathGlobs(["a", "a"]).ok).toBe(false);
    expect(
      parsePathGlobs(Array.from({ length: PATH_LIMITS.perList + 1 }, (_, i) => `d${i}`)).ok,
    ).toBe(false);
  });

  it("takes a glob it can't read to overlap everything", () => {
    expect(pathsOverlap(["src/{a,b}"], ["docs/**"])).toEqual([
      { mine: "src/{a,b}", theirs: "docs/**" },
    ]);
  });

  it("an overlap is symmetric, and every glob overlaps itself", () => {
    fc.assert(
      fc.property(glob, glob, (a, b) => {
        expect(overlap(a, b)).toBe(overlap(b, a));
        expect(overlap(a, a)).toBe(true);
      }),
    );
  });

  it("two globs made from one path, by turning parts of it into wildcards, overlap", () => {
    const name = fc.stringMatching(/^[a-z]{1,6}(\.[a-z]{1,3})?$/);
    const wild = (segments: string[], picks: number[]) =>
      segments
        .map((s, i) => {
          const pick = picks[i % picks.length] ?? 0;
          if (pick === 1) return "*";
          if (pick === 2) return `${s.slice(0, 1)}*`;
          if (pick === 3) return `?${s.slice(1)}`;
          if (pick === 4) return "**";
          return s;
        })
        .join("/");
    const picks = fc.array(fc.integer({ min: 0, max: 4 }), { minLength: 1, maxLength: 6 });
    fc.assert(
      fc.property(fc.array(name, { minLength: 1, maxLength: 6 }), picks, picks, (path, p, q) => {
        const a = parsePathGlob(wild(path, p));
        const b = parsePathGlob(wild(path, q));
        const file = parsePathGlob(path.join("/"));
        if (!a.ok || !b.ok || !file.ok) throw new Error("the glob should parse");
        expect(globsOverlap(a.glob, b.glob)).toBe(true);
        expect(globsOverlap(a.glob, file.glob)).toBe(true);
      }),
    );
  });

  it("globs under different literal directories never overlap", () => {
    fc.assert(
      fc.property(glob, glob, (a, b) => {
        expect(overlap(`left/${a}`, `right/${b}`)).toBe(false);
      }),
    );
  });
});
