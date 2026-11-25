import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { gitChangeSource, parseDiff } from "../../src/git-change.ts";
import { fixtureRepo } from "../support.ts";

// RISK-01: this is the cold-cache stats call made by the production scheduler. No upstream is needed.
it.skip("requests authentication for private change statistics even without a caller signal", async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), "sf-p1-r2a-auth-"));
  let lookups = 0;
  try {
    const source = gitChangeSource({
      cacheDir,
      cloneUrl: () => "https://127.0.0.1:0/fixture.git",
      gitAuth: async () => {
        lookups++;
        throw Error("End of fixture lookup");
      },
    });
    await source.stats({
      repo: "org/project",
      ref: "refs/heads/factory/r_1/work",
      baseRef: "main",
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
    });
    expect(lookups).toBe(1);
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
});

// PATH-01: a rename changes both tree paths, even with identical file bytes.
it.skip("supplies both paths of a rename to risk and CODEOWNERS consumers", async () => {
  const repo = await fixtureRepo("sf-p1-r2a-rename-");
  const cacheDir = await mkdtemp(join(tmpdir(), "sf-p1-r2a-cache-"));
  try {
    const baseSha = await repo.commit({ "old.md": "same\n" }, "original");
    await repo.git(["mv", "old.md", "new.md"]);
    const headSha = await repo.commit({}, "rename");
    const stats = await gitChangeSource({ cloneUrl: () => repo.dir, cacheDir }).stats({
      repo: "org/project",
      ref: "refs/heads/topic",
      baseRef: "main",
      baseSha,
      headSha,
    });
    expect(stats?.filesChanged).toBe(1);
    expect(stats?.paths.slice().sort()).toEqual(["new.md", "old.md"]);
  } finally {
    await repo.dispose();
    await rm(cacheDir, { recursive: true, force: true });
  }
});

// DIFF-01: in -z output a tab after the first two numstat columns belongs to the filename.
it.skip("retains the line count of a file with a tab in its name", () => {
  const path = "notes\t2026.txt";
  const raw = [":100644 100644 aaa bbb M", path, `12\t3\t${path}`, ""].join("\0");
  expect(parseDiff(raw)).toMatchObject([{ path, added: 12, removed: 3 }]);
});
