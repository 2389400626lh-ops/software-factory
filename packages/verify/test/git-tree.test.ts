import { existsSync, readFileSync } from "node:fs";
import { symlink } from "node:fs/promises";
import { join } from "node:path";
import type { Change } from "@agentrail/gates";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFactoryTree } from "../src/index.ts";
import { type FixtureRepo, fixtureRepo } from "./support.ts";

let repo: FixtureRepo;
beforeEach(async () => {
  repo = await fixtureRepo();
});
afterEach(() => repo.dispose());

const changeOf = (url: string, base: string, head: string): Change => ({
  artifactHash: `sha256:${"a".repeat(64)}`,
  repo: { slug: "acme/widgets", url },
  base: { ref: "main", sha: base },
  head: { ref: "topic", sha: head },
  files: [],
  author: { login: "octo-dev", kind: "user" },
  labels: [],
});

describe("readFactoryTree", () => {
  it("copies .factory/ as it is at the base commit, never the head", async () => {
    const base = await repo.commit({
      ".factory/factory.yaml": "base\n",
      ".factory/gates/a.yaml": "gate a\n",
      "outside.txt": "not config\n",
    });
    const head = await repo.commit({
      ".factory/factory.yaml": "head\n",
      ".factory/gates/a.yaml": null,
      ".factory/gates/b.yaml": "gate b\n",
    });
    for (const options of [{}, { localRepo: repo.dir }]) {
      const tree = await readFactoryTree(
        changeOf(repo.dir, base, head),
        AbortSignal.timeout(30_000),
        options,
      );
      if (!tree.ok || tree.dir === undefined) throw new Error("expected a tree");
      try {
        expect(readFileSync(join(tree.dir, "factory.yaml"), "utf8")).toBe("base\n");
        expect(existsSync(join(tree.dir, "gates", "a.yaml"))).toBe(true);
        expect(existsSync(join(tree.dir, "gates", "b.yaml"))).toBe(false);
        expect(existsSync(join(tree.dir, "..", "outside.txt"))).toBe(false);
      } finally {
        await tree.dispose();
      }
      expect(existsSync(tree.dir)).toBe(false);
    }
  });

  it("says when the base has no .factory/, and fails on a commit it can't get", async () => {
    const base = await repo.commit({ "README.md": "hi\n" });
    const head = await repo.commit({ ".factory/factory.yaml": "head\n" });
    expect(
      await readFactoryTree(changeOf(repo.dir, base, head), AbortSignal.timeout(30_000)),
    ).toEqual({
      ok: true,
      dir: undefined,
    });
    const missing = await readFactoryTree(
      changeOf(repo.dir, "d".repeat(40), head),
      AbortSignal.timeout(30_000),
    );
    expect(missing).toMatchObject({
      ok: false,
      error: expect.stringContaining("could not read .factory/"),
    });
    const wrongScheme = await readFactoryTree(
      changeOf("ssh://example.test/x.git", base, head),
      AbortSignal.timeout(30_000),
    );
    expect(wrongScheme.ok).toBe(false);
  });

  it("writes regular files only: a symlink in the base tree is skipped", async () => {
    await repo.commit({ ".factory/factory.yaml": "base\n" });
    await symlink("/etc/hosts", join(repo.dir, ".factory", "link.yaml"));
    const base = await repo.commit({});
    expect(await repo.git(["ls-tree", base, ".factory/link.yaml"])).toContain("120000");
    const tree = await readFactoryTree(changeOf(repo.dir, base, base), AbortSignal.timeout(30_000));
    if (!tree.ok || tree.dir === undefined) throw new Error("expected a tree");
    try {
      expect(existsSync(join(tree.dir, "factory.yaml"))).toBe(true);
      expect(existsSync(join(tree.dir, "link.yaml"))).toBe(false);
    } finally {
      await tree.dispose();
    }
  });

  it("ignores a local clone's replacement objects in the local fast path (GIT-01)", async () => {
    const base = await repo.commit({ ".factory/factory.yaml": "real\n" });
    // A local `git replace` maps the base's factory.yaml blob to other bytes.
    const real = (await repo.git(["rev-parse", `${base}:.factory/factory.yaml`])).trim();
    const other = await repo.commit({ "other.txt": "replaced\n" });
    const swapped = (await repo.git(["rev-parse", `${other}:other.txt`])).trim();
    await repo.git(["replace", real, swapped]);
    expect(await repo.git(["cat-file", "blob", real])).toBe("replaced\n");
    const tree = await readFactoryTree(
      changeOf(repo.dir, base, base),
      AbortSignal.timeout(30_000),
      {
        localRepo: repo.dir,
      },
    );
    if (!tree.ok || tree.dir === undefined) throw new Error("expected a tree");
    try {
      expect(readFileSync(join(tree.dir, "factory.yaml"), "utf8")).toBe("real\n");
    } finally {
      await tree.dispose();
    }
  });
});
