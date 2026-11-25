import { describe, expect, it } from "vitest";
import { codeOwnerPrincipals, compilePattern, ownersOf, parseCodeOwners } from "../src/index.ts";

function owns(pattern: string, path: string): boolean {
  const re = compilePattern(pattern);
  if (!(re instanceof RegExp)) throw Error(re.error);
  return re.test(path);
}

describe("CODEOWNERS patterns", () => {
  it("matches an unanchored name at any depth, as a file or a directory", () => {
    expect(owns("*.js", "index.js")).toBe(true);
    expect(owns("*.js", "src/deep/app.js")).toBe(true);
    expect(owns("*.js", "src/app.ts")).toBe(false);
    expect(owns("apps/", "apps/web/x.ts")).toBe(true);
    expect(owns("apps/", "pkg/apps/web/x.ts")).toBe(true);
    expect(owns("apps/", "apps")).toBe(false);
    expect(owns("logs", "a/logs/today.txt")).toBe(true);
    expect(owns("*", "any/thing/at/all.md")).toBe(true);
  });

  it("anchors a pattern with a leading or inner slash to the root", () => {
    expect(owns("/docs/", "docs/a.md")).toBe(true);
    expect(owns("/docs/", "pkg/docs/a.md")).toBe(false);
    expect(owns("build/logs/", "build/logs/x/y.log")).toBe(true);
    expect(owns("build/logs/", "src/build/logs/y.log")).toBe(false);
    expect(owns("/scripts", "scripts/ci/run.sh")).toBe(true);
  });

  it("matches only direct children for `dir/*`, as GitHub documents", () => {
    expect(owns("docs/*", "docs/getting-started.md")).toBe(true);
    expect(owns("docs/*", "docs/build-app/troubleshooting.md")).toBe(false);
  });

  it("supports ** for any depth", () => {
    expect(owns("**/logs", "logs/a")).toBe(true);
    expect(owns("**/logs", "x/y/logs/a")).toBe(true);
    expect(owns("docs/**", "docs/a/b/c.md")).toBe(true);
    expect(owns("docs/**/*.md", "docs/a.md")).toBe(true);
    expect(owns("docs/**/*.md", "docs/x/y/a.md")).toBe(true);
    expect(owns("docs/**/*.md", "src/docs/a.md")).toBe(false);
  });

  it("escapes regular-expression characters and supports ? and \\#", () => {
    expect(owns("a+b.txt", "a+b.txt")).toBe(true);
    expect(owns("a+b.txt", "aab.txt")).toBe(false);
    expect(owns("file?.md", "file1.md")).toBe(true);
    expect(owns("file?.md", "file/.md")).toBe(false);
    const file = parseCodeOwners("\\#notes.md @alice");
    expect(ownersOf(file, "#notes.md")).toEqual([{ kind: "user", login: "alice" }]);
  });

  it("rejects negation, character ranges and empty segments", () => {
    expect(compilePattern("!secret")).toEqual({ error: expect.stringContaining("negation") });
    expect(compilePattern("file[0-9].md")).toEqual({ error: expect.stringContaining("ranges") });
    expect(compilePattern("a//b")).toEqual({ error: expect.stringContaining("//") });
  });
});

describe("CODEOWNERS files", () => {
  const text = [
    "# Default owners",
    "*       @global-owner1 @org/core",
    "",
    "*.js    @js-owner # inline comment",
    "/docs/  docs@example.com @docs-lead",
    "/docs/generated/",
    "!*.lock @nobody",
    "src/    @bad_owner! @alice",
    "src/[ab].ts @alice",
    "/apps/  @Org/Web",
  ].join("\n");
  const file = parseCodeOwners(text);

  it("lets the last matching pattern win", () => {
    expect(ownersOf(file, "README.md")).toEqual([
      { kind: "user", login: "global-owner1" },
      { kind: "team", slug: "org/core" },
    ]);
    expect(ownersOf(file, "lib/app.js")).toEqual([{ kind: "user", login: "js-owner" }]);
    expect(ownersOf(file, "docs/intro.md")).toEqual([{ kind: "user", login: "docs-lead" }]);
  });

  it("leaves a file matched by a pattern with no owners unowned", () => {
    expect(ownersOf(file, "docs/generated/api.md")).toEqual([]);
  });

  it("skips comments and invalid lines, reports them, and ignores email owners", () => {
    expect(file.rules.map((r) => r.line)).toEqual([2, 4, 5, 6, 10]);
    expect(file.issues.map((i) => [i.line, i.kind])).toEqual([
      [5, "ignored_owner"],
      [7, "invalid_pattern"],
      [8, "invalid_owner"],
      [9, "invalid_pattern"],
    ]);
    // The invalid `src/` line is skipped as a whole: the global owners still apply.
    expect(ownersOf(file, "src/main.ts")[0]).toEqual({ kind: "user", login: "global-owner1" });
  });

  it("resolves users and teams to principals, and reports unknown teams", () => {
    const result = codeOwnerPrincipals(file, ["README.md", "apps/web/x.ts", "a.js"], {
      "org/core": [
        { kind: "user", id: "dana" },
        { kind: "bot", id: "ci" },
      ],
    });
    expect(result.principals).toEqual([
      { kind: "user", id: "global-owner1" },
      { kind: "user", id: "dana" },
      { kind: "user", id: "js-owner" },
    ]);
    expect(result.notes).toEqual(["CODEOWNERS team @Org/Web has no known members"]);
  });

  it("matches team keys case-insensitively and handles CRLF and leading slashes in paths", () => {
    const crlf = parseCodeOwners("/apps/ @Org/Web\r\n");
    const result = codeOwnerPrincipals(crlf, ["/apps/a.ts"], {
      "org/web": [{ kind: "user", id: "eve" }],
    });
    expect(result.principals).toEqual([{ kind: "user", id: "eve" }]);
  });
});
