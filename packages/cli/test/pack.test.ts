import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { runAsync } from "../src/main.ts";

let repo: string;
const run = (...args: string[]) => runAsync(["pack", ...args], { cwd: repo });
const file = "skills/review/SKILL.md";
const m = {
  name: "review",
  version: "1.0",
  description: "Review skill",
  files: [{ path: file, sha256: createHash("sha256").update("Review changes").digest("hex") }],
};
beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "sf-p3-25-"));
  cpSync(join(import.meta.dirname, "fixtures/valid-minimal/.factory"), join(repo, ".factory"), {
    recursive: true,
  });
  mkdirSync(join(repo, "pack/skills/review"), { recursive: true });
  writeFileSync(join(repo, "pack", file), "Review changes");
  writeFileSync(join(repo, "pack/pack.yaml"), JSON.stringify(m));
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));
it("pins without installing, installs the same pins, and detects drift and deletion", async () => {
  const pinned = await run("add", "pack", "--lock-only");
  expect(pinned.code, pinned.stderr).toBe(0);
  const target = join(repo, ".factory", file),
    lock = join(repo, ".factory/factory.lock");
  const original = readFileSync(lock, "utf8");
  expect(existsSync(target)).toBe(false);
  expect((await run("verify")).code).toBe(1);
  expect((await run("add", "pack")).code).toBe(0);
  expect(readFileSync(lock, "utf8")).toBe(original);
  expect((await run("list")).stdout).toBe("review@1.0\n");
  expect((await run("verify")).code).toBe(0);
  writeFileSync(target, "changed");
  expect((await run("verify")).stderr).toContain("Digest mismatch");
  rmSync(target);
  expect((await run("verify")).code).toBe(1);
});
it("refuses a pack with a bad file after a valid file and keeps the lock intact", async () => {
  expect((await run("add", "pack")).code).toBe(0);
  const lock = join(repo, ".factory/factory.lock"),
    original = readFileSync(lock, "utf8");
  const content = '{"kind":"Gate","spec":{}}';
  writeFileSync(
    join(repo, "bad.json"),
    JSON.stringify({
      ...m,
      version: "2",
      files: [
        { ...m.files[0], content: "Review changes" },
        {
          path: "gates/task.yaml",
          sha256: createHash("sha256").update(content).digest("hex"),
          content,
        },
      ],
    }),
  );
  expect((await run("add", "bad.json")).code).toBe(1);
  expect(readFileSync(lock, "utf8")).toBe(original);
  expect(existsSync(join(repo, ".factory/gates/task.yaml"))).toBe(false);
});

it("keeps skill YAML assets out of the workflow loader", async () => {
  const content = "opaque: skill metadata\n";
  const path = "skills/demo/settings.yaml";
  const sha256 = createHash("sha256").update(content).digest("hex");
  writeFileSync(
    join(repo, "bundle.json"),
    JSON.stringify({ ...m, files: [{ path, sha256, content }] }),
  );
  expect((await run("add", "bundle.json")).code).toBe(0);
  const { readFactoryDir } = await import("@agentrail/workflow");
  const docs = readFactoryDir(join(repo, ".factory"));
  expect(docs.ok && docs.value.every((d) => !d.file.includes("skills/"))).toBe(true);
});
