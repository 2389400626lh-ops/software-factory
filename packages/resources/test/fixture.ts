// Synthetic fixture: a git catalog built by hand in a temporary repository, following the layout in docs/architecture-plan.md §5.7 and ADR-0003 (no real catalog or registry was read).
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type CatalogLock, formatLock, LOCK_FILE, lockCatalogDirectory } from "../src/index.ts";

export const ROOT = ".factory/resources";

export function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", ...args],
      {
        cwd,
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
        },
      },
      (error, stdout, stderr) =>
        error ? reject(new Error(stderr || error.message)) : resolve(stdout.trim()),
    );
  });
}

const skill = (name: string, description: string, body = "Do the thing.\n") =>
  `---\nname: ${name}\ndescription: ${description}\n---\n${body}`;

/** Paths under `.factory/resources/`, and their content. A leading `!` marks an executable. */
export const CATALOG: Record<string, string> = {
  "skills/acme/tdd/1.0.0/SKILL.md": skill("tdd", "Write the failing test first, then fix the bug."),
  "skills/acme/tdd/1.0.0/ref/notes.md": "Red, green, refactor.\n",
  "skills/acme/tdd/1.1.0/SKILL.md": skill(
    "tdd",
    "Write the failing test first, then fix the bug. Now with fixtures.",
  ),
  "skills/acme/changelog/1.0.0/SKILL.md": skill(
    "changelog",
    "Write a changelog entry for the fix.",
  ),
  "skills/vetted/flaky-tests/1.0.0/SKILL.md": skill("flaky-tests", "Find and fix flaky tests."),
  "skills/vetted/run-tests/1.0.0/SKILL.md": skill("run-tests", "Run the tests with a script."),
  "!skills/vetted/run-tests/1.0.0/scripts/run.sh": "#!/bin/sh\nexec make test\n",
  "skills/other/fix-everything/1.0.0/SKILL.md": skill(
    "fix-everything",
    "Fix every test, bug and flaky thing.",
  ),
  "bundles/acme/web-bugfix/1.4.2/bundle.yaml": [
    "agent: acme/web-bugfix",
    "version: 1.4.2",
    "description: Small web bug fixes.",
    "skills:",
    "  - acme/tdd@1.0.0",
    "  - acme/changelog@1.0.0",
    "prompts:",
    "  - prompts/system.md",
    "mcp:",
    "  - { server: github, url: 'https://gateway.example.test/mcp/github' }",
    "",
  ].join("\n"),
  "bundles/acme/web-bugfix/1.4.2/prompts/system.md":
    "Fix the bug the issue describes. Nothing else.\n",
  "bundles/acme/wide/1.0.0/bundle.yaml": [
    "agent: acme/wide",
    "version: 1.0.0",
    "mcp:",
    "  - { server: github, url: 'https://gateway.example.test/mcp/github' }",
    "  - { server: datadog, url: 'https://gateway.example.test/mcp/datadog' }",
    "",
  ].join("\n"),
};

export type Catalog = {
  dir: string;
  repo: string;
  commit: string;
  lock: CatalogLock;
  /** Writes files (paths under `.factory/resources/`), commits, and returns the new commit. */
  commitFiles(files: Record<string, string>, message: string): Promise<string>;
  cleanup(): Promise<void>;
};

async function writeAll(repo: string, files: Record<string, string>): Promise<void> {
  for (const [raw, content] of Object.entries(files)) {
    const executable = raw.startsWith("!");
    const path = join(repo, ROOT, executable ? raw.slice(1) : raw);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content);
    await chmod(path, executable ? 0o755 : 0o644);
  }
}

export async function makeCatalog(): Promise<Catalog> {
  const dir = await mkdtemp(join(tmpdir(), "sf-p2-36-catalog-"));
  const repo = join(dir, "repo");
  await mkdir(repo, { recursive: true });
  await git(repo, ["init", "-q", "--template=", "."]);
  await writeAll(repo, CATALOG);
  const lock = await lockCatalogDirectory(join(repo, ROOT));
  await writeFile(join(repo, ROOT, LOCK_FILE), formatLock(lock));
  const commitFiles = async (files: Record<string, string>, message: string) => {
    await writeAll(repo, files);
    await git(repo, ["add", "-A"]);
    await git(repo, ["commit", "-q", "--allow-empty", "-m", message]);
    return git(repo, ["rev-parse", "HEAD"]);
  };
  const commit = await commitFiles({}, "catalog");
  return {
    dir,
    repo,
    commit,
    lock,
    commitFiles,
    cleanup: () => rm(dir, { recursive: true, force: true }),
  };
}

export const signal = new AbortController().signal;
