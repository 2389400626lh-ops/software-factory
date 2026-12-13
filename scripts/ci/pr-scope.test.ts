import { execFileSync } from "node:child_process";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { detectScope, scopeForPaths } from "./pr-scope.ts";

it("limits fast paths to known, isolated changes", () => {
  expect(scopeForPaths(["README.md", "docs/ci.md"])).toBe("docs");
  expect(scopeForPaths(["README.md", "apps/web/src/view.tsx", "apps/web/test/view.test.ts"])).toBe(
    "web",
  );
  expect(scopeForPaths(["apps/web/affectui.lock.json", "apps/web/scripts/affectui-check.ts"])).toBe(
    "web",
  );
  expect(scopeForPaths(["apps/mobile/app/index.tsx", "apps/mobile/src/store.ts"])).toBe("mobile");
  expect(scopeForPaths(["deploy/agentrail-get/vercel.json", "docs/release.md"])).toBe("deploy");
});

it("keeps full coverage for mixed, shared, executable or ambiguous changes", () => {
  for (const path of [
    "docs/quickstart.md",
    "docs/decisions/0015-users-roles-identity.md",
    "docs/phase-2/exit-credentials.md",
    "THIRD_PARTY.md",
    "apps/web/package.json",
    "apps/web/vite.config.ts",
    "packages/sdk/src/index.ts",
    "deploy/agentrail-get/stage.ts",
    ".github/workflows/ci.yml",
    "bun.lock",
    "README.md\npackages/cli/src/bin.ts",
  ]) {
    expect(scopeForPaths(["README.md", path]), path).toBe("full");
  }
  expect(scopeForPaths(["apps/mobile/test/foo.ts", "apps/web/src/a.ts"])).toBe("full");
  expect(scopeForPaths([])).toBe("full");
  expect(detectScope("push", "base", "head")).toBe("full");
  expect(detectScope("pull_request", "", "head")).toBe("full");
});

it("checks the actual merge tree, both sides of renames and the event parents", () => {
  const cwd = mkdtempSync(join(tmpdir(), "sf-pr-scope-"));
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", ...args],
      {
        cwd,
        encoding: "utf8",
      },
    ).trim();
  try {
    git("init", "-q");
    writeFileSync(join(cwd, "README.md"), "before");
    writeFileSync(join(cwd, "code.ts"), "export {};");
    git("add", ".");
    const base = git("commit-tree", git("write-tree"), "-m", "base");
    const merge = () => {
      git("add", "-A");
      const tree = git("write-tree");
      const head = git("commit-tree", tree, "-p", base, "-m", "head");
      git("update-ref", "HEAD", git("commit-tree", tree, "-p", base, "-p", head, "-m", "merge"));
      return head;
    };
    writeFileSync(join(cwd, "README.md"), "after");
    const head = merge();
    expect(detectScope("pull_request", base, head, cwd)).toBe("docs");
    expect(detectScope("pull_request", head, base, cwd)).toBe("full");
    renameSync(join(cwd, "code.ts"), join(cwd, "CONTRIBUTING.md"));
    expect(detectScope("pull_request", base, merge(), cwd)).toBe("full");
    renameSync(join(cwd, "CONTRIBUTING.md"), join(cwd, "code.ts"));
    rmSync(join(cwd, "README.md"));
    expect(detectScope("pull_request", base, merge(), cwd)).toBe("full");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
