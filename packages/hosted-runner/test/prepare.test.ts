import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  execute,
  extractRepoPath,
  normalizePatch,
  prepareChange,
  previewChange,
} from "../src/prepare.ts";
import type { Job } from "../src/types.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempRepo(scripts: Record<string, string> = { test: "echo ok" }) {
  const dir = await mkdtemp(join(tmpdir(), "sf-hosted-runner-test-"));
  tempDirs.push(dir);
  const signal = new AbortController().signal;
  const git = (...args: string[]) => execute("git", args, dir, signal);
  await git("init");
  await git("remote", "add", "origin", "https://github.com/acme/service.git");
  await writeFile(join(dir, "README.md"), "old\n");
  await writeFile(join(dir, "package.json"), JSON.stringify({ scripts }));
  await git("add", ".");
  await git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.test",
    "commit",
    "-m",
    "Initial commit",
  );
  return dir;
}

const sampleJob: Job = {
  runId: "r_test1",
  revision: 1,
  title: "Update README",
  repo: "acme/service",
};

const validPatch =
  "```diff\r\ndiff --git a/README.md b/README.md\r\n--- a/README.md\r\n+++ b/README.md\r\n@@ -1 +1 @@\r\n-old\r\n+new\r\n```\r\n";

describe("prepare helpers", () => {
  it("strips fences and normalizes CRLF patches", () => {
    expect(normalizePatch(validPatch)).toBe(
      "diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-old\n+new\n",
    );
  });

  it("extracts owner/repo across HTTPS and SSH remote formats", () => {
    expect(extractRepoPath("https://github.com/acme/service.git")).toBe("acme/service");
    expect(extractRepoPath("https://github.com/acme/service/")).toBe("acme/service");
    expect(extractRepoPath("git@github.com:acme/service.git")).toBe("acme/service");
    expect(extractRepoPath("ssh://git@gitlab.example.test/acme/service.git")).toBe("acme/service");
  });

  it("builds a dry-run preview change", () => {
    const change = previewChange(sampleJob);
    expect(change.summary).toBe("Dry run for Update README");
    expect(change.diff).toContain("r_test1");
    expect(change.evidence.tests).toContain("Dry run");
  });

  it("runs checks directly in preisolated mode without Docker and preserves operator repo", async () => {
    const repoDir = await makeTempRepo({ test: "echo tests", lint: "echo lint" });
    const signal = new AbortController().signal;
    const ranScripts: string[] = [];

    const change = await prepareChange(
      sampleJob,
      repoDir,
      { claude: true, codex: false, docker: false, os: "linux" },
      (program, args, cwd, sig, input) => {
        if (program === "claude") return Promise.resolve(validPatch);
        if (program === "bun") {
          ranScripts.push(args.join(" "));
          return Promise.resolve("");
        }
        return execute(program, args, cwd, sig, input);
      },
      signal,
      { isolation: "preisolated" },
    );

    expect(ranScripts).toEqual(["run test", "run lint"]);
    expect(change.evidence.tests).toContain("pre-isolated sandbox");
    expect(change.evidence.lint).toContain("pre-isolated sandbox");
    expect(await readFile(join(repoDir, "README.md"), "utf8")).toBe("old\n");
  });

  it("fails closed in docker mode when Docker is unavailable", async () => {
    const repoDir = await makeTempRepo({ test: "echo tests" });
    const signal = new AbortController().signal;
    await expect(
      prepareChange(
        sampleJob,
        repoDir,
        { claude: true, codex: false, docker: false },
        (program, args, cwd, sig, input) =>
          program === "claude"
            ? Promise.resolve(validPatch)
            : execute(program, args, cwd, sig, input),
        signal,
        { isolation: "docker" },
      ),
    ).rejects.toMatchObject({ code: "docker_required" });
  });

  it("supports native isolation with a supplied host driver and fails closed without one", async () => {
    const repoDir = await makeTempRepo({ check: "echo check" });
    const signal = new AbortController().signal;

    await expect(
      prepareChange(
        sampleJob,
        repoDir,
        { claude: true, codex: false, docker: false },
        (program, args, cwd, sig, input) =>
          program === "claude"
            ? Promise.resolve(validPatch)
            : execute(program, args, cwd, sig, input),
        signal,
        { isolation: "native" },
      ),
    ).rejects.toThrow(/Native isolation requires a host driver/);

    const seen: string[] = [];
    const change = await prepareChange(
      sampleJob,
      repoDir,
      { claude: true, codex: false, docker: false },
      (program, args, cwd, sig, input) =>
        program === "claude"
          ? Promise.resolve(validPatch)
          : execute(program, args, cwd, sig, input),
      signal,
      {
        isolation: "native",
        runNativeCheck: async (script) => {
          seen.push(script);
          return `native VM ran ${script}`;
        },
      },
    );
    expect(seen).toEqual(["check"]);
    expect(change.evidence.tests).toBe("native VM ran check");
    expect(change.evidence.typecheck).toBe("native VM ran check");
    expect(change.evidence.lint).toBe("native VM ran check");
  });

  it("rejects protected paths, secrets in diffs, and repository mismatches", async () => {
    const repoDir = await makeTempRepo({});
    await mkdir(join(repoDir, ".github"), { recursive: true });
    const signal = new AbortController().signal;

    await expect(
      prepareChange(
        { ...sampleJob, repo: "other/repo" },
        repoDir,
        { claude: true, codex: false, docker: false },
        execute,
        signal,
      ),
    ).rejects.toMatchObject({ code: "repo_mismatch" });

    const protectedPatch = [
      "diff --git a/.env b/.env",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/.env",
      "@@ -0,0 +1 @@",
      "+FOO=bar",
      "",
    ].join("\n");
    await expect(
      prepareChange(
        sampleJob,
        repoDir,
        { claude: true, codex: false, docker: false },
        (program, args, cwd, sig, input) =>
          program === "claude"
            ? Promise.resolve(protectedPatch)
            : execute(program, args, cwd, sig, input),
        signal,
      ),
    ).rejects.toMatchObject({ code: "protected_path" });

    const secretPatch = [
      "diff --git a/README.md b/README.md",
      "--- a/README.md",
      "+++ b/README.md",
      "@@ -1 +1 @@",
      "-old",
      "+sk-ant-test-token-1234567890abcdef",
      "",
    ].join("\n");
    await expect(
      prepareChange(
        sampleJob,
        repoDir,
        { claude: true, codex: false, docker: false },
        (program, args, cwd, sig, input) =>
          program === "claude"
            ? Promise.resolve(secretPatch)
            : execute(program, args, cwd, sig, input),
        signal,
      ),
    ).rejects.toMatchObject({ code: "secret_detected" });
  });
});
